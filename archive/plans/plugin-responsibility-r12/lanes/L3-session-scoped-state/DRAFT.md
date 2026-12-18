# L3 草案：等待件按「会话」归属，不按 pid（pi-auto）

> 只读调查 + 设计草案。未改任何生产代码、未提交、未发消息。
> 依据：`pi-auto@3.1.3`（工作树 `~/pi-plugins/pi-auto`）、宿主 `@earendil-works/pi-coding-agent@1.9.1`、
> 现场 `~/.pi/agent/state/auto/` 与 `~/.pi/agent/sessions/`（截至 2026-12-11 04:2xZ）。
> 标注约定：**[直接证据]** = 引用了原文/实测；**[解释]** = 对证据的解读；**[推断]** = 未验证的推论。

---

## 0. 结论先行（3 句）

1. pi-auto 的全部「等待/预算」落点都以 **pid** 命名（`session-<pid>.json` / `timers/<pid>.json` / `bg/<pid>.json`），
   而 `/new`、`/fork`、`/reload`、`/resume`、交棒、`startup` 在宿主里是**同进程换扩展实例**（pid 不变），
   所以所有落点在新会话里**天然可读、会被重新武装、会叫醒新会话** —— 只有 `session-<pid>.json` 有一层
   `procStart + cwd` 闸，`timers/`、`bg/` 连这层闸都没有。
2. 因此正确做法不是在每个读点加 if，而是**给等待件加归属字段**（`TimerEntry.sessionId` / `BgJob.sessionId`）
   并让 `reconcile()` 只武装「本会话 + 显式共享」的件；文件名继续用 `<pid>.json`（一个 pid 一个写方，
   避免双 writer），pid 只当「同一个写方」的容器，不当身份。
3. 判据是「宿主给的 reason + 宿主给的 parentSession」，**不许靠 handoff 文件猜**：`/handoff-new` 用的是
   `ctx.newSession({parentSession})` ⇒ 宿主报 `reason:"new"`，与人类 `/new` 的 difference 只在
   `sessionManager.getHeader().parentSession` —— 这一点必须写进策略矩阵，否则「fork 继承」在真实交棒路径上永远不会触发。

---

## 1. 现状清单（file:line）

### 1.1 落盘落点（全部按 pid 命名，或按 cwd 命名但语义是「跨会话」）

| 落点 | 写方 | 形状 / 字段 | 同 pid 换会话时谁读它 | 会不会叫醒新会话 |
|---|---|---|---|---|
| `session-<pid>.json` | `units/session/runtime.ts:118-123`（`saveState` 唯一写口） | `AutoState`：`pid,cwd,sessionId,keepAlive,rounds,outcome,phase,startedAt,updatedAt,procStart?,handoffStage?,handoffPercent?,handoffReminders?,contextPercentMax?,lastHandoffAt?,idleNudges?,idleDate?,idleDueAt?`（`kit/state.ts:10-34`） | `session_start` → `rt.rehydrate(ctx, readState(process.pid))`（`extensions/pi-auto.ts:90`、`runtime.ts:217-221`）；`settle.ts:35-37 keepAliveNow`、`109 readState`；`night.ts:332 readState` | 不直接叫，但**决定叫不叫**：`keepAlive` 回灌、`idleDueAt` 被清、`idleNudges/idleDate` **保留**（`state.ts:106-124` 的 `...disk` 展开）⇒ 新会话继承上一会话当天的 idle 次数与交接 stage |
| `timers/<pid>.json` | `units/timer/store.ts:97-109 writeTimers`（唯一写方）；`units/timer/index.ts` 是唯一调用者 | 裸数组 `TimerEntry[]`：`id,dueAt,note,createdAt,source?,cwd?`（`store.ts:15-24`）**没有 sessionId、没有 procStart** | `session_start` → `timer.prune()`（`extensions/pi-auto.ts:96`）+ `timer.reconcile()`（`:98`）；`statusSegments/count/nextDue`（`timer/index.ts:112-122`）；`pending()` 注入（`extensions/pi-auto.ts:57`）；`ai` settle 的 `timer-wait`（`settle.ts:205`）；`auto_timer list`（`index.ts:169-182`） | **会**。`reconcile()`（`index.ts:79-93`）读到磁盘就 `arm()`；`fire()`（`:49-68`）走**本实例**的 `wake` ⇒ `pi.sendUserMessage` 投进新会话。`dispose(event)` 只在 `reason==="quit"` 清盘（`:126-131`），`/new`、`fork`、`reload`、`resume` 都留盘 |
| `bg/<pid>.json` | `units/bg/store.ts:80-92 writeJobs`（唯一写方）；`bg/index.ts` 唯一调用者 | 裸数组 `BgJob[]`：`id,pid,command,cwd,log,rcFile,startedAt,deadlineAt?,timeoutMs?,procStart?`（`store.ts:11-29`）**没有 sessionId** | `session_start` → `bg.prune()`（`extensions/pi-auto.ts:100`）→ `pruneDeadBgJobs`（`store.ts:108-121`）；`bg.refresh()`（`:105`）挂 5s 轮询（`bg/index.ts:83`）；`statusSegments` | **会**，两条通道：①活的 job 到 rc 落盘就 `wake(bg-done)`（`bg/index.ts:161-169`）投进新会话；②`prune` 把死条目**批量叫醒**一次（`extensions/pi-auto.ts:100` → `bg/index.ts:354-364` 文案「上次会话留下的 N 条后台命令已经没人收货」）|
| `bg/<id>/`（`out.log` / `rc`） | 命令本身（`bg/index.ts:295-307`） | 目录，不按 pid | `pruneDeadBgDirs` 按「索引是否有人认领 + 目录 1 天年龄」（`store.ts:167-196`） | 不直接叫；但**止血点**：索引被回收后现场只剩目录（`store.ts:129-161 referencedJobIds`） |
| `next/<cwdTag>.json` | `units/session/marker.ts:235-252`（只有 `auto_switch off+next` 写） | `NextMarker{version:1,at,pid,procStart,sessionId,cwd,next,todo,human}`（`marker.ts:203-219`）**已经有 sessionId + pid + procStart** | 进程外的 `handoff-watch`（只 glob `next/*.json`）；本进程 `clearNextMarker`（`switch.ts:138,184`） | 不叫醒任何会话。**不是等待件**，是留给进程外的「接手意图」。换会话不继承也不需要继承 |
| `boot-consumed/<slug>-<cwdTag>/` | `units/boot/index.ts:102-113`（rename CAS） | 归档的 `INBOX.md`（一次性） | `units/boot` 自己下一步 | 不叫醒。闸是 `PI_HUB_BOOT=1 && reason==="startup"`（`boot/index.ts:79-88`），**已经是会话级语义**，无需改动 |
| `audit.log` | `kit/paths.ts:132-145` | JSONL | 人/事后核对 | — |

补充：`takeover/`、`heartbeat/`、`config.json` 也在同一状态根，但不属本 lane 的等待件（`takeover/*.claim` 是 pi-agent-handoff 的换手认领）。

### 1.2 内存句柄（每个扩展实例一份，换会话即重建）

| 句柄 | 位置 | 谁清 |
|---|---|---|
| `handles: Map<id, Timeout>`（每条 timer 一个） | `units/timer/index.ts:47`，`arm/fire/dropWaiting/reconcile` 维护 | `dispose()` 清空（`:127-129`）；`session_shutdown` 调它（`extensions/pi-auto.ts:127`） |
| `rt.idleTimer` | `runtime.ts:64`，`idle.ts:437,454` 挂 | `clearIdle`（`idle.ts:365-374`），`session_start`（`:94`）、`session_shutdown`（`:120`）、settle 各分支 |
| `rt.nudgeTimer` | `runtime.ts:63`，`idle.ts:489` 挂 | `cancelNudge`（`idle.ts:498-504`）；`session_shutdown`（`extensions/pi-auto.ts:121`） |
| `rt.settleTimer` | `runtime.ts:66`，`settle.ts:53-54` 挂 | `cancel(rt.settleTimer)`（`extensions/pi-auto.ts:123`） |
| `bg` 的 `poller`（interval） | `bg/index.ts:73` | `bg.dispose()`（`bg/index.ts:368-373`）、`refresh()` 自查重入 |
| `night.handle` | `night.ts:316` | `night.dispose()`（`night.ts:354-359`） |

**关键事实 [直接证据]**：句柄随实例死亡，**磁盘件不随实例死亡**。`session_start` 之后新实例做的是
「`prune` + `reconcile` + `bg.prune` + `bg.refresh`」（`extensions/pi-auto.ts:96-105`）——即
**把上一会话的等待件原封不动捡起来**。这是「同 pid 换会话」串味的唯一机制。

### 1.3 `/new` 后的跳过闸（本次审计点 P5 的原文）

`units/session/start.ts:28` `REARM_REASONS = ["reload","new","resume","fork"]`；`:30-32` 先 `clearIdle()`；
`:43-53`：

```ts
const waiting = rt.pending();          // = timer.count() + bg.count()（extensions/pi-auto.ts:57）
if (waiting.timers || waiting.jobs) {
    audit({ kind: "timer-wait", cwd, timers, jobs, next });   // ← 只留审计就返回
    return;
}
rt.armIdle(...)                        // 只有「没有等待件」才排 idle
```

即：新会话**既继承旧会话的等待件，又因为继承来的等待件而不排自己的 idle**。
`pending()` 的实现完全没有 sessionId 维度（`extensions/pi-auto.ts:57`、`runtime.ts:227`）。

### 1.4 另外两个同族缺陷（同一根因，顺带记下来）

- **`/reload` 把 `off` 丢掉** [直接证据]：`session_shutdown` 里 `if (!state.keepAlive) removeState(state.pid)`（`extensions/pi-auto.ts:132-135`）对 `reason==="reload"` 同样生效；下一实例 `readState` 拿到 `null` ⇒ `rehydrate` 返回 `undefined` ⇒ `touch()` 用 `initialKeepAlive()`（默认 **true**，`state.ts:129-134`、`runtime.ts:139-149`）。所以 `auto_switch off` 之后 `/reload`，会话悄悄变回 on（还会被排 idle）。这与 start.ts 文件头「换实例后上一条线索还在」的自述直接矛盾。
- **夜间提醒会同一晚响两次** [直接证据 + 解释]：`night.ts:318` `lastDayKey` 是**模块级内存**，`/new` 换实例后归零；`socket` 求值用 `nightDayKey: lastDayKey`（`night.ts:339`）⇒ 23:31 被提醒过之后 `/new`，新会话再算一次「今天还没提醒过」（`policy/reminder.ts` 的判据只看这个入参）。落点是「按天跨会话」的语义，但闸是「按实例」。

---

## 2. 事实核对：audit.log 能不能给出可核对的实例？

**结论：不能。只有代码证据 + 一个可复盘的旁证，明确说「没有直接现场」。**

理由（都是直接证据）：

1. `audit.log` 的 schema 里**没有任何 pid、也没有任何 sessionId**。全量 10561 行（2026-12-07 起，2 MiB 已轮转过一次）按 `kind` 统计字段：`session-start` 只有 `{boot,cwd,firstInstall,keepAlive,resumed}`，`timer-set` 只有 `{cwd,dueAt,id,note,source}`，`timer-fired` 只有 `{cwd,dueAt,id,kind,lateMin,note,ts}`（见 `kit/paths.ts:132-145` 的 `audit()` 不注入 pid）。
   ⇒ **单看审计，无法证明「同一个 pid、两个不同会话」**，任一条 timer 链条都可以被解释成「另一个 cwd 相同的进程」。
2. 可做的替代核对，我做了两轮，结论都是「没抓到」：
   - `timers/<pid>.json` 里每条 `createdAt` vs `session-<pid>.json` 的 `startedAt`（后者是最后一次 `session_start` 的时刻，`state.ts:106-124` 会重置、`runtime.ts:125-154` 每次 touch 都写）。现场两个在册的定时器都在各自会话窗口**之内**（`timers/11005.json createdAt 04:03:53Z` vs `session-11005.json startedAt 02:34:30Z`；`timers/585364.json createdAt 04:09:36Z` vs `startedAt 01:51:25Z`）⇒ 当前磁盘上**没有**跨会话遗留的 timer 实例。
   - 会话 transcript（`~/.pi/agent/sessions/--cwd--/<ts>_<sessionId>.jsonl`，`type:"session"` 头里有 `id/cwd/parentSession`）里搜 `计时器到点`：45 条投递，按「set 调用所在 sessionId」与「到点消息所在 sessionId」对照，**同会话 11 条、跨会话 0 条**（其余 34 条对应的 `timer-set` 已被 audit 轮转掉，无法配对）。8 条能与 `timer-fired` 时间戳（±2s）严格配对的，全部落在**同一个会话窗口内**。
   - 顺便拿到一个**同 pid 多会话确实存在**的旁证：`next/bfe91ed6.json` 记 `pid:11005, sessionId:01a262bf-…, at 02:27:36Z`，而 `session-11005.json` 现在记 `sessionId:01a262f3-…, startedAt 02:34:30Z` ⇒ 同一 pid 在 02:34:30 确实换过一次会话（这是**直接证据**里最硬的一条，能证明「同 pid 换会话」在本机常态发生），但它旁边的 timer 是换会话**之后**才排的。

**为什么现场抓不到**（解释，非证据）：要串味需要 `timer 排下 → 同 pid 换会话 → 到点` 且**新会话活到那个时刻**；
实际工作流里换会话常伴随 `auto_switch off/handoff`（`switch.ts:140,187` 会 `clearPendingForOff` 撤掉本 cwd 的 timer），
真正的 `/new` 多发生在「这一批已经收口」之后，旧 timer 早已到点。所以这是**潜伏 bug，不是高频现场**——
这也正是必须先落判据（第 5 节）再用判据说话的理由：事后靠 audit 追不出来。

**给未来的最小改动**：`audit()` 的每条会话相关记录加 `sessionId`（`runtime.ts:150` 已有该值，注入 3 行即可），
`session-start`/`timer-wait`/`timer-fired`/`bg-done`/`off-cleared` 五个 kind 必须带。否则下一次回归仍然只能靠代码读。

---

## 3. 设计：等待件加会话归属

### 3.1 归属放在哪一层？——**条目级字段，文件名继续按 pid**

| 方案 | 取舍 |
|---|---|
| **(A) 文件名改成 `timers/<sessionId>.json`、`bg/<sessionId>.json`** | 优点：归属物理隔离，`readdir` 就能 GO 掉别人的。缺点：①`sessionId` 是 UUID，一个 pid 一生会堆 N 个文件（实测本机 3 天就是 1700 次 `session_start`，其中大量是同 pid），需要一个全新的 GC 面；②`/new` 之后**旧文件还在**，`pruneDeadTimerFiles` 的 `pidAlive` 判据失效（它是按 pid 的），得改成「进程死 + 文件年龄」；③`resume` 回旧会话时需要能重新找到旧文件 ⇒ 反而要维护 pid↔sessionId 索引 |
| **(B) 条目级 `sessionId` + 保留 `<pid>.json`**（推荐） | 优点：**一个 pid 仍然只有一个写方一个文件**（并发写风险不变，`writeJsonAtomic` 语义不变）；`/reload`、`resume` 因为 sessionId 相同而**自动继承**（零特判）；`/new`、`fork` 只需在读侧过滤 + 决定「休眠/收养」；GC 面不变（还是「pid 死 ⇒ 删」+ 新增「条目超龄 ⇒ 删」）。缺点：文件里会长期混着多个会话的条目，必须**显式**表达「休眠」而不是「看不见」，否则会出现「既没删也不武装」的黑洞 |
| (C) 只改内存、不落 sessionId | 直接不成立：实例重建后内存全丢，磁盘是唯一权威（`timer/store.ts:4` 文件头的自述） |

**推荐 (B)**。具体形状：

```ts
// src/units/timer/store.ts
/** 谁该为这条唤醒负责。 */
export type WaitOrigin =
    | "session"   // 默认：这条只属于排它的那个会话；换会话即休眠（旧会话的 checkpoint）
    | "shared";   // 显式跨会话：本 pid 里任何会话都可以被它叫醒（用户 /timer、长跑命令）

export type TimerEntry = {
    id: string;
    dueAt: number;
    note: string;
    createdAt: string;
    source?: string;
    cwd?: string;
    /** NEW：归属会话。v2 起必填；v1 老文件读到缺失 ⇒ 由 claimLegacyTimers() 补 "legacy-unknown"。 */
    sessionId: string;
    /** NEW：默认 "session"；source==="tui" 缺省 "shared"（见 §3.4）。 */
    origin?: WaitOrigin;
};

/** 文件信封（读侧兼容裸数组 = v1）。**加 procStart 是为了堵 pid 复用**：
 *  今天 timers/<pid>.json 没有进程身份，pid 被复用后新进程会捡起旧进程的 timer 并叫醒一个毫不相干的会话。 */
export type TimerFileV2 = {
    v: 2;
    pid: number;
    procStart: string;      // kit 的 procStart 口径，与 state/bg/marker 同一个
    entries: TimerEntry[];
};

export function readTimerFile(pid?: number): TimerFileV2 | null;   // v1 裸数组 ⇒ 归一成 {v:1,...}
/** 只返回「本会话会因此被叫醒」的条目：sessionId===self 或 origin==="shared"。 */
export function readTimers(pidOrSelf: number | { pid?: number; sessionId: string } ): TimerEntry[];
```

`TimerEntry.sessionId` 与 `origin` 的**写侧**只有两处，都在 `units/timer/index.ts`：
`auto_timer set`（`:215-222`，`sessionId: ctx.sessionManager.getSessionId()`，`origin` 由参数 `shared` 决定，默认 `"session"`）
与 `/timer`（`:292-298`，`source:"tui"` ⇒ `origin:"shared"`）。

### 3.2 每一层的「谁读、读成什么」

| 读点 | 现状 | 目标 |
|---|---|---|
| `timer.reconcile()`（`timer/index.ts:79-93`） | 见盘就 arm；到点的立即 `fire()` | 只 arm/fire `readTimers(self)` 的结果；**休眠条目既不 arm 也不 fire，也不删** |
| `timer.count()/nextDue()/statusSegments()`（`:112-122`） | 全部条目 | 只算本会话（`origin:"shared"` 计入）；`auto_timer list` 额外一行「休眠 N 条（其他会话）」 |
| `timer.dropWaiting(cwd)`（`:95-109`） | 按 cwd 撤 | 改签名 `dropWaiting(scope: {sessionId, cwd})`：撤 `sessionId===self && origin!=="shared"`（**加 cwd 只作二次收窄**，让「清本会话」不误伤同 cwd 的 shared 件）|
| `rt.pending()`（`extensions/pi-auto.ts:57` / `runtime.ts:26`） | `timer.count()+bg.count()` | 加 `sessionId` 入参；只数本会话 + shared ⇒ `timer-wait` 闸自动正确 |
| `bg.refresh()` 轮询（`bg/index.ts:75-178`） | 任何 job 结束都 wake | 只对本会话/shared 的 job `wake`；别人的 job 结单后写 `settledAt` 留在索引里（见 §3.5） |
| `bg.prune()`（`:351-367`） | 死条目批量叫醒 | 只叫醒本会话的；别人的死条目静默回收（`audit bg-lost` 带 `foreign:true`，不 wake）|
| `state.rehydrate`（`state.ts:106-124`） | 按 pid+cwd+procStart 回灌，保留 `idleNudges/idleDate/handoffStage/handoffReminders/lastHandoffAt` | 加「同 sessionId 才保留会话内预算」：`disk.sessionId === sessionId` ⇒ 原样；否则 `idleNudges/idleDate/handoffStage/handoffReminders/handoffPercent/contextPercentMax` 全部归零，只继承 `keepAlive`（+ 一个显式的 `sessionScope` 见 §3.4） |

### 3.3 策略矩阵（按 `session_start.reason`，判据全部来自宿主）

宿主契约（`pi-coding-agent/dist/core/extensions/types.d.ts`）：
`SessionStartEvent{reason: "startup"|"reload"|"new"|"resume"|"fork", previousSessionFile?}`（`:602-609`）；
`SessionShutdownEvent{reason: 同五种, targetSessionFile?}`（`:663-668`）。
`newSession()` 的实现在 `dist/core/agent-session-runtime.js:168-196`：`reason:"new"`、`previousSessionFile` 有值，
**`parentSession` 只在调用方传 `options.parentSession` 时才写进新会话头**（`:180-183`）。

| reason | 身份判据 | `keepAlive`（开关） | 会话内计时器 | 后台命令 | idle 当天预算 / 交接 stage | 依据 |
|---|---|---|---|---|---|---|
| `startup` | 新进程（pid 必是新） | **不继承**（`initialKeepAlive()` 默认 on） | **不继承**；同时必须过 `procStart` 闸（pid 复用防线） | 索引整体按 `procStart` 判废（含 `bg-lost` 审计） | 不继承 | 今天 `rearmAfterStart` 已经 `startup-rearm-skip`（`start.ts:35-38`），本 lane 不动这条；只补 procStart 闸 |
| `new`（人类 `/new`） | `reason==="new"` 且 `ctx.sessionManager.getHeader()?.parentSession` **为空** | **不继承**（新会话默认 on）——但见 §3.4 的 `off` 语义：**off 的会话被 `/new` 之后应该是 on**，且必须**互不干扰**（不要因为上一会话 off 而删盘导致下个会话莫名 on，也不要因为上一会话 on 而把新会话当接续） | **不继承**（休眠，不 arm、不 fire、不删）| **不继承**（休眠；不 wake） | 不继承（归零） | 今天的行为恰恰相反：`state.ts:106-124` 保留，`reconcile()` 全捡 |
| `new` + `parentSession` 有值（**交棒/克隆**） | 同上，`getHeader().parentSession` 非空 | 继承（谱系延续） | **收养**（`sessionId` 改写成本会话的，或 `origin` 标记 `adopted`）——但注意交棒路径已经先 `clearPendingForOff`（`switch.ts:140`），所以实际是「通常为空」；这条规则的价值是**语义自洽**，不是让交棒继承 timer | 收养 | **不继承**（新会话 = 新上下文，交接 stage 必须从 0 起算，否则新会话基线就超线会乒乓 —— `state.ts:32-33` 的 `lastHandoffAt` 就是为了压这个，但它不该压 budget） | `/handoff-new` 走 `ctx.newSession({parentSession})`（`pi-agent-handoff/extensions/pi-agent-handoff.ts` 文件头 `:13-15`），宿主报 `reason:"new"` —— **单看 reason 无法区分人类 /new 与交棒**，必须看 `parentSession` |
| `fork`（宿主 `/fork`、分支会话） | `reason==="fork"` | 继承 | **收养**（re-arm 到本会话）——同一段对话的分支，等待的是同一件事 | 收养 | 不继承（新上下文） | `agent-session-runtime.js:230-266`：fork 都是 `SessionManager.create().newSession({parentSession})` 或 `createBranchedSession` ⇒ 血缘明确；`start.ts:28` 今天已经把 `fork` 算进 `REARM_REASONS`，与「收养」一致 |
| `resume`（同进程换到另一份会话文件） | `reason==="resume"` | **继承该会话自己的**（`rehydrateState` 的结果是那份会话的 `keepAlive`）| **继承该会话自己的**：`sessionId` 命中就 arm；其它会话的休眠 | 同上 | **继承该会话自己的**（同 sessionId ⇒ 原样） | `agent-session-runtime.js:150-163`：`resume` 打开的是**磁盘上已存在的会话**，它的 sessionId 是老的 ⇒ 按 sessionId 归属就自动正确 |
| `reload` | `reason==="reload"` | 继承（**必须**；今天被 `removeState` 破坏，见 §1.4） | 继承（sessionId 未变 ⇒ 同一份）| 继承 | 继承 | `agent-session.js:3183`：`emit({type:"session_start", reason:"reload"})`，**会话没换** |

**一句话矩阵**：`startup` 不继承；`new`（无血缘）丢弃；`new`（有 `parentSession`，即交棒/克隆）与 `fork` 收养；`reload`、`resume` 继承。
**实现形态**：

```ts
// src/units/session/start.ts
export type InheritPolicy = "none" | "adopt" | "own";
export function inheritPolicyFor(reason: string, parentSession?: string): InheritPolicy {
    if (reason === "startup") return "none";
    if (reason === "reload" || reason === "resume") return "own";   // sessionId 相同 ⇒ 行为等价于「继承」
    if (reason === "fork") return "adopt";
    if (reason === "new") return parentSession ? "adopt" : "none";
    return "none";                                                   // 未知 reason 一律保守
}
```
`parentSession` 取自 `ctx.sessionManager.getHeader()?.parentSession`（`session-manager.d.ts:6-13` 的 `SessionHeader`，`getHeader` 在 `ReadonlySessionManager` 的 Pick 里，`:178`）。
**注意**：`touch()` 的 `try/catch` 已经把 ctx 可能抛错的路径兜住（`runtime.ts:131-138`），取 header 也要照抄这个兜底（旧 ctx 一碰就抛是致命错误）。

### 3.4 `auto_switch off` 清场语义 → 「清本会话」

今天：`dropWaiting(cwd)` 按 cwd 撤（`timer/index.ts:95-109`），并且**刻意不撤没有 cwd 的条目**——注释写「TUI `/timer` 排的，不绑定工作目录，属于会话本身，收工不能连带撤掉」（`:97`），测试也钉住了（`test/pi-auto.test.mjs:1348`）。

目标语义（**推荐**）：

- `off` = 清**本会话**的等待件：`sessionId === self && origin !== "shared"`。cwd 不再是判据（cwd 只用于展示与 supersede 互斥）。
- `origin === "shared"`（用户 `/timer`、显式 `auto_bg({shared:true})`、以及将来「跨会话长跑」）**off 不撤**——但 off 之后本会话不会再被叫醒，于是它们变成「休眠 + 无人收」的黑洞。**因此 off 的文案必须列出来**：`"保留 2 条显式共享等待件（/timer 1 条、shared bg 1 条）：本会话已收工，它们只会在本 pid 的下一个会话里叫醒"`，并在 `off-cleared` 审计里加 `keptShared: n`。这是「显式标记而不是猜」的代价：可见、可审计。
- 兼容：今天的测试 `test/pi-auto.test.mjs:1348` 断言「TUI `/timer`（无 cwd）不被 off 连带撤」——用 `origin:"shared"` 表达后**该断言仍然成立**（改成断言 `origin` 而不是「没有 cwd 字段」即可，两行 diff）。
- `keepAlive` 的归属：**按会话**。所以 §1.4 的 `removeState` 问题必须一起修：`session_shutdown` 里只有 `reason==="quit"` 才 `removeState`；`reload`/`new`/`fork`/`resume` 一律保留文件（`keepAlive` 由 `rehydrateState` 按 reason 决定继承与否，矩阵已在 §3.3）。这同时把「off + /reload 变 on」堵死。

### 3.5 bg 的「休眠」怎么表达（不要删现场）

`BgJob` 加三个字段：

```ts
export type BgJob = {
    ...;
    /** NEW：排这条的会话。 */
    sessionId: string;
    /** NEW：默认 "session"；auto_bg({shared:true}) 才是 "shared"。 */
    origin?: WaitOrigin;
    /** NEW：谁的会话已经不在了，但命令还跑完/死了 ⇒ 结单留档，不叫醒。 */
    settledAt?: string;
    rc?: string;
};
```

轮询策略（`bg/index.ts:83-177` 改写要点）：

1. 只对 `sessionId === self || origin === "shared"` 的 job 走今天的四条 `wake`（done/lost/timeout）。
2. 别人的 job：继续轮询（5s 一次，代价可忽略），一旦终态就写 `settledAt/rc` 留在索引里、`audit bg-done-foreign`、**不 wake**。
3. 归属会话回来（`resume`，或 `new+parentSession` 收养）时，`session_start` 一次性批量投一条「bg 收货」消息
   （复用今天 `prune` 的那条通道，`dedupeKey:"bg-lost-prune"` 换成 `"bg-receive"`），投完删条目。
4. 归属会话永远不回来 ⇒ 进程死时按 `procStart` 判废（今天 `pruneDeadBgJobs` 已经按 `pidAlive(job.pid)`，要补「索引信封的 procStart ≠ 当前 ⇒ 整份索引作废」）。
5. 超时保底对别人的 job **照样执行 SIGTERM/SIGKILL**（那是「命令不许永久挂住」的安全阀，与叫醒谁无关），但文案只在本会话有主时才 wake，否则只落审计。

---

## 4. 老文件迁移（无 `sessionId` 的 `timers/<pid>.json`）

**原则：不静默删、不静默认领、不让它叫醒错的会话。**

`readTimerFile()` 读到**裸数组**（v1 形状）时的路径：

1. **进程身份先判**：文件里没有 `procStart`（v1 就是没有）。用 `session-<pid>.json` 的 `procStart`（同一进程写着，`runtime.ts:121`）作为本进程身份；`pidAlive(pid, procStart)` 为假 ⇒ 这是**死进程**的遗留，走今天的 `pruneDeadTimerFiles`（`store.ts:117-140`）删掉（先落 `timers-legacy-pruned` 审计）。
2. **活进程 + v1 文件 ⇒ 逐条判「是不是本会话的」**，判据用**时间窗**（不猜内容）：

   | 条件 | 处理 | 审计 |
   |---|---|---|
   | `createdAt >= state.startedAt`（本会话开始之后排的） | **认领**：改写 `sessionId=self`、`origin` 按 `source`（`"tui"`→`shared`，其余 `session`），写回 v2 信封 | `timer-legacy-claimed` |
   | `createdAt < state.startedAt` **且** `source === "tui"`（用户显式 `/timer`） | **不删**，标 `sessionId:"legacy-unknown"`、`origin:"shared"`（用户显式意图跨会话成立），**照常 arm** | `timer-legacy-adopted-user` |
   | `createdAt < state.startedAt` **且** `source !== "tui"`（agent 的 checkpoint） | **不删、不 arm**：标 `sessionId:"legacy-unknown"`、`origin:"session"`，**休眠**；`auto_timer list` 与 `off` 文案都列出来（「旧版本遗留 N 条，不会叫醒本会话；`auto_timer cancel all` 或 `auto_timer adopt <id>` 处理」） | `timer-legacy-dormant`（**只记一次**，用今天的 `salvageWarned` 同款去重，`store.ts:53,70-72`） |
   | `createdAt` 解析不出来 | 同「非 tui 老件」⇒ 休眠，不删 | `timer-legacy-dormant reason=no-timestamp` |

3. **TTL**：休眠条目 `dueAt < now - 7 天`（`MAX_TIMER_MS` 上限，`store.ts:13`）⇒ 属于「早就过了」，回收但**先审计** `timer-legacy-expired`（保住「不静默丢」）。
4. **迁移是惰性的**：不写一次性迁移脚本、不在 `session_start` 批量改写；`claimLegacyTimers()` 只在 `reconcile()` 前跑一次，且**写失败就保持旧形状继续跑**（`writeJsonAtomic` 已经「失败不抛」，`paths.ts:40-42`）。
5. `bg/<pid>.json` 老索引同理：没有 `sessionId` 的 job 按 `startedAt >= state.startedAt` 认领，否则休眠（`settledAt` 不写、不 wake、不删），`bg` 的回收仍靠「归属会话回来收货 / 进程死」；`pruneDeadBgDirs` 的「有人认领」判据要把休眠条目也算「认领」（`store.ts:129-161` 只读 id 集合，天然成立）。
6. 文件名**不改**（保持 `timers/<pid>.json`）：v1 与 v2 靠形状区分，读者只有本包一个，不需要双读期。

---

## 5. 判据（node:test 用例清单，含阴性控制）

夹具现状（`test/helpers.mjs:44-60`）：`createHost({cwd, sessionId, dir, ...})`，`dir` 可复用 ⇒ **同一个进程、同一个 pid、
两个不同 sessionId 的实例**已经是现成能力（`test/pi-auto.test.mjs:812` 就是靠它做「换会话回灌」的）。
需要补的夹具能力（测试侧，不动生产）：`createHost` 加 `parentSession` 参数 + `sessionManager.getHeader()`
（现在只有 `getSessionId/getCwd/getSessionFile`，`helpers.mjs:139`），返回 `{type:"session",version:3,id:sessionId,cwd,parentSession}`。

拟新增 `test/session-scope.test.mjs`（**12 个用例**，文件名按 lane 归口）：

| # | 用例 | 断言要点 | 类型 |
|---|---|---|---|
| 1 | **阴性控制（核心）**：A(sessionId `s1`) `auto_timer set after:"30ms"` → `shutdown("new")` → 同 dir 起 B(`s2`) `boot({reason:"new"})` → 等 200ms | B 的 `sent` 里**没有**任何 timer 文案；`timers/<pid>.json` 里该条目仍在且 `sessionId==="s1"`（休眠，不删）；审计有 `timer-dormant` | 负向 |
| 2 | 对照：同一份代码 `reload` 时**必须**叫醒（防止把 /reload 一起打死） | A(`s1`) set → `shutdown("reload")` → B(`s1`, 同 sessionId) `boot({reason:"reload"})` → 等 200ms ⇒ timer 文案出现且条目被移除 | 正向 |
| 3 | `resume` 必须保留：同 pid，A(`s1`) set → `shutdown("resume")` → B 以 `s1` `boot({reason:"resume"})` | timer 文案出现；v2 条目 `sessionId` 未变 | 正向 |
| 4 | `fork` 收养：A(`s1`) set → `shutdown("fork")` → B(`s3`, `parentSession="/…/s1.jsonl"`) `boot({reason:"fork"})` | timer 文案出现在 B；条目 `sessionId` 被改写成 `s3`；审计 `timer-adopted by=fork` | 正向 |
| 5 | `new` + `parentSession`（交棒/克隆）收养：同上但 `boot({reason:"new"})` + `parentSession` 非空 | 同 4 | 正向 |
| 6 | **阴性控制**：`new` 但 `parentSession` 为空 ⇒ 不收养 | 无 timer 文案；条目休眠 | 负向 |
| 7 | **无 sessionId 的老文件不被静默删除**：手写 `timers/<pid>.json` = 裸数组 `[{id,dueAt:now+40,note,createdAt:<早于 startedAt>,source:"agent"}]` → `boot({reason:"new"})` | ①400ms 后无唤醒；②重新读盘条目**仍在**（`json.load` 长度 1，`sessionId==="legacy-unknown"`）；③审计含 `timer-legacy-dormant`；④`auto_timer list` 文案含「旧版本遗留」 | 负向 + 不丢 |
| 8 | 老文件里的**用户 `/timer`**（`source:"tui"`, `createdAt` 早于 `startedAt`）在 `/new` 后**仍叫醒**（不许静默丢用户意图） | 40ms 后 timer 文案出现；条目被移除；审计 `timer-legacy-adopted-user` | 正向 |
| 9 | **pid 复用防线**：`timers/<pid>.json` 写成 v2 信封但 `procStart:"999999"`（≠ 当前进程） | 不 arm、不 wake；整份文件按死件回收（`timers-legacy-pruned` 审计），且**不删**用户 tui 条目（改休眠） | 负向 |
| 10 | `off` = 清本会话：A(`s1`) 排 2 条（agent 1 条 + `/timer` 1 条）→ `auto_switch off` | agent 那条被撤（`off-cleared.timers===1`）；`/timer` 那条**保留**且 `origin==="shared"`；`off-cleared.keptShared===1`；`auto_switch off` 文案里点名「保留 1 条显式共享等待件」 | 正向 |
| 11 | `off` 之后 `/new`：**开关与预算按会话重置**（今天会被 `removeState` 搅成「莫名 on」） | A(`s1`) off → `shutdown("new")` → B(`s2`) `boot({reason:"new"})` ⇒ `state().keepAlive===true`（默认）**但**审计 `session-start` 带 `sessionId` 且 `idleNudges===undefined`；再对照 `reload`：A off → `shutdown("reload")` → B(`s1`) ⇒ `keepAlive===false`（**这条今天会失败，是本 lane 的一个真修**） | 正向 + 回归 |
| 12 | `bg` 阴性控制：A(`s1`) `auto_bg run` 一条 60ms 命令 → `shutdown("new")` → B(`s2`) `boot({reason:"new"})` | B **不**收到 `后台命令结束`；job 仍在索引且 `settledAt` 已写（终态留档）；B 的 `boot` 之后 `bg.prune` 不批量叫醒别人的死 job（审计 `bg-lost foreign:true`、无 wake）| 负向 |

**辅助单测（并入现有文件，不单列用例）**：
- `inheritPolicyFor` 纯函数表（5×2 组合，含未知 reason ⇒ `"none"`）→ 放进 `pi-auto.test.mjs` 的纯函数区。
- `readTimerFile` 兼容：v1 裸数组 / v2 信封 / 坏 JSON（沿用 `timers-corrupt` 的 `.bad` 语义，`store.ts:61-73`）。
- `claimLegacyTimers` 的四个分支（§4 表格四行）用纯函数直测，不启宿主。
- 现有 `test/auto-wake.test.mjs:26-40`（`reason=new|fork` 也重排 idle）在「new 不继承」之后语义变了：新会话没有等待件 ⇒ 仍然排 idle ⇒ **该用例不受影响**；但 `:57-70`（`reload` + 有 timer ⇒ `timer-wait`）要继续通过（reload 继承 ⇒ 仍 `timer-wait`）。这两条是**回归锚点，不许改断言**。
- 现有 `test/pi-auto.test.mjs:812`（回灌保留 idle 当天预算）在「同 sessionId 才保留」下**仍然通过**（夹具默认 `sessionId:"sess-1"` 前后一致），改动后必须仍然通过 —— 这是「没有把 reload 语义改坏」的证据。

**gate**：`npm test -w pi-auto-unattended`（外加 `npm run typecheck -w pi-auto-unattended`）。
PLAN 要求 pass 13 fail 0 起不得少（`PLAN.md:§3`）。新增 12 个用例后总数只增不减。

---

## 6. 风险 / 未决 / 建议的落地顺序

1. **顺序风险（PLAN 已写死）**：L3 依赖 L2（同包，避免双 writer）。`clearPendingForOff` 的调用点有一半在
   `units/session/switch.ts`（`:140` handoff、`:187` off），L2 会把 handoff 那段搬走 ⇒ L3 必须在 L2 之后动
   同一批文件，否则 rebase 冲突面很大。
2. **`origin` 的默认值是最容易被后来人改坏的**：`/timer` ⇒ `shared` 是「不许静默丢用户意图」的唯一实现；
   建议在 `store.ts` 顶部用一段注释把这个**为什么**写死（今天的 `store.ts:27-31` 已有同款事故注释的先例）。
3. **`off` 保留 shared 件 = 新的黑洞面**：必须靠文案 + 审计 + `auto_timer list` 三处可见，否则和今天
   「cwd 为空就撤不掉」是同一种隐性债（只是从「悄悄撤」变成「悄悄留」）。这条是本设计**最需要复审**的一处。
4. **`session-<pid>.json` 的 `procStart` 闸只管进程，不管会话**：`rehydrateState` 放行条件是 `pid+cwd+procStart`
   （`state.ts:106-124`），也就是说 `/new` **必然**放行 —— 所以「新会话不继承预算」只能在 `rehydrateState` 里按
   `reason` 显式决定，不能靠现有闸。建议直接把 `rehydrateState(disk, cwd, sessionId, policy)` 改成显式传
   `InheritPolicy`，**不要**在里面再读一次 ctx（纯函数更好测）。
5. **审计缺 sessionId（§2）**：不补的话下一次回归仍然「只有代码证据」。建议把「`sessionId` 进审计」当成
   本 lane 的第 0 号改动（3 行），后面所有判据才有可核对的留痕。
6. **未决（需要父会话裁）**：
   - `idleNudges` 的「每天」到底是「每会话每天」还是「每 cwd 每天」？代码注释写「每个会话每天最多推几次」
     （`idle.ts:33`），而 `rehydrateState` 跨会话保留（`state.ts:106-124`）并被测试钉住（`pi-auto.test.mjs:812`）。
     本草案按 **每会话每天**（同 sessionId 才保留），这与注释一致、与测试也兼容（夹具 sessionId 不变）。
   - `bg` 的「休眠 job 继续轮询但不叫醒」要不要保留轮询？不轮询的话 `bg-lost` 永远不会记（今天就靠轮询发现）。
     本草案选「继续轮询、不 wake」，代价是别人的死命令会一直留索引到进程退出。
7. **回滚**：所有改动都是**加字段 + 读侧过滤**，回滚 = 把 `readTimerFile`/`readJobs` 的过滤条件删掉并忽略
   `sessionId/origin`；v2 信封里多出来的字段对旧代码是「未知字段」，`readTimers` 的 `filter`（`store.ts:94`）
   只看 `dueAt/id` ⇒ **旧版本能直接读 v2 文件**（向后兼容已验，代码级）。所以不存在「回滚要反向迁移」的问题。
