# L2 handoff-single-owner 草案（只读调查，不改代码）

状态：草案 · 2026-12-11 · 依据 `pi-auto` 3.1.3 / `pi-agent-handoff` 0.9.2 的当前源码（实测基线：
`npm test -w pi-auto-unattended` 109 pass / `npm test -w pi-agent-handoff` 117（1 SKIP，`PI_HUB_LIVE` 门）。
前置：`.pi/plans/pi-auto-handoff-decoupling/AUDIT.md`（P1/P2/P3 已落：能力/提交/brief/pending/确认已在 handoff；
pi-auto 只剩 `handoff-bridge` 调用面 + 到线判据 + 提醒文案 + `auto_switch handoff` 工具壳）。

---

## 0. 结论速览

1. **裁定：方案 a。** 「到交接线」是**时机**信号，归 pi-auto；pi-agent-handoff **不许**自己挂 `agent_settled`
   判阈值。理由不是"洁癖"：到线在本包里有两个排程后果（停 idle 轻推、stage 升级），b 方案要让"停 idle"
   成立就必须从 handoff 回调 pi-auto —— 那是把今天的单向依赖变成双向，比现状更差。
2. **`auto_switch({action:"handoff"})` 删掉**（迁到 `session_handoff`，P1 先给它补 `done/todo/human` 三个可选参数，
   机械 renew brief 不丢），但要**先**去掉 prompt 面、保留一个发布周期的 deprecated alias。
3. **实现面收敛**：交接的"能不能 / 怎么做 / 结果 / brief / pending / 确认"今天已经 100% 在 handoff（AUDIT §7）。
   本轮真正要删的是 pi-auto 里**第二个入口**（`auto_switch handoff` ≈62 行）与它的双份审计/双份文案；
   `handoff-policy.ts`(87) + `reminder.ts` 的 handoff 半段（≈88）+ `state.ts` 的 4 个字段**保留**，
   它们是"何时 + 说什么"，而且状态字段被跨仓 gate 钉死（见 §1.3）。
4. 净删除 **≈98 行 / 2 个产品文件**（+ 文档 ≈14 行），而不是"删掉 350 行"——别把"时机"当"实现"删掉。

---

## 1. 现状清单（file:line 与逐个计数）

### 1.1 pi-auto 里的交接面（合计 ≈454 行代码 / 7 个代码文件 + 3 处文档面）

| # | 内容 | 位置（file:line） | 行数 | 归属判定 |
|---|---|---|---|---|
| 1 | provider 查找 + 能力查询 + 提交包装 + 触发面审计 | `pi-auto/src/units/session/handoff-bridge.ts:1-104`（`HANDOFF_PROVIDER_KEY:21`、`HandoffCapabilityLike:24-34`、`HandoffSubmitLike:36-44`、`HandoffProviderLike:47-55`、`handoffProvider:57-60`、`handoffCapability:63-79`、`handoffSubmit:85-104`） | **104** | 正确的调用面（**保留**，只瘦身） |
| 2 | 阈值/模式/冷却/重武装/两个提醒文案/不可用文案 | `src/policy/handoff-policy.ts:1-87`（`HANDOFF_DEFAULT_AT:9`、`handoffThreshold:12-15`、`handoffMode:21-24`、`HANDOFF_REARM_DROP:27`、`HANDOFF_COOLDOWN_MS:33`、`handoffCoolingDown:35-44`、`handoffStage:47-51`、`handoffNudgeText:54-63`、`handoffUnavailableText:71-82`、`handoffNotifyText:85-87`） | **87** | **时机 + 文案 = pi-auto**（保留；`handoffUnavailableText` 19 行可缩） |
| 3 | settle 交接段：冷却环境变量、求值入参、落盘、off 分支提醒、到线分支（skip/auto submit/提醒）、`handoffPercent`/`contextPercentMax` 记账 | `src/units/session/settle.ts:13-14,18`（imports）、`67-73`（`handoffCooldownMs`）、`75-89`（`handoffInput`）、`91-102`（`applyHandoffOutcome`）、`116-121`（读数+记账）、`122-141`（off 会话只提醒）、`153-202`（到线：`capability`→`handoff-skip`/`handoffSubmit(kind:"auto")`/提醒） | **113 / 259** | **时机 = pi-auto**（保留） |
| 4 | 交接判据层（与夜间提醒共用形状）里的 handoff 半段 | `src/policy/reminder.ts:23-33`（imports）、`35`（`ReminderId`）、`45-52`（入参）、`57-62`（patch）、`157-216`（`evaluateHandoff`） | **≈88 / 216** | **时机 = pi-auto**（保留） |
| 5 | `auto_switch({action:"handoff"})`：能力门 → `submit(kind:"renew")` → 清 marker/清等待件 → 双审计 → 工具文案 | `src/units/session/switch.ts:12,14`（imports）、`68`（description）、`75`（promptGuideline）、`81`（enum）、`83,89,90`（done/todo/human 参数）、`109-166`（execute 分支；`handoffCapability:117`、`renew-refused:119,128`、`handoffSubmit:126`、`clearNextMarker:138`、`clearPendingForOff:140`、`lastHandoffAt:141`、`renew-requested:143`） | **≈62 / 244** | **第二个入口 = 该删**（迁 `session_handoff`） |
| 6 | `WakeKind` 的 `handoff` 成员 | `src/kit/wake.ts:18`（`"handoff"`）、`28`（注释：只有它写 `followUp`） | **1（+1 注释）** | 投递分类 = pi-auto（保留；名字同时被 pi-mailbox 契约文档引用，见 §1.3） |
| 7 | 状态字段 `handoffStage`/`handoffPercent`/`handoffReminders`/`lastHandoffAt`/`contextPercentMax` | `src/kit/state.ts:29-36`（字段）、`130`（`rehydrateState` 重置 `contextPercentMax`）；`runtime.ts:68-69,207`（`channelWarned`，交接不可用只提醒一次） | **8 + 1** | 时机状态 = pi-auto（保留，**字段名不许改**，见 §1.3） |
| 8 | 契约再导出 | `src/contract.ts:14`（`HANDOFF_DEFAULT_AT`/`handoffCoolingDown`/`handoffMode`/`handoffStage`/`handoffThreshold`）、`15`（`evaluateHandoff`） | **2** | 随 2/4 走（保留） |
| 9 | 文档/注释提及 | `README.md`（26 行命中，关键：`21,30-42,48,52,89-130,153`）、`CHANGELOG.md`（76 行命中，历史，不改）、`extensions/pi-auto.ts:12,59-60`（注释）、`src/kit/paths.ts:66`（next marker 消费方是外部 `handoff-watch`） | **≈104 行文档 / 3 文件** | README 随 5 改；CHANGELOG 只追加 |

合计代码：104 + 87 + 113 + 62 + 88 = **454 行**，跨 7 个代码文件（AUDIT §1 的 ~350 未把 `reminder.ts` 的 88 行算进来）。
环境变量面：`PI_AUTO_HANDOFF`（14 处命中）、`PI_AUTO_HANDOFF_AT`（4）、`PI_AUTO_HANDOFF_COOLDOWN_MS`（4）
仍活；`PI_AUTO_HANDOFF_CONFIRM_MS`/`PI_AUTO_HANDOFF_PENDING_MS` 只剩 CHANGELOG 历史（AUDIT §7 已删）。

### 1.2 pi-agent-handoff 现有能力面（今天已经做完的部分）

| 能力 | 位置 | 说明 |
|---|---|---|
| 工具 `session_handoff({brief, goal?})` | `extensions/pi-agent-handoff.ts:168-218` | `provider.submit(kind:"tool")`，返回 `terminate:true`；失败带 not-tui/child 的收口路径（`:150-155`） |
| 命令 `/handoff-new [brief]` | `:221-...`（`registerCommand` 起，至 `:393`） | 真正换会话：`ctx.newSession({withSession})` + kickoff；`via: tool/auto/command`，每条出口都落审计 |
| 自动派发 | `:396-401`（`agent_settled`） | 有 pending ⇒ `sendUserMessage("/handoff-new", {expandPromptTemplates:true})` |
| 每轮预算 | `:405-408`（`before_agent_start`） | `usedThisRun=false` + `provider.clear` |
| 进程内 provider | `src/provider.ts:374`（`registerHandoffProvider`）、`380`（`lookup`）、`141`（`createHandoffProvider`） | 挂在 `globalThis[Symbol.for("pi.handoff.provider")]`（`:31`） |
| `capability(ctx)` | `src/provider.ts:227-242`（真值来自纯函数 `src/handoff-api.ts:137-150`）；hub 翻转 `:233-241` | 结构门 `child-process`/`not-tui`，时间窗 `debounce`/`same-session` |
| `submit(ctx,input)` | `src/provider.ts:244-...`（判据 `src/handoff-api.ts:164-195`） | brief 合成（`brief-compose.ts:100-122`）/ 归档（`brief.ts`）/ 去掉抖时钟 / 置 pending / hub POST |
| 跨进程确认 | `src/last-handoff.ts`、`src/confirm.ts`（`recordSwapOnStart`）、`session_start` `:417-422` | 换手成功留在新会话头里 |
| **阈值提醒** | **不存在** | 全包 `grep -n getContextUsage` = **0 命中**；`percent/threshold` 只作为 brief 标题入参（`provider.ts:58-59,221`） |
| **`keepAlive`/`off` 语义** | **不存在** | 只读 `PI_AUTO_HANDOFF=auto` 判"没人看着"（`src/config.ts:82-85,106-108`）与 boot 标记（`:93-103`）；不认识 pi-auto 的开关 |

**结论（事实）**：handoff 今天没有任何"到线自动提醒"能力；方案 b 不是"搬家"，是**在 handoff 里新增一套判据 + 一套状态**。

### 1.3 外部契约面（改之前必须知道，否则 L2 会在别仓变红）

| 钉子 | 位置 | 约束 |
|---|---|---|
| AutoState schema 快照 | `pi-mailbox/bin/contract-check.mjs:1030-1050`（C23 白名单含 `handoffStage/handoffPercent/handoffReminders/contextPercentMax/lastHandoffAt`） | **删/改这几个字段名会直接打红 C23**；`:739,767-774,796` 还按字段做回灌断言 ⇒ 字段名冻结 |
| 回灌不变量 | 同文件 `:739-796`（C16） | `/new` 后仍保留 `handoffStage=1` 是**当前被钉住的行为**（r12 P6 认为这是 bug ⇒ 交给 L3，L2 不碰） |
| `contract.ts` 导出面 | 同文件 `:332-374`（C6 只要求 `statePath/timersPath/bgIndexPath/autoRoot`） | §1.1#8 的交接导出**没有**外部钉子 ⇒ 可动可不动（建议不动） |
| mailbox 契约 `kind` 枚举 | `pi-mailbox/contract.md:97`、`README.md:72-95`、`index.ts:88`、`CHANGELOG.md:235-251` | 旧 `from:"pi-auto"` + `kind:"handoff"` 的**读侧**守卫仍在（pi-auto 2.0 起不是写方）⇒ `WakeKind` 里的 `handoff` **不要改名**，否则文档对不上 |
| 规则文件（仓外） | `~/.pi/agent/rules/session-loop.md:36`（`auto_switch({action:"handoff", done, todo, human})` 的 brief 口径）、`:84`（三选一表"上下文到线 ⇒ auto_switch handoff 或 session_handoff"）、`:44-47`（交接线判据在 `agent_before_settle`、读数 `ctx.getContextUsage()`） | 删 action 前必须由 L4 改这份规则；它同时**背书**了 §2 的裁定（判据在 `agent_before_settle`） |
| 外部 watcher | `~/.pi/agent/bin/handoff-watch`（session-loop.md:88-90）glob `<state>/auto/next/*.json` | `off+next` 的 marker 语义是"进程已死、外部接手"⇒ 不能被交接路径误清/误留 |

---

## 2. 裁定：「到交接线」这个时机归谁

| 维度 | a) pi-auto 判阈值 + 递一句话 / 调 `submit` | b) handoff 自己挂 `agent_settled` 判阈值并提醒 |
|---|---|---|
| 谁能拿到 `getContextUsage()` | **两边都能，且是同一个数**：`ExtensionContextActions.getContextUsage()`（`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:1725-1737`，注释"Required by all modes"），`agent_before_settle`/`agent_settled` 的 handler 都拿 `ctx`（`:1239-1261`）。pi-auto 的读法 `runtime.ts:93-100`（optional-call + try/catch，读不到 ⇒ `null` 不猜） | 同左 ⇒ **不是区分点** |
| rpc / TUI 差异 | 读数与模式无关；差异只在**补救文案**（rpc 换不了手 ⇒ "写 brief 进项目 + `auto_switch off`"，这句话点的是 pi-auto 的工具） | b 会把 pi-auto 的工具名写进 handoff 的文案 ⇒ 反向耦合 |
| 重复提醒风险 | 单一判据，0 风险（今天就是） | 单判据也只有 0 风险，**前提是 pi-auto 的 handoff 半段整段删掉**；留一处就是双提醒（同一次 settle 两条 `followUp`） |
| 无 provider 时 | 照旧提醒（"写 brief + off"），审计 `handoff-skip reason=no-provider`（用例 `test/pi-auto.test.mjs:678`） | **一条提醒都没有**（handoff 没装 = 判据不存在）⇒ 手开/off 会话"到 35% 该收口"的产品面消失 |
| 与 idle 排程的关系（**决定性**） | 到线即 `clearIdle()` 且**不再 armIdle**（`settle.ts:164,194,201`）＝"过了线别再催我开新活" | pi-auto 不知道 ⇒ 走 `settle.ts:218` 照常 armIdle ⇒ 5 min 后注入"继续推进"，与"别再开新活"直接冲突。要压住只能由 handoff 回调 pi-auto（读 pi-auto 状态文件/新 port）⇒ **双向依赖**，比现状更糟 |
| 状态盘 | 复用 `session-<pid>.json` 的 4 个字段（已被 C23 钉住） | 新增第二份状态（stage/reminders/cooldown）+ 第二套 env 命名空间 ⇒ 与自身 `last-handoff.json` 的去抖/同会话窗语义重叠，两套时钟描述同一个操作（正是 AUDIT §2.2 的病） |
| 代码量 | 保留 ≈175 行"何时 + 说什么"，删 ≈98 行入口重复 | 迁 ≈175 行进 handoff（新能力），pi-auto 删 ≈175 行；总量不减，且新增反向耦合 |

**裁定：a。** 并把边界写死：

> pi-auto 拥有「到线的判据 + 提醒 + 过了线就停止排程」（**when / 说什么**）；
> pi-agent-handoff 拥有「能不能 + 怎么做 + brief + pending + 换手 + 结果 + 审计」（**how**）。
> **handoff 侧禁止新增任何 `getContextUsage()` 阈值判据**——需要提醒时只能由 pi-auto 触发（等价于今天的 `submit`/唤醒）。

**会翻案的条件（写清楚，别让后面的人重开这个讨论）**：如果产品上认定"没装交接实现的会话**不该**收到
35% 提醒"，也就是愿意放弃 off/手开会话的"该收口了"提示、并接受"过线后 pi-auto 继续 idle 轻推"（或另开
双向回调），b 才有意义。否则 b 是用一个新 bug 换一段代码位置。

---

## 3. 推荐终态

### 3.1 pi-auto 保留 / 删除

**保留（职责：什么时候叫醒 / 排程）**
- 全部 idle 轻推、错误轻推、`auto_timer`、`auto_bg`、夜间提醒、开机简报、`off`（含 `off+next` marker）、
  `on`、`status`、`/auto`、状态文件、`waker`/`WakeKind`、审计、`settle` 兜底。
- `src/policy/handoff-policy.ts`（阈值 35%、4 种模式、−5 重武装、10 min 冷却、三段文案）— 只把
  `handoffUnavailableText`（`:71-82`）从 19 行缩到 ~3 行（把"brief 写进项目 + off"换成一句
  `reason` 直述，收口路径由 handoff 自己的 tool 失败文案负责，见 `extensions/pi-agent-handoff.ts:150-155`）。
- `src/policy/reminder.ts` 的 `evaluateHandoff`（`:157-216`）。
- `src/units/session/settle.ts` 的 `122-141`（off 会话只提醒）与 `153-202`（到线：capability 分流 /
  auto submit / 提醒）。
- `src/kit/state.ts:29-36` 的 5 个字段与 `WakeKind "handoff"`（名字冻结理由见 §1.3）。
- `src/contract.ts:14-15`（**不动**：跨仓/测试稳定面，动了只换来 doc churn）。

**删除**
| 删什么 | 位置 | 行数 | 处理 |
|---|---|---|---|
| `auto_switch({action:"handoff"})` 的 execute 分支 | `switch.ts:109-166` | 58 | 迁 `session_handoff`（§3.2） |
| 它的 prompt 面（description 一句、guideline、enum 里的 `handoff`、参数 `done`） | `switch.ts:68,75,81,83` | ≈4 | 同上；`todo/human` **留**（`off+next` 用） |
| 双份审计 `renew-requested`/`renew-refused` | `switch.ts:119,128,143` | 0（分散 3 处） | 审计**单点**：提交面只留 `handoff-bridge.ts:97-101` 的 `handoff-submitted/refused`（带 `kindWanted`） |
| `handoff-bridge.ts` 里与 `provider.ts` 重复的说明块 + `handoffCapability` 里的 `no-provider` 文案复制 | `handoff-bridge.ts:1-15`、`65-72` | ≈20 | 104 → ~85 |
| `handoffUnavailableText` 的 19 行长文案 | `handoff-policy.ts:71-82` | 16 净 | 见上 |
| README 的 handoff 工具段/表格行/`renew-refused` 描述 | `README.md:48,99,106-130` | ≈10 | 重写为"入口唯一 = `session_handoff`" |

合计：**≈98 行代码 / 2 个产品文件**（`switch.ts`、`handoff-bridge.ts`）+ `handoff-policy.ts` 缩 16 行 + 文档 ≈10 行。
`handoff-policy.ts`、`reminder.ts`、`settle.ts`、`state.ts` **不删**——它们是"何时"，删了就变成 b 方案。

### 3.2 `auto_switch handoff` 是否整体搬 `session_handoff`：**是**（分两拍）

理由（都是现场证据，不是偏好）：
1. 今天**两个入口做同一件事、brief 生成器不同**：`auto_switch` 走 `done/todo/human` → `renewBrief()`
   （`provider.ts:212-220`），`session_handoff` 走自包含 `brief`（`provider.ts:207`）。模型按
   `promptGuidelines`（`switch.ts:75` vs `extensions/pi-agent-handoff.ts:186-188`）会挑一个，而两份文案
   对"该写什么"的口径不同 —— 这就是 `session-loop.md:36` 与 `:84` 两张表都能"正确"解释、实际互相打断的根。
2. `session_handoff` 的返回带 `terminate:true`，语义就是"这一轮到此为止，换手"；`auto_switch handoff`
   返回普通结果并依赖 provider 的 `agent_settled` 派发 —— 同一件事两个收尾语义。
3. 删除不丢能力：`provider.submit` 已支持 `kind:"renew"` + `done/todo/human`（`provider.ts:212-220`）⇒
   **给 `session_handoff` 加三个可选参数**（≈10 行，零新逻辑），机械 brief 完整保住。

两拍（避免"规则文件还没改、模型已经把 action 当不存在"的窗口）：
- **拍 1（可回滚）**：`switch.ts` 从 enum/description/guidelines 里去掉 `handoff`；execute 分支保留为
  **deprecated alias**（原逻辑不变，多落一条 `handoff-deprecated-alias` 审计）。
- **拍 2（删分支）**：`~/.pi/agent/rules/session-loop.md` 改完（L4）+ 生产 `audit.log` 里
  `handoff-deprecated-alias` 连续 14 天为 0 ⇒ 删 `switch.ts:109-166`。

**移走的副作用去哪**（这一步不做就是双开 bug）：
| 副作用 | 今天 | 终态 |
|---|---|---|
| 销 `next` marker | `switch.ts:138`（交接成功即销） | 挂到入口 `session_start`：`reason ∈ {new,fork}` 且 `keepAlive` ⇒ `clearNextMarker(cwd)`；`on` 的清场（`runtime.ts:184`）保留。语义改成"同 cwd 换上新会话 = 这份接手意图已兑现"（人 `/new` 也是兑现，可接受）。拍 1 期间两处都清（幂等） |
| 清等待件（计时器/未投递唤醒） | `switch.ts:140`（`clearPendingForOff`） | **不用做**：换手本身就是 `session_shutdown` → 新实例 `session_start` 会重排（`start.ts:30-57`），旧句柄由 `pi.on("session_shutdown")`（`extensions/pi-auto.ts:119-128`）撤掉 |
| 记 `lastHandoffAt` | `switch.ts:141` | 删。`evaluateHandoff` 每次命中本来就写它（`reminder.ts:207`）——所以它实际是"上次**提醒/尝试**时刻"，不是"上次成功的交接"（**建议顺手改注释，字段名按 C23 冻结**） |

### 3.3 `off+next` 的手写 brief 与 provider 交接如何不重叠

两者是**互补的两条出口**，判据写进两边的 prompt 面（各一句，互相引用而不是各讲一遍）：

| | `auto_switch({action:"off", next, todo, human})` | `session_handoff({brief | done/todo/human})` |
|---|---|---|
| 前提 | 本进程**即将退出**（无人接手，只能靠外部 watcher） | 本进程**还活着**、且能力可用（TUI 换会话 / hub 服务） |
| 落盘 | `<autoRoot>/next/<sha8(cwd)>.json`（`marker.ts:52-69`，形状冻结） | `<agentDir>/state/agent-handoff/briefs/*`（`brief.ts`）+ `last-handoff.json` |
| 谁接手 | 进程外 `handoff-watch`（90 s 一跳，`session-loop.md:88-90`） | handoff 自己 `ctx.newSession()` + kickoff |
| 重叠点 | 都带 `todo/human`；都会在同 cwd 产生"新会话" | 同左 |
| 去重规则 | **交接成功不得再写 marker**；`session_start(new/fork)` 与 `on` 都会销 marker ⇒ 双开不可能 | 换手成功不产生新 marker（它不写 `next/`） |
| 文案纪律 | "真做完了才裸 `off`；有下一批且**没人会再开这个会话**才 `off+next`" | "能力可用时**只**用 `session_handoff`，别同时 `off+next`" |

一句话：**`off+next` 是"我死了，谁来接班"的信；`session_handoff` 是"我现在就交班"。** 两者不许并存于同一次收尾。

### 3.4 最终最小 API 与调用点

**pi-agent-handoff → pi-auto（provider v1，`pi-agent-handoff/src/provider.ts:76-108`，实际只需两个方法）**

```ts
// 结构性类型（pi-auto 侧 duck typing，不 import 对方）：handoff-bridge.ts:24-55 保留
capability(ctx: { mode: string; cwd: string;
                  sessionManager?: { getSessionId?(): string | undefined; getSessionFile?(): string | undefined };
                  ui?: { notify?(m: string, k?: "warning"|"info"|"error"): void } })
  : Promise<{ available: true;  mode: string; provider?: "tui"|"hub"; minBriefChars: number; maxBriefBytes: number; debounceRemainingMs: number }
          | { available: false; mode: string; reason: "no-provider"|"not-tui"|"child-process"|"debounce"|"same-session"|"error"; message: string; retryAt?: number }>;

submit(ctx, input: { kind: "auto" | "renew";
                     brief?: string; goal?: string;            // renew: done/todo/human → renewBrief()
                     done?: string; todo?: string; human?: string;
                     percent?: number; threshold?: number;     // auto: 只进 brief 标题
                     usedThisRun?: boolean })
  : Promise<{ ok: true; briefBytes: number; briefFile?: string; queued?: true; provider?: "tui"|"hub" }
          |  { ok: false; reason: string; message: string; briefFile?: string; retryable?: boolean }>;
```

- pi-auto **绝不允许**调用 provider 的 `pending()` / `take()` / `restore()` / `rollback()`（那是 handoff 的
  命令通道内部状态，`provider.ts:88-97`）。
- **`capability` 的 reason 词表由 handoff 拥有**；pi-auto 只把它写进审计/文案，不按字符串分支
  （`switch.ts` 里的 `reason === "not-tui"` 分支随拍 2 消失）。

**pi-auto 的工具/命令面（终态）**

```ts
auto_switch({ action: "on" | "off" | "status",   // 拍 2 后没有 "handoff"
              note?: string,
              next?: string, todo?: string, human?: string })   // next 非空 ⇒ 写 marker
/auto on|off|status
```

**pi-auto 调 provider 的调用点（终态只有 2 处）**
| 调用点 | 代码 |
|---|---|
| `settle.ts:157` | `const capability = await handoffCapability(ctx);`（不可用 ⇒ `handoff-skip` 一次 + 一条收口提醒） |
| `settle.ts:182` | `const submitted = await handoffSubmit(ctx, { kind: "auto", percent: hitPct, threshold: hAt });`（失败 ⇒ 退回提醒，不重试） |

**session_handoff（handoff 侧，P1 后）**
```ts
session_handoff({ brief?: string, goal?: string, done?: string, todo?: string, human?: string })
// brief 非空 ⇒ kind:"tool"；否则 done/todo/human ⇒ kind:"renew"；两者都空 ⇒ isError（no-brief）
```

---

## 4. 迁移步骤（每步独立可回滚、可验收）

| 步 | 内容 | 验收（含反例） | 回滚 |
|---|---|---|---|
| **P1** handoff | `session_handoff` 加 `done/todo/human` 三个可选参数 → `provider.submit(kind:"renew")`；两者都空 ⇒ isError | `npm test -w pi-agent-handoff` ≥117（新增 ≥4 条：renew 路径 brief 字节、只给 done 也成 brief、`brief`+`done` 同时给时 `brief` 优先、都空 isError）；`tsc` 绿；审计里 `via:"tool"` + 机械 brief 可查 | 纯加参数，`git revert` 即回旧签名 |
| **P2** pi-auto | `session_start` 在 `reason ∈ {new,fork}` 且 `keepAlive` 时 `clearNextMarker(cwd)`（`extensions/pi-auto.ts:88-117` 里加一次调用）；`switch.ts:138` 的旧清理**先保留**（幂等双写） | 新增 3 条：交接后 marker 被销；无 marker 时静默（不写审计噪声）；`startup`/`reload` 不清（阴性） | 一处调用，删掉即回 |
| **P3** pi-auto | `auto_switch` 去掉 `handoff` 的 enum/description/guideline；分支保留为 deprecated alias（原逻辑 + `handoff-deprecated-alias` 审计）。README 同步 | `npm test -w pi-auto-unattended` ≥109；新增：schema 里无 `"handoff"`（工具 enum 断言）；`action:"handoff"` 仍可用且落 alias 审计（阴性：不落 `renew-requested` 两次）；`bash tools/verify.sh --tests` | 恢复 enum 一行 + 删 alias 行 |
| **P4** pi-auto | `handoffUnavailableText` 缩到 3 行；`handoff-bridge.ts` 79-85 行；审计单点化（删 `switch.ts` 的 2 处 `renew-refused`） | 用例 `pi-auto.test.mjs:202-204`（标签断言）与 `:678`（no-provider）仍绿 | 单文件回滚 |
| **P5** L4（跨 lane） | `~/.pi/agent/rules/session-loop.md:36,84` 改指 `session_handoff`（含 `done/todo/human`）；`pi-agent-handoff/README.md:199`、`pi-auto/README.md:48,99,106-130` 对齐 | `tools/verify.sh --tests` 无新增 FAIL；docs-health 0 FAIL | 文档回滚 |
| **P6** pi-auto（下一 minor） | 删 `switch.ts:109-166`；删 alias 审计 | `grep -c '"kind":"handoff-deprecated-alias"' <audit.log>` 近 14 天 = 0；用例改为"传 action:handoff ⇒ isError + 指向 session_handoff" | tag 回退 |

### 兼容矩阵（每一条都要有用例）

| 场景 | 终态行为 |
|---|---|
| **没装 pi-agent-handoff** | `handoffProvider()` = undefined ⇒ `capability` 报 `no-provider`（`handoff-bridge.ts:65-72`）⇒ 到线**只**落 1 条 `handoff-skip` + 1 条收口提醒（`settle.ts:166-178`）；`PI_AUTO_HANDOFF=auto` 时 `handoffSubmit` 返 `no-provider`（`:90-94`）⇒ 退回提醒、**不重试、不假装成功**。`session_handoff` 工具不存在 ⇒ 模型手里没有能"交出去"的入口，只剩 `off`（文案必须这么说） |
| **老状态文件字段** | 5 个字段名与语义不变（C23 钉住）；缺字段 ⇒ `?? 0` / `?? null` 默认（`settle.ts:84-86`）。`rehydrateState`（`state.ts:109-132`）**仍**保留 `handoffStage/handoffReminders/lastHandoffAt`（P6 那条"跨 /new 继承"是 **L3** 的活，L2 不动，见 §6） |
| **老 audit kind** | 日志 append-only：历史 `renew-requested`/`renew-handoff*` 不删不改，`grep` 照旧可读。新数据只新增 `handoff-deprecated-alias`；`handoff-submitted|refused|auto-submitted|skip` 不变（AUDIT §7 已定口径） |
| **`PI_AUTO_HANDOFF*`** | `PI_AUTO_HANDOFF`（off/remind/manual/auto）、`PI_AUTO_HANDOFF_AT`（默认 35）、`PI_AUTO_HANDOFF_COOLDOWN_MS`（默认 600000）**全部保留**、语义不变；`PI_AUTO_HANDOFF_CONFIRM_MS`/`PI_AUTO_HANDOFF_PENDING_MS` 已于 3.0 删除（CHANGELOG:77-78），不复活 |
| **hub 路径** | `capability` 在 `PI_HUB=1 && mode!=="tui"` 时会去 `GET /v1/handoff`（`provider.ts:196-214`，60 s 缓存）⇒ 到线仍会 `submit`（`kind:"auto"`）并由 hub 原子换手。L2 的改动**不碰**这条分支 |

---

## 5. 判据（用例清单，含阴性控制）

**正例**
1. `pct=40, threshold=35, mode=remind, provider 可用` ⇒ 恰 1 条 `wake kind:"handoff" deliverAs:"followUp"`，审计 `handoff-nudge stage=1`，`state.handoffStage=1`。
2. 同会话第二轮仍超线 ⇒ 文案升级（`handoff-escalate`，`stage=2`）。
3. `pct=29`（< 35−5）⇒ `handoff-rearm` 且 stage/reminders 归 0。
4. 冷却窗内再超线 ⇒ 只 `handoff-cooldown`，**0 条 wake**。
5. `PI_AUTO_HANDOFF=auto` + capability ok ⇒ `submit` 恰 1 次，`handoff-auto-submitted ok:true`，`lastHandoffAt` 更新，**不 armIdle**。
6. `auto` 且 `submit` 拒收 ⇒ 退回 1 条提醒，`submit` 调用数仍 = 1（不重试）。
7. `keepAlive=false`：`remind` ⇒ `ui.notify`（1 次、无 wake）；`manual` ⇒ 1 条 wake、不改开关、不排 idle（`pi-auto.test.mjs:611-631`）。
8. `session_handoff({done,todo,human})` ⇒ brief = `renewBrief` 形状、归档在 `briefs/`、`via:"tool"` 审计。

**阴性控制（缺一条这轮就不算完成）**
- **N1 无 provider 不得假装交接成功**：到线 ⇒ 审计里**没有** `handoff-submitted`/`handoff-auto-submitted`；只有 1 条 `handoff-skip reason=no-provider` + 1 条收口提醒；`lastHandoffAt` 不因"提交成功"而变（今天用例 `pi-auto.test.mjs:678,696-697` 已有前半，补后半）。
- **N2 未到线不得提醒**：`pct=34.9` 与 `pct=null`（读数拿不到）⇒ 0 wake、0 submit、`handoffStage` 不变（`reminder.ts:161-162` 的 `null` 短路）。
- **N3 同一轮不得双提醒**：一次 `agent_before_settle` ⇒ `wake` 中 `kind:"handoff"` 计数 == 1；`auto` 提交被拒的分支也只 1 条（`settle.ts:196-198`）。
- **N4 handoff 不得自己判阈值**：`grep -rn "getContextUsage" pi-agent-handoff/src pi-agent-handoff/extensions` == 0（做成 gate 一行；今天事实是 0，改成 b 就会变红）。
- **N5 marker 不双写**：交接路径**不写** `next/*.json`；交接后 `next/<tag>.json` 不存在；裸 `off` 不写（`next-marker.test.mjs` 现有阴性）。
- **N6 入口唯一**：`auto_switch` 的 `parameters.properties.action.enum` 不含 `"handoff"`（P3 断言）；P6 后 `action:"handoff"` ⇒ `isError` 且文案指向 `session_handoff`。
- **N7 session_start 清 marker 不误伤**：`reason="startup"`/`"reload"` 时不动 marker；`keepAlive=false` 时不动。

**门（照抄跑，不靠嘴）**
```
npm test -w pi-auto-unattended            # ≥109 pass（今天 109/109）
npm test -w pi-agent-handoff              # ≥117（今天 117：116 pass + 1 SKIP）
npm run typecheck                          # 根 tsconfig
node pi-mailbox/bin/contract-check.mjs     # C6/C16/C23 必须仍绿（字段名是硬钉子）
bash tools/verify.sh --tests               # 总闸
```

---

## 6. 未解 / 需要别人拍板

1. **L3 冲突（必须让父会话知道）**：r12 P6 说 `/new`/`/fork` 后 `handoffStage/handoffReminders/lastHandoffAt`
   不该继承（`state.ts:106-132`）。L2 依赖"到线状态是会话级、跨换会话保留 10 min 冷却"来防乒乓；
   如果 L3 改成"一律重置"，那么**交接刚成功的新会话会立刻重新武装**（基线可能仍 >35%）⇒ 与新会话的
   `last-handoff.json` 同会话窗（`handoff-api.ts:118-126`）一起考虑，否则出现"提醒 → 交不出去 → 升级"空转。
   建议：L3 重置 `handoffStage/handoffReminders`，但**保留** `lastHandoffAt`（它就是冷却时钟）。这条要 L3 作者确认。
2. **`lastHandoffAt` 语义**：今天在每次提醒命中时就写（`reminder.ts:207`），字段名却像"上次交接"。
   L2 建议只改注释（名字被 C23 冻结）。要不要正名，得先改 `contract-check.mjs` ⇒ 属 L4。
3. **`WakeKind "handoff"` 命名**：pi-mailbox 契约（`contract.md:97`）与 README 按这个字符串写了读侧守卫。
   改名收益低、跨仓改动面大 ⇒ 建议保留。若 L4 决定"pi-auto 里不许出现 handoff 字样"，那要一起改 mailbox 契约。
4. **deprecated alias 的存活期**：14 天零命中是建议值，不是契约；由父会话定。
