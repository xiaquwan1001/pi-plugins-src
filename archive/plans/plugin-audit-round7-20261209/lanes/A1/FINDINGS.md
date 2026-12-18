# A1 lane — 回归面取证（插件配合审计第 7 轮，2026-12-09）

范围：`pi-auto/src/units/session/settle.ts`、`units/timer/{store,index}.ts`、`units/boot/index.ts`、`src/contract.ts`、
`pi-plugin-kit/index.mjs:mergeBatch`、`pi-mailbox/src/delivery.ts`（改动本体 = commit `d8144d7`，已发布 pi-auto 2.1.0 /
mailbox 0.7.1 / kit 0.2.0）。只读取证：未改产品代码、未 install、未 commit、未 reload。

## 一页结论

1. **改动的四条主路径都落地了，但「重排程」这件事仍是漏的**：`pendingHandoff` 加了 60s 兜底，可同一个洞的另外三支
   （`beforeSettle(outcome!=completed)`、`afterSettled` 派发同步抛错、`watchHandoff` 重试支）**clearIdle 之后依然零排程**，
   实测两支可复现（§F3/§F4/§F5）。
2. **新兜底句柄没保存、没有代际号**：`armPendingTimeout` 的 `once()` 句柄谁都不撤，它会到点清掉**之后才置位**的
   pendingHandoff —— 实测「显式 `auto_switch handoff` 的 `/handoff-new` 一次都没派出去」（§F2，唯一 P1 级候选之外最该修的）。
3. **boot 24h 年龄闸把指针连带杀掉**：`inbox-stale` 分支在 `assembleBootBrief()` 之前 `return`，陈旧 INBOX + 有效
   `pointers` ⇒ 整个开机简报 0 字节注入（实测 `injected: 0`）。这是本批**唯一真正的功能回归**（§F1，P1）。
4. **mergeBatch 是语义等价重构**（对拍 5 个边界 + 逐行比旧实现）：同源键 = `from === "pi-auto"`（不看 cwd）；
   dedupe 只留最新（ts → 退回文件名/下标）；followUp 只污染 `merged.deliverAs`，`singles` 各自取，顺序不变；
   唯一实质损失 = 落选件的 `attachments`/`expiresAt` 不留在任何结果里（当前无路径带附件 ⇒ P3）。
5. **contract 收窄无消费方**：65 个删名在本机 `~/pi-hub-suite`、`~/.pi/agent/extensions`、`~/work/pi-subagents-7db673d4`
   及全 `$HOME`（排除 node_modules/Trash/backups）**零 import**；published `./contract` 子路径是 breaking 变化，
   却没进 CHANGELOG 2.1.0（§F8，P3）。

计数：**P0 0 / P1 1 / P2 4 / P3 9**（共 14 条）。基线：`node --test 'test/*.test.mjs'`（pi-auto）= 93/93 pass。

---

## §Q1 状态机跳转表（settle.ts）

入口顺序：`agent_before_settle → beforeSettle`、`agent_settled → afterSettled`、`session_start → rearmAfterStart`。

| 支 | 触发 | 锚点 | 清 idle | 排程动作 | 零排程风险 |
|---|---|---|---|---|---|
| B0 `!keepAlive` | 手开会话 settle | `settle.ts:197` | 否 | 无（只 notify） | 无（关着） |
| B1 `pendingHandoff` | settle 时 pending 已置 | `settle.ts:212-217` | 是 | `armPendingTimeout`（60s） | 有：兜底本身见 §F2 |
| B2 `outcome!=completed` | aborted/error settle | `settle.ts:220-224` | 是 | **无**（靠 agent_settled） | **是（§F3，实测）** |
| B3 `hit && auto` | 上下文到交接线 | `settle.ts:232-252` | 是 | 置 pending + `armPendingTimeout` | 同上 §F2 |
| B4 `hit && !auto` | 到线只提醒 | `settle.ts:253-257` | 是 | `wake(followUp)` | 有：wake 丢则死（§F5 同型，未实测） |
| B5 有等待件 | timers/jobs>0 | `settle.ts:259-269` | 是 | 无（到点自叫） | 无（有 waiting 件） |
| B6 默认 | 无等待件 | `settle.ts:272` | — | `armIdle` | 无 |
| C1 `pending && aborted` | 人按 Esc 撤交棒 | `settle.ts:281-291` | （前面已清） | `armIdle` iff `rt.state.keepAlive` | 无（判据齐） |
| C2 `pending` 派发 | 正常交棒 | `settle.ts:293-309` | （前面已清） | `watchHandoff`（15s 轮询） | 见 W1–W4 |
| C2' 派发同步抛错 | `sendUserMessage` 抛 | `settle.ts:310-315` | （前面已清） | `renew`⇒收工；**`auto`⇒无** | **是（§F4）** |
| W1 换手确认 | sessionId 变 | `settle.ts:108-112` | — | 无（新会话 `rearmAfterStart` 接手） | 无（reason=new/fork 都在 REARM_REASONS） |
| W2 没换手·第 1 次 | 到 deadline | `settle.ts:126-134` | — | 只 `wake(followUp)` 并已 `cancel` 轮询 | **是（§F5）** |
| W3 没换手·第 2 次 | 到 deadline | `settle.ts:137-140` | — | `armIdle`（**不查 keepAlive**） | 无排程问题，见 §F7 |
| W4 窗口内 | 每 150ms | `settle.ts:113` | — | 继续轮询 | 无 |

**「arm 两次」检查**：`armIdle` 是单槽（`idle.ts:190` 先 `clearTimeout(host.idleTimer)`）⇒ **不存在双活 idle 计时器**；
`scheduleNudge` 有 `if (host.nudgeTimer) return`（`idle.ts:216`）。所以「双计时器」在实现层不可能，能出的只是
**审计上多一条 `idle-armed` + `idleDueAt` 被推后**（W3 与兜底句柄同时到点时）。

**「清 idle 后没有 armIdle」**：B2（`settle.ts:222`）、C2'（`settle.ts:313`，仅 `kind=auto`）、W2（`settle.ts:126-134`
取消轮询后只靠 waker）三支；另有 `settle.ts:333`（aborted 非 nudge 支，见 §F13，属产品口径）。

---

## §Q2 mergeBatch 语义边界（实测）

复跑：`node .pi/plans/plugin-audit-round7-20261209/lanes/A1/repro/q2-mergebatch.mjs`（输出见下）

- **同源键怎么算**：`source` 只是「谁参与合并/去重」的开关（mailbox 传 `isSource: it.message.from === "pi-auto"`，
  `delivery.ts:110`；auto 传 `isSource: () => true`，`wake.ts:63`）。**cwd 不参与任何判据**；去重键只有 `dedupeKey`
  （pi-auto 自己在写侧把它做成 `timer:<cwd>`，`timer/index.ts:57`）。没有 dedupeKey 的件永远不参与去重，但仍进 `merged`。
- **dedupeKey 只留最新**：先比 `Date.parse(ts)`，不可比时比 `orderOf()`（mailbox = 文件名，auto = 队列下标），
  相等时**后到者胜**（`>` 严格大于 ⇒ 相等则留先到的）。落选者只留 `{item, reason:"dedupe:<key>"}`。
- **丢不丢 expiresAt/attachments**：**丢**。B1 实测 `batch:["200.json"]`，落选件 `100.json` 的
  `attachments:[{path:"/tmp/a.png"}]` 与旧 `expiresAt` 不进任何结果字段；`planDelivery` 的 `merged.attachments`
  只来自幸存件（`delivery.ts:123-125`）。今天无路径可触发（pi-auto 2.x 不再写信箱；微信网关不走 pi-auto 源）。
- **followUp 污染整批**：B3 实测 3 条里 1 条 followUp ⇒ `merged.deliverAs="followUp"`；但 **`singles` 不受污染**
  （每条各自 `resolveDeliverAs`，`delivery.ts:148`），且 `planDelivery` 的 `merged` 只由 pi-auto 源构成 ⇒ 不会把微信件抬成 followUp。
- **次序**：`mergeBatch` 保入参相对顺序（`index.mjs:298-299` 用 filter 保序）；`drainInbox` 先投 `singles` 再投 `merged`
  （`delivery.ts:344-353`），**与旧实现一致**（旧 `planDelivery` 同样输出 singles/merged 两段，drain 循环未动）。
  逐行比过旧实现（`git show d8144d7^:pi-mailbox/src/delivery.ts`）：旧版「新者胜时把 prev 从 live 摘掉再 push 到尾部」
  与新版的「保原位」在 pi-mailbox 的调用面上等价（新者恒在旧者之后）。
- **边界 B5（同一对象引用出现两次）**：`merged.count=3` 里含重复项，同时它又进了 `dropped` ⇒ 计数虚高、同一条既投又扣。
  当前调用方不可触发（`readdirSync` 唯一文件名 / auto 的 `Map` 唯一键）。§F12。

---

## §Q3 contract.ts 删掉的 65 个导出名（实测）

复跑（在 `pi-auto/` 下）：`node -e` 见下；消费方扫描：
`grep -rn "pi-auto-unattended\|pi-auto/src/contract\|pi-auto/contract" ~ --include=*.{mjs,ts,js}`（排除 `node_modules`/`Trash`/`backups`）

- 收窄面：`contract.ts:10-28` 12 条显式名单 → 实导 48 个名字；13 个源模块共导出 113 个 ⇒ **删 65 个**（与 commit message 一致）。
  其中 `units/night.ts` 整模块不再转出（`NightUnit`/`createNightUnit`）。
- 已发布面：`pi-auto/package.json:29` `"./contract": "./src/contract.ts"` 是**对外子路径**；`npm view pi-auto-unattended time`
  ⇒ 2.1.0 发布于 `2026-12-09T03:41Z`（=11:41+0800），晚于 `d8144d7`（11:35+0800）⇒ 删名**已在 npm 上**。
- **消费方盘点结果（0 处 import 已删名字）**：
  - `~/pi-hub-suite`：全仓只有 1 处提及 pi-auto（`pi-hub/src/boot.mjs:3` 注释），**无 import**；
  - `~/.pi/agent/extensions`：无提及；
  - `~/work/pi-subagents-7db673d4`：无提及；
  - 仓内只有 3 个消费者，全部只用保留名：`pi-auto/test/helpers.mjs:8`、`pi-auto/test/boot-brief.test.mjs:17`、
    `pi-auto/test/pi-auto.test.mjs:30-54`、`pi-mailbox/bin/contract-check.mjs:317,352`（C5 要 `autoRoot`，C6 要
    `statePath/timersPath/bgIndexPath/autoRoot`，都保住了）。
  - `pi-agent-handoff/src/config.ts:88`、`test/harness.mjs:201` 只**注释里**引用 `pi-auto/src/contract/paths.ts`（旧路径名），不是 import。
- 结论：**当前无破坏**；风险只剩两处文档面向 → §F8（CHANGELOG 缺这一条）+ 下面复跑命令里的导出面快照命令。

快照/复跑（在 `pi-auto/` 下）：
```bash
node --input-type=module -e '
const m = await import("./src/contract.ts");
const names = Object.keys(m).sort();
console.log(names.length, names.join(","));'
# 与发布面对拍：npm pack --dry-run 里 src/contract.ts 在同一份 files 白名单内（package.json:34-38）
```

## §Q4 boot 24h 年龄闸（实测 + hub 写入点取证）

- **字段/时区**：`ageMs = now() - fs.statSync(inboxPath).mtimeMs`（`boot/index.ts:118-123`）——`mtimeMs` 与 `Date.now()`
  都是 **epoch 毫秒**，**无时区参与**；判据是 `ageMs > 24h`（`boot/index.ts:124`）。`now` 可注入（测试用）。
  唯一 TZ 痕迹是归档文件名 `new Date(now()).toISOString()`（`boot/index.ts:104`）用 UTC，与运维看的本地时间不一致 —— 纯可读性（§F14）。
- **hub 写 INBOX 的路径**：**hub 不写**。`~/pi-hub-suite` 全仓 grep `INBOX` = 0 命中；`PI_HUB_BOOT=1` 只在
  `pi-hub/src/pi-session.mjs:79`（`liveSessionEnv`）一处赋值。`.pi/boot/INBOX.md` 是**项目侧手写的一次性文件**。
  本机现状：`~/Median/.pi/boot/pointers`、`~/y700-elden/.pi/boot/pointers` 存在且 **`pointers` 被 git 跟踪**
  （`git -C ~/Median ls-files .pi/boot` ⇒ `.pi/boot/pointers`），**两个项目都没有 INBOX.md**。
  ⇒ 误判面不是「hub 写入时刻」，而是「人/agent 多久以前写的 INBOX」：过周末再开机 = 60h ⇒ 超龄。
- **误判超龄的后果（本批真正的回归）**：`inbox-stale` 分支在拼简报**之前** `return`（`boot/index.ts:124-132`），
  于是 `pointers`（项目唯一常驻的工作面入口）也一起不投 —— 实测输出见 §F1。
- **`boot-consumed` 改名保留原文件**：`fs.renameSync(inboxPath, target)`（`boot/index.ts:107`）是移动语义，
  内容与 inode 不变，落在 `<agentDir>/state/auto/boot-consumed/<cwd-slug>-<8hash>/<ISO>-INBOX.md`（`kit/paths.ts:bootConsumedRoot`）。
  测试 G5 断言 `readdirSync(bootConsumedRoot(cwd)).length === 1` 且原路径已不存在 —— **保留成立**。

## §Q5 `.bad` 与 pruneDeadTimerFiles 的交互（实测）

复跑：`node .pi/plans/plugin-audit-round7-20261209/lanes/A1/repro/q5-timers-bad.mjs`
- **不会被当活计时器**：`pruneDeadTimerFiles` 只认 `^(\d+)\.json$`（`store.ts:110`）；`readTimers` 只读 `<pid>.json`
  （`store.ts:65`）。实测 `timers/` 里只剩 `*.json.bad` 时读侧一律 `[]`，prune 不动它 ⇒ **不会参与唤醒**。
- **不会「无限」增长，但永不回收**：`renameSync` 同名覆盖 ⇒ 每 pid 至多 1 份 `.bad`；但**死 pid 的 `.bad` 谁都不删**
  （实测 prune 删了 `999999.json`、留下 `999999.json.bad`）⇒ 随会话/崩溃次数单调累积（§F6）。
- 另一条副作用：salvage 发生在**读路径**上（`statusSegments`/`count`/`nextDue`/`auto_timer list` 都调 `readTimers`），
  只读/权限异常时 rename 失败会**每次绘制底栏都重记一条 `timers-corrupt`**（§F11）。

---

## Findings（按性价比排序）

### F1
- **P1** | boot 年龄闸把「陈旧 INBOX」和「工作面指针」一起扔掉：`inbox-stale` 在拼简报前 return ⇒ 整条开机简报到不了会话
- **锚点**：`pi-auto/src/units/boot/index.ts:124-132`（return）vs `:146-147`（`assembleBootBrief`）、`:133`（正常认领）
- **复跑**：`node .pi/plans/plugin-audit-round7-20261209/lanes/A1/repro/boot-stale.mjs` ⇒ `stale INBOX + valid pointers ⇒ injected: 0`（且 `pointers` 仍在盘上）
- **修法**（≤15 行）：`if (ageMs !== null && ageMs > BOOT_INBOX_STALE_MS) { const stale = claim(); skip("inbox-stale", {...}); }` 里把
  `return` 去掉，改成 `else { const got = claim(); ... }` 或置 `claimed = null` 后**继续往下**走 `assembleBootBrief`
  （指针照投、`audit boot-brief` 里 `inbox: "stale-archived"`）；`test/boot-brief.test.mjs:248-268`（G5）加一条
  「stale INBOX + 有效 pointers ⇒ `sent.length===1` 且正文含指针、不含陈旧指令」。
- **值得做/风险**：值得做（1 行改动，语义正确）。风险：需要同步改 G5 断言；若项目侧希望「陈旧即整体静默」，得显式写进 README/CHANGELOG（现在两处都写的是「超龄跳过」，没说连指针一起丢）。附：本支对下一轮开机是自愈的（INBOX 已归档，下次 `hadInbox=false` 只投指针），故设 P1 而非 P0。

### F2
- **P2** | 兜底句柄不保存、无代际号 ⇒ 早先挂的 60s `once()` 会清掉**之后才置位**的 pendingHandoff，交棒被静默吞掉
- **锚点**：`pi-auto/src/units/session/settle.ts:69-82`（`armPendingTimeout`，`once()` 返回值丢弃）、`:212-217` 与 `:251` 两处调用点、`:295` 清 pending 时不撤句柄
- **复跑**：`cd pi-auto && node ../.pi/plans/plugin-audit-round7-20261209/lanes/A1/repro/q1-stale-pending-timer.mjs`
  ⇒ `handoff-pending-lost 条数 = 1`、`/handoff-new 总次数 = 1`（期望 2：第二次显式 `auto_switch({action:"handoff"})` 一次都没派）
- **修法**（≤15 行）：`SessionRuntime` 加 `pendingTimer?: ReturnType<typeof setTimeout>`；`armPendingTimeout` 里
  `cancel(rt.pendingTimer); rt.pendingTimer = once(...)`，回调开头 / `afterSettled:295` 派发前 / `switch.ts:111` 置位前
  都 `cancel(rt.pendingTimer)` 并清空；再加一个 `pendingSeq` 代际号，回调校验 `pending.seq === seq` 才动手（双保险）。
- **值得做/风险**：值得做。风险：低（只影响兜底路径；`PI_AUTO_HANDOFF_PENDING_MS` 用例 3 条已存在，改完跑 `node --test`）。

### F3
- **P2** | `beforeSettle(outcome!=completed)` 支 clearIdle 之后既无排程**也无任何审计**：宿主只走 beforeSettle 时零事件死状态
- **锚点**：`pi-auto/src/units/session/settle.ts:220-224`
- **复跑**：`cd pi-auto && node ../.pi/plans/plugin-audit-round7-20261209/lanes/A1/repro/q1-abort-no-arm.mjs`
  ⇒ `settle(aborted) 之后新增的 audit 行："(无)"`，`idleDueAt=null`、`keepAlive=true`、`phase=settle`
- **修法**（≤15 行）：该支补 `audit({kind:"idle-cleared", reason:"outcome", outcome:event.outcome, cwd:now.cwd})`；
  并按 F2 同一套句柄加一次「settle 兜底超时」（复用 `armPendingTimeout` 的形状，`PI_AUTO_SETTLE_FALLBACK_MS` 默认 30s）：
  到点若 `phase` 仍是 `settle` 且 keepAlive ⇒ `touch(idle-wait)+armIdle`。
- **值得做/风险**：值得做（与 P2-4 同一类洞，本项目自己的注释就是判据，`settle.ts:54-58`）。风险：新增 env 与一条定时器，注意 unref（`kit/schedule.once` 已 unref）。

### F4
- **P2** | `kind==="auto"` 的派发同步抛错后：pending 已清、keepAlive 仍 true、零排程（兜底句柄到点也看不见它）
- **锚点**：`pi-auto/src/units/session/settle.ts:310-315`（catch 里只对 `renew` 收工）
- **复跑**：静态可判（`sed -n 293,316p pi-auto/src/units/session/settle.ts`）；运行时需真宿主抛错，夹具的 `sendUserMessage` 不抛 ⇒ **未实测**
- **修法**（≤15 行）：catch 里 `if (kind === "renew") rt.setKeepAlive(...,false,...); else rt.armIdle(rt.touch(ctx,{phase:"idle-wait"}));`
  —— 即「auto 交棒发不出去」退化成 idle 轻推，而不是死状态。
- **值得做/风险**：值得做（3 行）。风险：`armIdle` 幂等，不会双计时器。

### F5
- **P2** | `watchHandoff` 重试支取消轮询后只靠 waker 投递；waker flush 抛错会**丢整批**（`queue.clear()` 在 `send` 之前）⇒ 零排程死状态
- **锚点**：`pi-auto/src/units/session/settle.ts:126-134`（cancel 后仅 `rt.wake`）+ `pi-auto/src/kit/wake.ts:90-99`（先 clear 再 send，catch 只审计并 `return 0`）
- **复跑**：`sed -n 84,108p pi-auto/src/kit/wake.ts`（`queue.clear()` 在 `try{send}` 之前，失败不回队列）；失败注入可用既有用例形状：
  `pi-auto/test/pi-auto.test.mjs:150-160`「waker：发送端抛错不炸定时器（记审计）」已证明消息不会被重试
- **修法**（≤15 行）：`settle.ts:126-134` 的 `rt.wake(...)` 之后**照样** `armIdle(rt.touch(live,{phase:"idle-wait"}))`
  （幂等；waker 真投递后这一轮会 settle 重排，不冲突）；或让 `waker.flush` 失败时把 `list` 放回队列并 `schedule()` 重试一次。
- **值得做/风险**：值得做（首选前者，1 行）。风险：wake 成功时多排一个 idle 句柄 → 下一轮 settle `armIdle` 覆盖，无双计时器。

### F6
- **P3** | `timers/<pid>.json.bad` 永不回收：prune 只认 `^(\d+)\.json$` ⇒ 随死会话单调累积
- **锚点**：`pi-auto/src/units/timer/store.ts:101-122`（正则 `:110`）、salvage 落点 `:52-62`
- **复跑**：`node .pi/plans/plugin-audit-round7-20261209/lanes/A1/repro/q5-timers-bad.mjs` ⇒ ④/⑤ 两行（删了 `.json`、留下 `.bad`）
- **修法**（≤15 行）：正则改 `/^(\d+)\.json(\.bad)?$/`，`pid===process.pid` 仍跳过；`.bad` 仅在 pid 已死时删（活会话的坏件留着供人工找回）。
- **值得做/风险**：值得做（2 行）。风险：会删掉死会话的坏件证据 → 先 `audit({kind:"timers-bad-pruned", pid, file})` 再去重（并可设 7 天保留期）。

### F7
- **P3** | `watchHandoff` 重试耗尽时 `armIdle` 不查 `keepAlive` ⇒ 用户刚 `off` 仍写出 `idleDueAt` 与 `idle-armed` 审计（`fireIdle` 会自救但状态与日志已污染）
- **锚点**：`pi-auto/src/units/session/settle.ts:137-140` vs `:286-289`（C1 分支有 `if (rt.state?.keepAlive)` 判据）、`pi-auto/src/units/session/idle.ts:127`（`fireIdle` 才查 keepAlive）
- **复跑**：`grep -n "armIdle" pi-auto/src/units/session/settle.ts` + `sed -n 125,135p pi-auto/src/units/session/idle.ts`（读侧判据在 fireIdle，不在 armIdle）
- **修法**（≤15 行）：`:139` 外包一层 `if (rt.state?.keepAlive) { ... } else audit({kind:"idle-skip",reason:"off-at-handoff-fallback"})`。
- **值得做/风险**：值得做（3 行，纯一致性）。风险：无。

### F8
- **P3** | contract 收窄（published `./contract` 删 65 个名字）未进 CHANGELOG 2.1.0 —— 对外是 breaking，发布面却无记录
- **锚点**：`pi-auto/src/contract.ts:10-28`；`pi-auto/CHANGELOG.md` 2.1.0 段（`awk '/^## 2.1.0/,/^## 2.0.0/' pi-auto/CHANGELOG.md | grep -c "contract\|导出"` ⇒ 0 命中）
- **复跑**：`cd pi-auto && node --input-type=module -e 'const m=await import("./src/contract.ts");console.log(Object.keys(m).length)'` ⇒ 48（改前 113）；消费方扫描命令见 §Q3
- **修法**（≤15 行）：CHANGELOG 2.1.0 加一条「`pi-auto-unattended/contract` 收窄：13 条 `export *` → 12 条显式名单，删 65 个内部名
  （实导 113 → 48）；仓内外消费方已核（0 处 import 删名）」；`contract.ts:6-8` 的「跨仓未 import」补上取证命令。
- **值得做/风险**：值得做（纯文档，1 分钟）。风险：无。

### F9
- **P3** | mergeBatch 去重落选件的 `attachments`/`expiresAt` 不进任何结果（只有 file+reason），将来 pi-auto 源带附件时会静默丢
- **锚点**：`pi-plugin-kit/index.mjs:279-296`（落选只记 `{item, reason}`）、`pi-mailbox/src/delivery.ts:123-125`（`merged.attachments` 只取幸存件）
- **复跑**：`node .pi/plans/plugin-audit-round7-20261209/lanes/A1/repro/q2-mergebatch.mjs`（B1 行：`dropped:[["100.json","dedupe:timer:/w"]]`，附件不出现）
- **修法**（≤15 行）：`planDelivery` 把落选件的附件并进 `merged.attachments`（`plan.dropped` 已带 `item`，`delivery.ts:132` 只丢了它）；
  或 `mergeBatch` 的 `dropped` 里补 `extra` 字段。**并且**在 `delivery.ts:132` 保留 `d.item.message.attachments?.length` 进日志。
- **值得做/风险**：值得做（4 行）。风险：低（当前没有 pi-auto 源带附件的写方；`.dropped` 留盘可人工找回）。

### F10
- **P3** | `orderOf` 兜底用**字符串**比较（mailbox 传文件名）：只在「定长毫秒前缀」下等价时间序，非 ms 前缀写方会挑错"最新"
- **锚点**：`pi-plugin-kit/index.mjs:272-277`（`orderOf(x) > orderOf(y)`）、`pi-mailbox/src/contract.mjs:108`（`${now}-${rand}.json`，`now=Date.now()` 13 位定长）
- **复跑**：`node .pi/plans/plugin-audit-round7-20261209/lanes/A1/repro/q2-mergebatch.mjs`（B2 行：`2.json` 胜过 `10.json`）
- **修法**（≤15 行）：`planDelivery` 显式传 `orderOf: (it) => Number(it.file.split("-")[0]) || it.file`，把「解析成毫秒」这件事写进调用方；
  或在 `mergeBatch` 文档里把「orderOf 必须同量纲」写成契约（现在是隐含假设）。
- **值得做/风险**：值得做（2 行，属"把隐含假设写明"）。风险：非 ms 前缀若不改会真的挑错件，但目前唯一写方是 ms 前缀。

### F11
- **P3** | salvage 是「读路径上的写副作用」：`readTimers()` 被底栏绘制/`nextDue()` 高频调用，rename 失败（只读/权限）会每次重记 `timers-corrupt`
- **锚点**：`pi-auto/src/units/timer/store.ts:52-62,64-84`；调用方 `units/timer/index.ts:112-121`（`statusSegments`/`nextDue`）、`runtime.ts:103-115`（每次 `paintStatus`）
- **复跑**：`grep -n "readTimers()" pi-auto/src/units/timer/index.ts`（5 处读点，其中 2 处在底栏路径）
- **修法**（≤15 行）：`salvageCorruptTimers` 加进程内 `Set<string>` 去重（同一 file 只告警一次）；rename 失败时改用
  模块级 `salvaged = true` 标志，直到下次 `writeTimers` 成功再复位。
- **值得做/风险**：值得做（5 行）。风险：去重会压掉「重复坏件」信号 → 保留 `moved/failed` 两个 kind 区分。

### F12
- **P3** | `mergeBatch` 用对象**身份**做 survivors 判定：同一引用出现两次 ⇒ 既投 2 次又进 dropped，计数虚高
- **锚点**：`pi-plugin-kit/index.mjs:267-270`（`indexOf` 只记首次）、`:298-299`（`survivors.has(item)`）
- **复跑**：`node .pi/plans/plugin-audit-round7-20261209/lanes/A1/repro/q2-mergebatch.mjs`（B5 行：`batch:["5.json","5.json","6.json"]` + `dropped:[["5.json","dedupe:y"]]`）
- **修法**（≤15 行）：改用 `Set` 记录「已见索引」（`list.forEach` 里记 index，survivors 存 index 而非对象）；或开头 `list = [...new Set(items)]`。
- **值得做/风险**：可从缓（当前调用方不可能触发：`readdirSync` 唯一名、auto 的 `Map` 唯一键）。风险：修复会改变 `dropped` 顺序断言（kit 单测 23 条要一起看）。

### F13
- **P3** | aborted 非 nudge 支：`clearIdle + cancelNudge` 后 `keepAlive` 仍 true 且零排程 —— 宿主/上游 abort 与「人按 Esc」不可区分
- **锚点**：`pi-auto/src/units/session/settle.ts:326-336`（`mode!=="off"`、`event.aborted && !nudgeOnAbort()` 支）
- **复跑**：`grep -n "nudgeOnAbort" pi-auto/src/units/session/{idle.ts,settle.ts}`；口径出处 `idle.ts:57-61`（默认不推）
- **修法**（≤15 行）：不改行为也能补观测：该支已有 `nudge-skip reason=aborted` 审计，建议**再**写 `state.abortStalls`（或一条
  `idle-cleared`），让「keepAlive=true 却零排程」在状态文件里可查；若要改行为，需产品裁定（见"待裁定"）。
- **值得做/风险**：**需父会话裁定**（是「人按 Esc 就该停」还是「无人值守会话被上游 abort 应继续」）。风险：改默认会引入「越按越推」老毛病（`settle.ts:328-331` 记录了该历史）。

### F14
- **P3** | 本批新增的 7 个审计事件在生产 audit.log 里 **0 条**：新分支尚无现场证据（不代表坏，代表「未验证」）
- **锚点**：`~/.pi/agent/state/auto/audit.log`（末次写入 2026-12-09T04:14Z）；事件名见 `settle.ts:75,111,114`、`timer/store.ts:61`、`boot/index.ts:126`
- **复跑**：`grep -c "handoff-pending-lost\|renew-handoff-unconfirmed\|renew-cancelled\|timers-corrupt\|inbox-stale" ~/.pi/agent/state/auto/audit.log` ⇒ 0；
  `grep -o '"kind":"[a-z-]*"' ~/.pi/agent/state/auto/audit.log | sort -u`（无上述 kind）
- **修法**（≤15 行）：无需改代码。建议在下一轮真交棒后回读一次：`grep -n "renew-handoff\|handoff-pending-lost" ~/.pi/agent/state/auto/audit.log | tail`，
  把「首次真实换手」当作 F2/F4/F5 三条的现场验收点。
- **值得做/风险**：值得做（零成本，防止「绿在单测、红在现场」）。风险：无。

---

## 待父会话裁定

1. **F1 的口径**：陈旧 INBOX 是「只丢指令、指针照投」（我看是对的），还是「整条简报静默」（那要在 README/CHANGELOG 写明）？
2. **F13 的口径**：无人值守会话被宿主/上游 abort（不是人按 Esc）时，`keepAlive=true` 是否该继续排 idle 轻推？
   这是产品决策，我不建议 reviewer 单方面定。
3. **F4/F5 的修法取向**：都倾向「退化到 armIdle（宁可 5 分钟后被轻推）」，与 `settle.ts:93-96` 已写下的口径一致——
   若父会话同意，wave B 可一次性把 F2/F3/F4/F5 四条按「句柄集中到 runtime + 代际号」一并收口（改动集中在 settle.ts ~40 行）。
