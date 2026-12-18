# REPORT — 插件间配合取证审计（2026-12-09）

范围：`~/pi-plugins` 10 个自研包 + 外部 `~/pi-hub-suite/pi-hub`、`~/work/pi-subagents-7db673d4`、systemd user 层。
方式：L0 实测基线 + 4 个只读 reviewer lane 并行取证（L1 交接接缝 / L2 pi-auto / L3 接口契约 / L4 其余插件）；
L0 对每条 lane 的头部结论做了独立锚点复核，**其中 1 条降级**（见 §3 注）。
**本轮只取证，未改任何产品代码**；工作树除 `.pi/plans/*` 未跟踪目录外干净。

## 0. 一页结论

| 问 | 结论 |
|---|---|
| API 接口清晰吗 | **基本清晰**：工具/命令名集合两两不相交；`pi-plugin-kit`/`mcp-stdio-server` 真被消费；原子写与 `/proc` 解析已单点。**不清晰处**：`pi-auto/contract.ts` 用 `export *` 把 units 内部实现发布成 npm 公共面；两个包对「交接成功」各有一套真相（audit.log 的 reason vs 状态文件 sessionId）；`unattended()` 引用的 boot env **已无生产者** |
| 功能真的实现了吗 | **绝大多数是**（mailbox steer/followUp/过期件/4s POLL、session-integrity 四条宣称、context-meter 纯测量、undo 只走 navigateTree、reload-queue 派发链都在宿主源码里站得住）。**名不副实** 5 处：`policy/reminder.ts` 注册表产品零调用；boot 的「注入失败回滚」装配后不可达；mailbox 的 pi-auto 兼容读侧已无写方；`escapeMode()` 是冻结契约里的死导出；`unattended()` 的 boot 分支永不成立 |
| 会卡住不动吗 | **会，7 条 P1**（详见 §1）。最硬的两条已实测复现：① `auto_bg` 命令在写 rc 前被杀 ⇒ settle 永远 `timer-wait`、10 轮都不重新武装；② 交接 aborted 支清 pending 后直接 return，而计时器已撤、idle 已清 ⇒ `keepAlive=true` 却零排程。另有真实事故 4/16（25%）「派发≠换手」 |
| 有死分支吗 | **有**：剩余两处生产不可达（boot inject-failed 回滚、reminder 注册表）、一处无写方的兼容读侧（~150 行 + 15 条测试）、一个死导出在冻结契约里、一处死审计字段（`via:"tool"`） |
| 隐式依赖耦合吗 | **有 6 组**：pi-auto 文案硬编码 handoff 的绝对状态路径；两套 audit schema 无公共键；`inChildProcess` 两份且 env 集合不同；批合并规则两份活实现零对拍；write-guard 硬编码宿主 read 上限无对拍；mcp 错误码表无对拍 |
| 可化简吗 | **有**，收益最高 5 条见 §6（批合并单点化、contract 收窄、watchHandoff 改事件驱动、删 mailbox 兼容读侧、删 reminder 注册表） |

**计数**：P0 = 0 · **P1 = 7**（§1）· P2 = 31（§2 各小节条目逐条相加：6+5+6+6+6+2）· P3 = 11（§3 一项一条）。

## 1. P1（会失效/会静默停住，建议下一轮先修）

| id | 包 | 主张 | 证据锚点 | 修法（≤15 行可落地） |
|---|---|---|---|---|
| **P1-1** | pi-auto × handoff × pi-subagents | 换手确认窗 **3 s < pi-subagents 的 `promptTimeoutMs=5000`**。有后台子代理时，合法交接会在 3 s 被判「没换手」：写一条**假的** `renew-handoff-unconfirmed`，并向正在被 teardown 的旧实例投一条必然丢失的重试唤醒 | `pi-auto/src/units/session/settle.ts:31`；`~/.pi/agent/extensions/subagent/config.json` `promptTimeoutMs:5000`；`~/work/pi-subagents-7db673d4/src/extension/session-switch.ts:93-113`（仅当有后台工作时才起 5 s 超时）；宿主先 `emitBeforeSwitch` 再 teardown（`agent-session-runtime.js:159-171`） | 确认改成事件驱动（在 `session_start` 里比对 before），或窗口取 `max(3000, promptTimeoutMs+2000)`；最小改动把默认提到 8000 并注释写清 |
| **P1-2** | pi-auto | `auto_switch handoff` 后本轮 **aborted** ⇒ `renew-cancelled` 支清 pending 直接 return；而 `switch` 已 `clearPendingForOff`（撤计时器）、`beforeSettle` 已 `clearIdle()` ⇒ **keepAlive=true / phase=renew / 零排程**的静默死状态，与 12-08/09 事故同型 | `settle.ts:230-234`；`runtime.ts:158-163`；`grep -rn stall pi-auto/src` = 0（1.0 的 daemon 兜底已删） | 该支补 `rt.armIdle(rt.touch(ctx,{phase:"idle-wait"}))` + 审计 `renew-cancelled-rearmed` |
| **P1-3** | pi-agent-handoff | `/handoff-new` 对 `waitForIdle()` 与 `newSession()` **没有任何超时**。未钉 7db673d4 的机器（npm 0.90.0 不认 `sessionSwitch`）上有后台子代理时，select 永不超时 ⇒ 整条 deferred 链挂住 | `extensions/pi-agent-handoff.ts:325`（唯一 await，全文件无 `Promise.race/setTimeout`） | 两处各加有界 race（如 90 s），超时 `refuse("timeout")` + `rollback()` |
| **P1-4** | pi-auto | **bg 完成检测不看 pid 活性**：命令在写 `rc` 前被杀 ⇒ 索引条目永挂 running ⇒ settle 走 `timer-wait`、**永不 armIdle**；只有进程重启或人手动 `auto_switch on` 能解。**已实测**：`settle` 后 `idleDueAt=null`，10 轮后 `idleNudges=0` | `src/units/bg/index.ts:44-86`（只读 rc）、`:230-235` + `extensions/pi-auto.ts:105`（prune 只在 session_start）、`settle.ts:208-219`；复现 `/tmp/autoaudit/repro-deadlock2.mjs`（需 `mkdir -p /tmp/proj-dl`）；生产侧 3 个无 rc 的 job 仍被索引引用且 job pid 已死 | 轮询里 `rc===undefined` 时加 `pidAlive(job.pid)`，死了按信号终止结单并 wake；或 `timer-wait` 分支保留兜底复查 idle |
| **P1-5** | pi-auto | `session-<pid>.json` **无 GC**：本机 947→951（15 分钟 +4），944/951 的持有进程已死；只有「自己 `!keepAlive` 收工」才删 | `src/kit/state.ts:54`（只删自己）、`extensions/pi-auto.ts:131-134`；全仓无 `readdirSync(autoRoot())` | `session_start` 里扫目录删「pid 已死且非本进程」的条目（复用 `pidAlive`/`procStart`） |
| **P1-6** | pi-mailbox | `pi.sendUserMessage` 返回 **void** 且宿主内部 `.catch(emitError)` 吞掉 reject ⇒ `delivery.ts` 的 `try/catch` 只能接住同步抛，**异步失败（如压缩期拒绝提交）会照样删件 + `delivered++`**：消息静默丢失且盘上无件可重试 | `src/delivery.ts:280-308`；`index.ts:165`；`dist/core/extensions/types.d.ts:1320` + `agent-session.js:2909-2917`；构造 `/tmp/l4probe/probe1.mjs`（`drain` 返回 1、inbox 空、宿主报错） | `DrainDeps.send` 返回 `void \| Promise<void>`，thenable 就 `.then(删件).catch(requeueClaimed+log)` |
| **P1-7** | pi-session-integrity | owner 心跳 >45 s 即判死 ⇒ A 的回合被阻塞 >45 s 时 B 自动接管；A 恢复后 `refreshOwner` 返 null、`amOwner=false`，同一拍 `claimNow` 把自己写成 **follower**，尽管 A 仍在写会话 ⇒ 双写既成事实、`detectConflicts` 不告警、不再 cancel 切换 | `src/guard.mjs:106-121,346-372`；`src/owner.mjs:46-53`；探针 `/tmp/l4probe/probe4.mjs`（`ownerAlive=false` 而 `pidAlive=true`）、`probe5.mjs`（follower ⇒ risk=false） | `mode` 加一维「本轮是否在写」（`writingAsFollower || oursDirty`）；或心跳过期对「pid 活」只告警不接管 |

> 注（L0 裁定）：L1 的 F-03「无人值守前置门 boot 分支挂在无生产者的 env 上」原标 P1，**降级 P2**——
> `unattended()` 的唯一调用点是决定是否打印 pi-subagents 配置建议（`pi-agent-handoff.ts:185`），不会造成卡住；
> 但注释里引用的 `pi-auto/src/contract/paths.ts:isBootSession` 确实已不存在，必须改。

## 1b. 修复状态（2026-12-09 同日修复批）

7 条 P1 **全部已修 + 各有回归用例与阴性控制**，并顺带清掉 3 条卡住「门是绿的」的文档/拆分漂移。
证据与读数：`../plugin-cooperation-fix-20261209/REPORT.md`（本批门 25/0、第 6 轮审计门 48/0、
monorepo 门 25/0、contract 20/0、tsc 0；包测试 auto 85 / handoff 79 / mailbox 61 / si 40）。
真实副作用：某活会话自动 `state-prune removed: 948`，`state/auto` 从 948 个死文件降到 6。
未修：§2 的 31 条 P2 与 §3 的 11 条 P3（含 presence 字段不一致、投递语义无门、`escapeMode`、`reminder` 注册表、
`export *` 收窄、批合并对拍）。

## 2. P2（按主题分组，均带证据）

### 2.1 契约门覆盖不足 / 假绿（L3）
| id | 问题 | 证据 |
|---|---|---|
| P2-1 | `contract.md` 把 presence `busy`/`boot` 标必填，代码只要求 3 个字段 | `pi-mailbox/src/presence.mjs:20` vs `contract.md:49-50` |
| P2-2 | 信箱投递语义（合并/去重/expiresAt/`.stale`/附件上限）全无门；C2 只做 3 个字符串包含 | `contract-check.mjs:223-249` |
| P2-3 | `pi-auto` 状态 20 字段只测 7 个；timers/bg 索引 schema 无门 | `src/kit/state.ts:107-135` vs `contract-check.mjs:648-777` |
| P2-4 | `core.mjs` 57 个导出名无快照；C4 只 grep 常量名 | `contract-check.mjs:286-299` |
| P2-5 | `mcp-stdio-server` 的错误码表与 pi-mcp 无对拍（C18 只比协议版本） | `mcp-stdio-server/index.mjs:22-31` |
| P2-6 | handoff↔auto 的 brief 正文契约无门；`/handoff-new` 命令通道**不校验** `minBriefChars`（只有工具校验） | `pi-agent-handoff/src/config.ts:18`、`extensions/pi-agent-handoff.ts:295-310` |

### 2.2 版本/文档漂移（已被门抓到 2 条，另有 2 条门抓不到）
| 项 | 实测 | 命令 |
|---|---|---|
| `pi-mailbox` | 本地/npm **0.7.0**，registry + 根 README 写 **0.6.2** | `npm view pi-mailbox version`；`grep pi-mailbox registry.tsv` |
| `pi-session-integrity` | 本地/npm **0.5.0**，registry + 根 README 写 **活跃 0.6.0**（包内 0 处出现过 0.6.0） | `grep -rn "0\.6\.0" pi-session-integrity/` → 0 |
| `pi-undo-stack` | registry 写 `npm:pi-undo-stack@0.1.4`，npm 最新 **0.1.3**（照抄装不上） | `npm view pi-undo-stack version` |
| 生成物漂移 | `python3 build.py --check` → `drift README.md`（pi-auto 行的 boot-brief 说明未重建） | 第 6 轮门 `A:registry 与目录一致` |
| 用例数 | pi-auto README 写 60、CHANGELOG 写 79，实际 **81** | `node --test 'pi-auto/test/*.test.mjs'` |

### 2.3 死分支 / 名不副实（L2/L4）
- **`policy/reminder.ts` 注册表零调用**（`reminders`/`evaluateReminders`/`ReminderDriver`）——README 描述的「加一条声明 + 指定 driver」架构不存在；driver 直接调 `evaluateNight/evaluateHandoff`。`src/policy/reminder.ts:219-227`。
- **boot 的 inject-failed 回滚不可达**（`units/boot/index.ts:122-135`）：注入的 `waker.wake` 只入内存队列，无同步抛路径；真正的丢失通道（flush 时 `sendUserMessage` 抛）不被回滚覆盖。
- **mailbox 的 pi-auto 兼容读侧无写方**（`delivery.ts:95-160`、`gc.ts:184-236`、`index.ts:205-207`）：pi-auto 2.0 不写信箱（C7 断言），只有人手 `mailbox-send --from pi-auto` 才可达 ⇒ 约 150 行 + 15 条测试的假活跃面。
- **`escapeMode()`/`PI_SESSION_INTEGRITY_ESCAPE`** 在冻结的 `./core` 导出面里，生产零消费、README 配置表没有。
- **`via:"tool"` 死值**（`src/audit-log.ts:12-13` vs 唯一调用点硬编码 `"command"`）。
- **`pi-auto/src/units/boot` 的 `BOOT_DIR/BOOT_INBOX/BOOT_POINTERS`** 等内部常量被 `export`，`contract.ts` 又 `export *` 一次。

### 2.4 卡住/丢件的次级通道
- **timers 文件坏 JSON 静默吞成「没有计时器」**（`units/timer/store.ts:46-54`）——重组后自愈，但该会话剩余计时器全部无声消失、零审计。
- **`pendingHandoff` 悬挂无超时**（`settle.ts:164-168` 假设 `agent_settled` 必到；若宿主不发即永久只 `clearIdle` 不排程）。
- **mailbox `.delivering` 要等 10 分钟才放回**（`src/gc.ts:18`）；`collectInboxGarbage()` 每 4 s 全库扫（本机 310 个 pid 目录，实测 4.6 ms）。
- **`/session-integrity-fork` 的 `waitForIdle()` 无超时无提示**（`src/commands.mjs:70`）；`pi-undo` 同型但先 abort + 复检，风险更低。
- **reload-queue 的 pending 被 `session_start` 静默丢弃**（`extensions/pi-reload-queue.ts:161-170`）。
- **`watchHandoff` 的 interval 未登记**（`settle.ts:52-91`）：换手成功但误判时，旧实例会 `touch` 把旧 `sessionId` 写回共享状态文件并重复 `armIdle`；`handoffRetries` 永不归零（同进程第二次交棒不再享受重试）。

### 2.5 隐式耦合（6 组）
| 耦合 | A 侧 | B 侧 | 门 |
|---|---|---|---|
| handoff 状态路径 | `pi-agent-handoff.ts:67`（尊重 `PI_CODING_AGENT_DIR`） | `pi-auto/src/units/session/settle.ts:70,81` **硬编码** `~/.pi/agent/state/agent-handoff/audit.log` | 无 |
| 交接成功判据 | handoff：`audit.log` 的 `reason` | auto：比 `<pid>.json` 的 `sessionId` | 无公共键（F-06） |
| `inChildProcess` | `pi-auto/src/kit/paths.ts:63-73`（6 个 env） | `pi-agent-handoff/src/config.ts:61-69`（4 个，**漏 `PI_SUBAGENT_PARENT_SESSION`/`PI_ASYNC_NATIVE_RUNNER`**） | 无；**行为不同**（handoff 在 async runner 里仍会注册扩展） |
| 批合并/去重/deliverAs 保守口径 | `pi-mailbox/src/delivery.ts:95-160` | `pi-auto/src/kit/wake.ts:54-75` | 无（本仓唯一「两份活实现 + 零对拍」） |
| 宿主 read 上限 | `pi-file-write-guard/src/shape.ts:14-15` 硬编码 2000 行/50 KB | 宿主 `read` 实现 | 无 |
| MCP 错误码表 | `mcp-stdio-server/index.mjs:25-31` | `@earendil-works/pi-mcp` | 无（C18 只比协议版本） |

另：`unattended()` 的 4 个 boot env（`PI_AUTO_SESSION_ID/PI_BOOT_SESSION_ID/PI_RUN_DIR/PI_GUARD_DIR`）在**本仓与 pi-hub 都没有生产者**（只有测试与 pi-mailbox 的 boot 判定读侧）。
`claimNow`/`detectConflicts.claim` 的命名债务：`claim` 永远是自己那份，想展示别人的要走 `listClaims()`。

### 2.6 L0 新发现（各 lane 未覆盖）
- **开机简报 INBOX 无年龄闸**：`units/boot/index.ts:60` 的 `now()` 只用于 boot-consumed 时间戳；hub 在「会话已被别的 pi 持有」时只 warn 不消费（`bin/pi-hub.mjs:800-803`）⇒ 几天前的一次性指令会在下一次开机被当今天的简报投出。建议认领前判 mtime > 24 h 就 rename + `skip reason=inbox-stale`。
- **第 6 轮审计门 3 条真 FAIL**（`--lane all --fast` SUMMARY pass=45 fail=3）：handoff 入口 400 行 > 380 判据（D5.4 拆分未收口）、`build.py --check` 报 README 漂移（两条判据同一根因）。

## 3. P3（不展开，见各 lane 表）
`via:"tool"` 死值、`dispatch` 审计写在尺寸/模式闸之前、`switch-cancelled` 注释误指 session-integrity（该闸在 `newSession` 路径必早退）、只读探测用版本号区分不可判定、`boot` 常量过宽导出、`timers/bg` prune 不传 starttime、`bootConsumedRoot` slug 碰撞、`dropWaiting` 顺带撤无 cwd 的 TUI 计时器、`pi-undo` 的 `kind` 单变体、`SettleOutcome` 无外部消费者、`bin/__pycache__` 仍在盘上（未跟踪）。

## 4. 逐问：数据与判据

- **测试面**：contract-check **20/20**；pi-auto 81、handoff 76、mailbox 57(+1 skip)、session-integrity 38、reload-queue 17、context-meter 13、undo 14、write-guard 72；typecheck rc=0。全部可复跑（见附录）。
- **真实事故**：`state/auto/audit.log` 16 次 `renew-handoff` 中 **4 次没换手（25%）**：`12-08T14:47:26 lobcorp`、`12-08T23:53:53 Median`、`12-09T00:42:14 Median`、`12-09T01:22:42 lobcorp`；前三条之后 10 分钟零事件直到人 quit，第四条 14 分钟后才 `idle-armed`。当时 `agent-handoff/audit.log` 尚不存在 ⇒ **根因仍不可归因**（新审计加上后 `renew-handoff-done/unconfirmed` 各 0 条，从未在生产观测过）。
- **运行时卫生**：947 个 session 状态文件（940 死）、audit.log 725 KB、bg 107 目录（7 无 rc，3 个仍被死索引引用）。

## 5. 最小动作清单（下一轮，按性价比排序）

1. **P1-4（bg 无 rc 死锁）+ P1-2（aborted 死状态）**：各 ≤10 行 + 各 1 条回归；这两条是「不动的会话」最直接的来源。
2. **P1-1（3 s→事件驱动）**：删掉 `setInterval`/`SWAP_POLL_MS`/env 三个概念，改在 `session_start` 比对，顺带消掉 F-14。
3. **P1-6（mailbox 异步失败）**：`send` 返回 promise；补一条「假宿主 reject ⇒ 件仍在 inbox」用例。
4. **P1-3（两个 race 超时）**：让「没钉 7db673d4 的机器」不再能无限挂。
5. **P1-7（owner 降级）**：`mode` 加「本轮在写」事实，或心跳过期只告警。
6. **P1-5（状态文件 GC）**：`session_start` 扫死 pid，顺手把 `state/auto` 从 947 清到个位数。
7. 门补强：版本三方一致（新 C）、`core.mjs` 导出名快照、presence 必填集解析比对、批合并对拍。
8. 删/降级：mailbox 兼容读侧、reminder 注册表、`escapeMode`（需 `CORE_API_VERSION 3→4`）、`contract.ts` 的 `export *`。
9. 文档收口：`pi-plugins refresh` + 三处版本 + 用例数 + `settle.ts:70/81` 硬编码路径改走 env。

## 6. 可化简（收益/风险）

| # | 做法 | 收益 | 风险 |
|---|---|---|---|
| S1 | 把「同批合并 + dedupeKey 只留最新 + 任一条 followUp ⇒ 整批 followUp」抽进 `pi-plugin-kit` 纯函数，mailbox 与 auto 同调 + 一条对拍门 | 消掉唯一「两份活实现零对拍」 | 中（mailbox 的对齐细节只对 `from==="pi-auto"` 生效，需先明确语义） |
| S2 | `pi-auto/src/contract.ts` 的 5 处 `export *` 收窄为显式名单（测试实际用到约 30 个） | 让 units 可自由重构，不再被 semver 绑住 | 低 |
| S3 | `watchHandoff` 改事件驱动（S4 同源） | 删 3 个概念 + 天然免疫 P1-1 | 低 |
| S4 | 删 mailbox 的 pi-auto 兼容读侧（或明确标注 legacy-only 并从 README 移除「现役」描述） | −150 行、−15 条测试 | 中（1.x 会话可能共存；先 grep 外部引用） |
| S5 | 删 `policy/reminder.ts` 注册表与对应测试 | −1 个死架构 | 低 |
| S6 | `inChildProcess` 与 `agentDirFromEnv` 收进 kit（取 env 并集） | 消掉一处**实际行为差异** | 低 |

## 7. 未验证清单

1. P1-1 的实机复现（真实 TUI + running async 子代理）：需起会话，本轮禁做；现有证据是「常量 3 s < 配置 5 s」+「宿主先 emitBeforeSwitch 再 teardown」两段源码事实。
2. P1-3 的实机挂起（`waitForIdle/newSession` 不返回）：需要一个主动挂起的 `session_before_switch` 夹具，本机没有。
3. 4 次事故的**根因**：当时 handoff 审计不存在，无法归因。
4. `~/pi-hub-suite` 对 `pi-session-integrity/core` 与 `pi-mailbox/contract` 的完整 import 形状（仓外，未读全；已确认 owner 侧只读并转调 core）。
5. hub 恢复路径（`resumeAfterRestart` → `--session-id`）下 pi 给的 `session_start.reason` 究竟是 `startup` 还是 `resume`（未起会话实测；静态看 `piArgs()` 不发 `--resume`，故大概率 `resume`）。
6. `audit.log` 单代轮转在真超 2 MiB 时的行为（本机 725 KB 未到阈值）。

## 附录：各 lane 原始取证

- `lanes/L0-baseline/state-count.md`、`incidents.md`、`L1-anchor-check.md`、`L2-anchor-check.md`、`L3-anchor-check.md`
- `lanes/L1-seam/FINDINGS.md`（状态机 15 跳 + 16 条 finding）
- `lanes/L2-auto/FINDINGS.md`（含 4 个可复跑探针，脚本在 `/tmp/autoaudit/`）
- `lanes/L3-api/FINDINGS.md`（接口全表 + C1–C19 逐条 + 版本对拍脚本）
- `lanes/L4-rest/FINDINGS.md`（含 `/tmp/l4probe/` 5 个探针：probe1 丢件、probe4/5 主人判定、probe6 delivering GC）

复跑基线：

```bash
cd /home/xuqianhui/pi-plugins
node pi-mailbox/bin/contract-check.mjs                       # pass=20 fail=0
for p in pi-auto pi-agent-handoff pi-mailbox pi-undo pi-session-integrity pi-reload-queue context-meter; do
  node --test "$p/test/*.test.mjs" | tail -3; done
npm run check -w pi-file-write-guard                          # 72/72（测试是 .ts）
npx tsc -p tsconfig.json --noEmit
bash .pi/plans/plugin-audit-20261208/gate.sh --lane all --fast # pass=45 fail=3 skip=13（3 条 FAIL 见 §2.6）
```
