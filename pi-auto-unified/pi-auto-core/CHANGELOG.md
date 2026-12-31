# CHANGELOG

## 1.2.0 — 2026-12-31

- [模型策略](README.md) v1 支持可选的 `profiles`，按提供方与模型 ID 精确解析阈值及通知预算。新增 `modelProfile`、`resolveModelPolicy`。

## 1.1.0 — 2026-12-31

- `pi-auto-core/state` 新增按会话记录和查询自动唤醒准入的接口，不改变判活契约。
- `planAdoptWaiting` 新增第三参 `sourceSessionId`：只收养直接来源的私有件。传 `null` 不收养，省略时保留旧版行为。

## 1.0.0 — 2026-12-31

- **不兼容变更**：判活契约 v5 只读；等待箱写入请改用 `/waiting`。不要单独升级有旧消费者的 Core，原环境请锁定 0.7.0 或整批升级。

- `inspectContent` 新增独立 `urlUserinfo` 选项与命中计数，支持跨文本块、结构化输出和检查失败隔离。

### 等待锁与审计委托 pi-plugin-kit

- `src/waiting-lock.mjs` 改为 `pi-plugin-kit` 文件锁的薄包装：token + 陈旧回收 + TOCTOU 复核算法不再本地实现。
  保留全部导出名（`WAITING_LOCK_STALE_MS` / `WAITING_LOCK_RETRIES` / `WAITING_LOCK_RETRY_DELAY_MS` / `waitingLockPath` /
  `reclaimStaleLockFile` 别名 / `acquireWaitingLock` / `releaseWaitingLock` / `withWaitingLock`）与选项名
  （`lockStaleMs` / `lockAttempts` / `lockRetryDelayMs`）、默认 `attempts=10`（1 + 9 重试）、失败 `audit({kind:"waiting-lock-failed", op, file, lock})`
  与 `{locked:false}` 返回形状；行为与用例不变。
- `src/paths.mjs` 删除本地 `tildeHome` 与 `AUDIT_MAX_BYTES`，`audit(fields)` 改为委托 `pi-plugin-kit` 的 `audit`
  （同一份 `<autoRoot>/audit.log` 格式/轮转/家目录压缩口径）；`auditLegacyOnce` 与其去重 `Set` 原样保留。
- 依赖下限 `pi-plugin-kit >=0.6.20` → `>=0.6.22`。`AUTO_API_VERSION` 仍为 4（无契约面变化）。
- 用例 71 全过（等待锁 6 例含跨进程并发/陈旧/TOCTOU 不变）。

## 0.7.0 — 2026-12-30

- 新增 `pi-auto-core/next-marker`、`pi-auto-core/waiting` 和 `attachWaitingUnit`，统一检查点投影与等待件装配。保留根入口、`/contract` 及判活 API v4；依赖 `pi-plugin-kit` 0.6.20 起提供的定时上限。

## 0.6.2 — 2026-12-29

- v1 策略的 `handoffToolCalls`、`maxToolCalls` 改为可选正整数；缺省不按工具数触发交接或硬线，保留工具统计与最低线。

- `model-policy` 对文本赋值中未加引号的 `env.NAME`、`process.env.NAME` 只提示，不再因变量名误拦工具及后续历史请求。结构化字段、引号内字面量、已知值和明确凭据格式仍按原规则检查。

## 0.6.1 — 2026-12-29（合并唤醒保留正文 + thenable 投递 + 上限 + 判据收紧）

- `createWaker` 同 `dedupeKey` 入队不再覆盖：按到达顺序以空行合并正文，`deliverAs` 取保守口径，合并唤醒不再丢前一条 note。
- 宿主 `send` 返回 thenable 时：resolve 后才写 `wake-delivered` 审计，reject 走 `onError`（缺省 `wake-failed`）且不记成功；同步宿主行为与 `flush()` 同步返回不变（thenable 路径返回 0 不计成功）；`SendUserMessage` 返回类型放宽为 `unknown`。
- 转出 `MAX_TIMEOUT_MS` 供 lease/bg 使用；`model-policy` 结构风险判定收紧：纯连字符缩写/slug 不再算高置信凭证候选（仍需数字或 `. _ + / =`）。用例 54。

## 0.6.0 — 模型策略纯判据

- 新增 `pi-auto-core/model-policy` 子路径：v1 资源校验、模型匹配、会话预算、请求检查与派发去重。无模型名单、文件读取或宿主依赖；根导出与判活契约不变。
- 策略新增字符串字段 `steerOnUserInput`（≤2000 字符，空字符串关闭）：需与其它字段一同校验，缺省/非法时整份回落。
- 结构风险判定收紧：高置信值需含数字或 `. _ + / =` 等符号，纯连字符缩写/slug（如测试夹具 `no-network-test-fixture`）降为低置信候选，不再判 `credential_risk`。

## 0.5.1 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。
- 文档/注释对齐：`pi-auto-unattended/contract` 转出已退役删除（pi-auto-unattended 8.0.0），判活契约唯一发布出口为 `pi-auto-core/contract`；无代码/行为变化。

## 0.5.0 — 2026-12-26（T9：contract v4 additive —— 判活/回收派生层迁回插件侧）

- 只读判活契约 `AUTO_API_VERSION` 3 → 4（`CONTRACT_VERSION=4`），additive：v1/v2/v3 字段与导出全保留、语义不变。
- 新增常量：`PARKED_GRACE_MS=300000`、`WAITING_GRACE_MS=1800000`（已有导出，同值）、`OFF_IDLE_MS=30000`。
- 新增函数（与 hub `auto-status.mjs` 冻结实现逐语义对齐，含 H1/H3/D1 边界）：
  `normalizeAutoDetail` / `activeExpectWakeOf` / `isStaleWaiting` / `parkedStateOf` / `isStaleParked` /
  `parkedExemptOf` / `wakeTimesOf`。
- `contract.mjs` / `index.mjs` / `contract.d.mts` / `index.d.mts` 同步；`pi-auto-unattended/contract` 转出同面。
- 新增 `test/auto-detail-parity.test.mjs`（8 例对拍边界）；`AUTO_API_VERSION` 断言更新 3→4；用例 42 → 51。
- 发布状态：本地 0.5.0 待发布（npm 仍为旧版）；pi-auto 同步 7.7.0，pi-auto-boot 0.2.0 依赖 ^0.5.0。

## 0.4.1 — 2026-12-24（P1-1 waiting 信封跨进程锁 + P1-4 session_start 单一 owner/单一入口）

- **P1-1 waiting RMW 加锁**：新增 `src/waiting-lock.mjs`（`<file>.lock`，`wx` 排他创建、token 校验释放、陈旧锁 5s 复核 token 后夺取、写入 token 后回读复核仍是自己（被并发回收者删除/替换则不视为持锁、不删别人 token 的锁，继续有限重试）、默认 9 次重试/10ms 起退避、失败保留原信封写方返回 `false` + 落 `kind:"waiting-lock-failed"` 审计）；`writeWaitingEntry` / `removeWaitingEntries` / `writeWaitingForSession` / `removeWaitingForSession` / `prunePidEnvelope` / `pruneBySessionDir` 全部 RMW 写路径进锁；`pruneWaiting` / `pruneBySessionDir` 不把 `.lock` 当信封，回收陈旧锁、跳过活锁。`ContractOpts` 增加锁参数（`lockStaleMs` / `lockAttempts` / `lockRetryDelayMs`）。新增 `test/waiting-lock.test.mjs` 6 例（跨进程并发不丢条目/活锁阴控/陈旧锁正控/token 释放/TOCTOU 写后复核/prune 锁处理）。
- **P1-4 session_start 单一 owner + 单一入口**：新增 `src/reconcile.mjs#reconcileWaitingUnits({reason, policy, cwd, once})`（adopt timer→bg、audit wait-adopted、timer prune/audit/reconcile、bg prune/audit/refresh；审计 kind/字段/顺序与各扩展原内联版一致，差异：独立运行 timer/bg 兜底经统一入口也会落 `wait-adopted` 汇总审计、pi-auto 入口 `timer-prune` 的 `cwd` 取运行时状态 `now.cwd`（正常同 `ctx.cwd`，stale ctx 下更安全）；unit 缺失安全跳过）；`once` 传 session_start event 对象时经共享槽 WeakMap 去重并缓存结果（timer/bg 同装无 owner 时只编排一次，新 event 照常执行，缺省不去重）。`ports.mjs` 共享槽新增 `sessionStartOwner` + `claimSessionStartOwner` / `hasSessionStartOwner` / `releaseSessionStartOwner`（按 token 校验，不误清新实例 claim）与 `reconcileOnceResults`；`clearWaitingUnit` 支持不传 unit 强制清；`index.mjs` / `index.d.mts` 同步导出。新增 `test/reconcile.test.mjs` 5 例（调用序列/审计顺序/once 去重/缺 unit 安全/owner token）。
- **用例**：`pi-auto-core` 31 → 42。
- 发布状态：本地 `0.4.1` 待父会话发布（在 0.4.0 待发批次之上；npm 仍 0.3.0）；消费方 pi-auto 7.5.3 / pi-auto-timer 0.2.2 / pi-auto-bg 0.2.2 同步把依赖范围抬到 `^0.4.1`。`AUTO_API_VERSION` / `CORE_API_VERSION` 保持 3。

## 0.4.0（待父会话发布；npm 仍 0.3.0）— 2026-12-20（Q1/Q4/Q6：waiting 双轨 by-session + null-deadline 30min + 读剪枝 + pruneWaiting + 词表收窄）
- **session_start 纯函数下沉（additive）**：新增 `src/session-start.mjs`（`sessionStartPolicy` / `planAdoptWaiting` / `sessionStartAudit` / `waitAdoptedAudit` / `timerAdoptedAudit` / `bgAdoptedAudit` / `timerPruneAudit` / `bgPruneAudit` / `statePruneAudit`），`index.mjs`/`index.d.mts` 同步导出；pi-auto / pi-auto-timer / pi-auto-bg 改调，审计载荷字段与顺序不变；用例 27→31。

- **Q1 waiting 双轨（additive）**：保留在线投影 `waiting/<pid>.json`，新增离线/跨进程真源 `waiting/by-session/<sessionId>.json`（信封 `{contractVersion:3, sessionId, entries}`）。`writeWaitingForSession` **始终**写 by-session（无在线 pid 也成功），`resolveSessionPid` 解析到在线 pid 时同时投影写 `waiting/<pid>.json`；`removeWaitingForSession` 两处同撤；`readWaitingEntriesForSession(pid, sessionId, {now})` 合并两轨、按 `(source, ref)` 去重取更晚有效 deadline（相等再取更新的 `since`）、**读时剪掉过期条目**。`describeSession` 输出字段不变（v3 键集相同），仅把同一 `now` 透给读路径。
- **Q4 过期/GC**：`validExpectWake(entries, now)` 对 `deadline=null` 用 `since + WAITING_GRACE_MS`（**30min**，同名导出 `WAITING_GRACE_MS = 30 * 60 * 1000`，与 hub 同口径）判失效；新增导出 `pruneWaiting(root, {now})` 清死信封（坏 JSON / pid 不匹配 / procStart 不匹配）、过期条目与空 by-session 文件，保留有效/未过期条目；`since` 语义写明（最近一次同 source+ref 登记/刷新时间，本轮不加 `lastWrite` 字段）。
- **Q6 词表收窄**：`WAITING_SOURCES = ["mailbox", "taskboard"]`；`subagent` 移除——不再产出也不再被接受（写返 `false`、读丢弃；hub 读侧仍容错旧源输入）。
- **导出/类型同步**：`src/waiting.mjs` → `contract.mjs` → `index.mjs` → `contract.d.mts` / `index.d.mts`；`pi-auto-unattended/contract`（`pi-auto/src/contract.mjs`）转出新增导出。新增 `readWaitingBySessionEnvelope` / `waitingBySessionDir` / `waitingBySessionPath` / `waitingRoot` / `isOwnWaitingEntry` / `sortEntries` 等；`normalizeEntry` 要求 `ref` 非空。
- **用例**：`pi-auto-core` 12 → 22（新 `test/waiting-dual-track.test.mjs` 10 例：离线写/在线双写/撤销双删/合并去重取晚/null-deadline 30min/读剪枝/pruneWaiting/坏件与 subagent 拒绝/向后兼容）。
- 发布状态：本地 `package.json` version 0.4.0 待父会话发布；npm 已发布版本仍 0.3.0；全部消费方依赖已统一 `^0.4.0` 并按 monorepo 发布规则 patch 抬版（bg 0.2.1 / boot 0.1.1 / timer 0.2.1 / lease 0.2.1 / auto 7.4.1 / handoff 0.14.1 / mailbox 0.14.1 / taskboard 0.4.1），发布顺序 core 先发。

## 0.3.0 — 2026-12-20（contract v3 additive：waiting / expectWake + 清 keepAlive 控制面）

- 判活契约 `AUTO_API_VERSION` 2→3：`describeSession` 增 `waiting` / `expectWake[]`（`reasons` 增 `waiting`；`parked = keepAlive || pendingWork || waiting`；`inactive = !keepAlive && !pendingWork && !waiting`；`nextWakeAt` 追加 `expectWake[].deadline`）；v2 字段与语义全部保留，坏件/身份不符 fail-open。
- 新增 `src/waiting.mjs`：`waiting/<pid>.json` 读写助手（身份信封 pid+procStart+sessionId；按 sessionId/pid/source/ref upsert/remove；`readWaitingEntries*` / `validExpectWake` / `resolveSessionPid` / `writeWaitingForSession` / `removeWaitingForSession`），写后 `notifyWaitingChange()`。
- 共享槽新增 `offerAutoControl` / `getAutoControl` / `clearAutoControl`（pi-auto 注册清 keepAlive 控制面）；`state.mjs` 新增 `clearKeepAliveState()` 共享状态写口（失败/拒收路径自重清用）。
- 用例 6 → 7（v3 waiting 真值表/排序/过期/坏件 fail-open）。

## 0.2.0 — 2026-12-19（共享槽多播：等待件变化监听者）

- 共享槽新增 `changeListeners` 多播广播：`addWaitingChangeListener(handler) => unsubscribe` / `removeWaitingChangeListener(handler)`；`notifyWaitingChange()` 快照遍历每个监听者并逐个 try/catch（单个抛错不影响其他监听者），旧 `changeHandler` 字段与 `setWaitingChangeHandler` / `clearWaitingChangeHandler` 保留兼容。
- 新增消费方 `pi-auto-lease`（等待件心跳从 `pi-auto` 拆出）；`pi-auto` / `pi-auto-lease` 依赖 `^0.2.0`。
- 用例 5 → 6（共享槽多播阳性/取消/抛错隔离/旧 changeHandler 兼容）。

## 0.1.1 — 2026-12-19（首会话开关默认关，最小侵入）

- `initialKeepAlive(env)` 默认值 true → **false**：未设 `PI_AUTO_DEFAULT_ON` 时新会话不自动进入无人值守；仅显式 `1`/`on`/`true`/`yes` 开（兼容旧值：`0`/`off`/`false`/`no` 仍关，未知值也关）。
- `rehydrateState` 换会话回灌的新会话开关同样回默认关；`pi-auto` / `pi-auto-timer` / `pi-auto-bg` 同步（消费方版本范围不变，`^0.1.0` 兼容）。
- `AutoState` 新增可选字段 `handoffFired?: number[]`（交接线已发阈值集合）：同会话回灌保留，换会话归零。

## 0.1.0 — 2026-12-19

- 首发：从 pi-auto 拆出的 L1 共享运行时（非扩展、无 `pi.extensions`；仅依赖零依赖 `pi-plugin-kit`，纯 `.mjs` + 手写 `.d.mts`）。
- 承接：状态根与审计（`autoRoot` / `statePath` / `audit` / `bootConsumedRoot` / `nextMarker*`）、会话状态契约（`AutoState` / `WaitScope` / `readState` / `writeState` / `pruneDeadSessionStates` / `rehydrateState`）、进程内投递（`createWaker` / `mergeWakes`）、定时句柄（`once` / `every` / `cancel` / `guard`）、等待件会话归属策略（`inheritPolicyFor` / `parentSessionOf`）、只读判活契约（`AUTO_API_VERSION=2` / `describeSession` / `sessionParked`）与跨扩展共享槽（共享 waker / waiting port / 变化回调）。
- 消费方：`pi-auto`（会话编排 + 判活契约出口 `pi-auto-unattended/contract`）、`pi-auto-timer`、`pi-auto-bg`。
