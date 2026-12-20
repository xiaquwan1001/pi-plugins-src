# CAPABILITIES —— 能力归属口径与现状清单（2026-12-18）

**状态**：active｜**对应计划**：capability-ownership（2026-12-18，内部记录）
**机器检查**：`node tools/boundary-gates.mjs g5`（已接入 `tools/verify.sh`），判据与白名单真源在同文件 `CAPABILITIES` 常量；
本文是**人读视图**，两边 id 必须一一对应，改实现/迁文件时同改。

## 1. 分层口径（本轮锁定）

- **裁定 D1（2026-12-18）**：L0 唯一库 = `pi-plugin-kit`（本仓零 runtime 依赖、纯 `.mjs` 叶子库，不是 pi 扩展装载面、
  不进 `settings.packages`）；**L1 领域库与契约出口允许依赖 `pi-plugin-kit`**（各自 `package.json` 用 caret 范围 `^x.y.z`，只在内部 API 不兼容变更时抬下限，不再精确 pin），
  不再自称「zero-dependency / 零依赖」，口径统一为「仅依赖零依赖的 `pi-plugin-kit`」。
- **L0 基元（函数，归 `pi-plugin-kit`）**：原子写/状态 IO、日志轮转、审计落盘、路径解析、pid/proc 判活、
  时长解析、定时句柄、来源标签/合批、settle 派发仲裁。
  `pi-plugin-kit` 只导出纯函数/纯数据，零宿主 import，几乎零状态（唯一例外是 `claimSettleDispatch` 的
  `globalThis` 仲裁槽，理由见 kit 源码注释）。
- **L1 toolkit（库，目标包）**：
  - `pi-session-inject`：向会话注入消息的唯一实现（`sendUserMessage` 的唯一调用面）；**本轮已建库（零依赖纯库，L1）**：
    `src/inject.mjs`（`normalizeInjectOptions` / `injectUserMessage` / `tryInjectUserMessage` / `injectCommand` /
    `isStaleContextError`；G5 `message-inject` owner）+ 手写 `src/inject.d.mts`；无扩展、不进 `settings.packages`。
  - `pi-session-registry`：判活/名册/项目会话枚举的唯一实现；**本轮已实现（库 + writer 扩展）**：
    `src/registry.mjs`（仅依赖零依赖 `pi-plugin-kit` 的纯库；G5 `presence-scan` / `path-json-io` owner 的 D2 名册根）+ `extensions/pi-session-registry.ts`（每实例写名册/心跳/
    token 校验删除/GC 自愈；写方已从 pi-mailbox 收敛到这里，磁盘布局 `<mailboxRoot>/presence/<pid>.json` 保持兼容；
    stale ctx 判据改 import `pi-session-inject#isStaleContextError`（`package.json` 声明 `pi-session-inject: ^0.1.1`，删本地正则副本）；
    轮询关闭开关 `PI_SESSION_REGISTRY_OFF=off/0/false/no` 或 `PI_RUNTIME_QUIET=1/on/true/yes` 时不装 15s 心跳/GC 定时器，默认不变）。
  - `pi-hub-client`：hub 端点解析（resolver 家族 + 鉴权头）与可选 HTTP 传输面的唯一实现；**仅依赖零依赖 `pi-plugin-kit` 的纯库，L1**：
    `index.mjs`（`hubConfigDir` / `normalizeHubHost` / `resolveHubEndpoint` / `authHeaders` / `isLocalEndpoint` /
    `hubManaged`；G5 `hub-endpoint` owner；以及 `hubFetchJson` / `hubErrorOf` / `HUB_PATHS`；G5 `hub-http` owner）+
    手写 `index.d.mts`；无扩展、不进 `settings.packages`。
  - `pi-source-gate`：`takeover/allow.json` 判据的唯一实现；**本轮已建库（仅依赖零依赖 `pi-plugin-kit` 的纯库，L1）**：
    `index.mjs`（`SOURCE_GATE_API_VERSION` / `parseAllowDocument` / `allowWorkspace` / `resolveAllowFile` / `sourceAllowed` + `UNATTENDED_SOURCES`；
    G5 `source-gate` owner）+ 手写 `index.d.mts`；无扩展、不进 `settings.packages`。
  - `pi-bash-guard`：bash 变异面判据的唯一实现；**本轮已建库（零 runtime 依赖的纯库，L1）**：
    `index.mjs`（检测 `BASH_MUTATION_KINDS` / `DANGER_ORDER` / `defaultTmpDirs` / `maskQuoted` / `detectBashMutations` /
    `detectBashMutation` / `bashMutationReason`；档位 `BASH_FACE_ENV` / `DEFAULT_BASH_KINDS` / `bashFaceModeFromEnv` /
    `resolveBashFaceMode` / `resolveBashKindMode` / `evaluateBashFace`）+ 手写 `index.d.mts`；无扩展、不进 `settings.packages`。
  - `pi-auto-core`：pi-auto 家族的共享运行时（**仅依赖零依赖 `pi-plugin-kit` 的纯库，L1**）：`index.mjs`（`autoRoot` / `statePath` / `timersPath` / `bgIndexPath` / `audit` / `auditLegacyOnce`、`AutoState` / `readState` / `writeState` / `pruneDeadSessionStates`、`createSessionScope`、`createWaker` / `mergeWakes` / `createSharedWake`、`once` / `every` / `cancel` / `guard`、`inheritPolicyFor` / `parentSessionOf`、进程内共享槽 `offerSharedWaker` / `registerWaitingUnit` / `addWaitingChangeListener` / `removeWaitingChangeListener` / `setWaitingChangeHandler`（旧字段兼容）；槽形状 `{ waker, units, changeHandler?, changeListeners }`）+ `contract.mjs`（只读判活契约 `AUTO_API_VERSION=3` / `describeSession` / `sessionParked`，出口 `pi-auto-core/contract`；并转出 `src/waiting.mjs` 的等待箱双轨导出 `writeWaitingForSession` / `removeWaitingForSession` / `readWaitingEntriesForSession` / `validExpectWake` / `pruneWaiting` / `WAITING_SOURCES` / `WAITING_GRACE_MS` 等）+ 手写 `index.d.mts` / `contract.d.mts`；无扩展、不进 `settings.packages`。
  - `mcp-stdio-server`：MCP stdio 骨架的共享库（换行分帧 JSON-RPC 2.0、`JSON_RPC_ERROR_CODES`、`initialize`/`ping`/`tools/list`/`tools/call` 分发）；
    **零宿主 import、运行时零依赖（不依赖 `pi-plugin-kit`）的 L1 纯库，配套工具，不是 pi 扩展**：
    `index.mjs`（`serveStdio`）；消费方 `pi-wechat-gateway` / `web-search`（各自 bin 只留工具表）；无扩展、不进 `settings.packages`。
- **L2 插件 = 只留编排**：`auto`（session/night）/ `auto-boot`（`pi-auto-boot`，开机简报 boot-brief）/ `auto-timer`（`pi-auto-timer`，auto_timer + /timer）/ `auto-bg`（`pi-auto-bg`，auto_bg）/ `auto-lease`（`pi-auto-lease`，等待件心跳/hub lease）/ `handoff` / `mailbox` / `peer-agent` / `taskboard` / `reload-queue` /
  `undo` / `file-write-guard` / `session-integrity` / `context-meter` / `web-search` /
  `pi-project-rules` / `pi-plugins-ecosystem`（仅参考/本机未安装） / `pi-hub-status`（仅参考/本机未安装）；
  另含 `pi-session-registry` 的 writer 扩展（`extensions/pi-session-registry.ts`，该包同时有 L1 库面 `src/registry.mjs`）；
  负责「何时、对谁、做什么」，不再各自实现 L0/L1 的能力体。
- **L3 服务/CLI**：`wechat-gateway`、`taskboard CLI`、`mailbox-send`。

**2026-12-19 最简 loop 回归（pi-auto）**：`agent_before_settle`（`pi-auto/src/units/session/settle.ts` 的 `beforeSettle`）在
`keepAlive=true`、`outcome=completed`、无等待件（timer/bg）、未到交接线时，向 event.entries 追加一条 `custom_message`
续轮草稿（`customType:"pi-auto-continuation"`、`display:true`，文案 `loopText(round)`）并返回 `continue:true`
（置 `phase:"continue"`、审计 `continue`；**非** nudge/wake 消息，不走 `rt.wake` / `sendUserMessage` / notifyTag）；
文案与开关判据是纯策略 `pi-auto/src/policy/loop.ts`（`loopText` / `loopEnabled`），
`PI_AUTO_LOOP=off` 关闭；**不做**倒计时/loop 工具/计数上限/独立状态文件。

**2026-12-19 阶段 0 + lease 拆分（pi-auto-core / pi-auto-lease）**：`pi-auto-core@0.2.0` 在共享槽 `pi.auto.runtime.v1` 新增 `changeListeners` 多播（`addWaitingChangeListener` / `removeWaitingChangeListener`）；`notifyWaitingChange` 快照遍历逐个 try/catch 且兼容旧 `changeHandler`（`setWaitingChangeHandler`/`clearWaitingChangeHandler` 保留别名）。等待件心跳（hub lease）从 `pi-auto` 拆到独立 L2 包 `pi-auto-lease@0.1.0`（`src/lease.ts` 严格门槛语义逐字保持；新入口 `extensions/pi-auto-lease.ts` 经共享槽 waiting port / change listener 协作，只读会话状态、不依赖 `pi-session-inject`）；`pi-auto@7.2.0` 移除 lease 接线，在 `setKeepAlive` / `dropWaiting` / `dropWaitingJobs` / `reconcileWaiting` / `session_start` 统一 `notifyWaitingChange()`。

**2026-12-19 候选 5 拆分（pi-bash-guard）**：`pi-file-write-guard` 的 bash 变异面拆为独立 L1 库 `pi-bash-guard@0.1.0`（`src/bashgate.ts` + `src/bashface.ts` 全量迁入 `index.mjs`，零 runtime 依赖、纯 .mjs + 手写 .d.mts；无扩展、不进 `settings.packages`）；`pi-file-write-guard@0.6.0` 删除旧两文件并改为 import（`src/config.ts` 用 `pi-bash-guard` 的 `BASH_MUTATION_KINDS` / `DEFAULT_BASH_KINDS` / `BashMutationKind` / `CodeMode`，零第二份实现或默认表），保留唯一的 `tool_call` / `tool_result` 守门链与 `GuardConfig` / `ConfigCache` / `attempts` / `pendingWarns` / `releaseOrBlock` / `rebuild`；行为逐字保持（env `off` 压过配置、`dd_of`/`truncate` 硬拦、`sed` 首拦后 `warn_after_block`）。用例 28 迁入 `pi-bash-guard`（bashgate 16 + bashface 12），write-guard 100 → 73（含 config 解析器特有断言留驻）。

**2026-12-19 候选 1 拆分（pi-auto-boot）**：开机简报（`units/boot` + `policy/boot-brief`）从 `pi-auto` 拆为独立 L2 包 `pi-auto-boot@0.1.0`（`src/units/boot/index.ts` + `src/policy/boot-brief.ts` 全量迁入，行为逐字保持：`PI_HUB_BOOT=1` + `reason==="startup"` 双闸、INBOX rename CAS 认领、24h 年龄闸、审计 kind `boot-brief`/`boot-brief skip`/`boot-brief error`）；新入口 `extensions/pi-auto-boot.ts` 注册 `session_start`/`session_shutdown`，复用 `pi-auto-core` 共享槽 waker + `audit`/`bootConsumedRoot`（根解析不自拼），注入走 `pi-session-inject#injectUserMessage`（消息注入薄调用点 7→8）；`pi-auto@7.3.0` 移除 boot-brief 装配，保留 session/night/loop/settle 与 `boot-done`；`pi-auto-unattended/contract` ABI 不变。用例：`boot-brief.test.mjs` 17 例 + boot 预算/标签 3 例迁到 `pi-auto-boot`（共 20）；`pi-auto` 159 → 140。

**2026-12-19 模块拆分（行为/导出不变）**：`pi-mailbox/src/delivery.ts` 拆为 `pi-mailbox/src/delivery/plan.ts`（纯决策
`planDelivery` / 类型 / 常量）+ `pi-mailbox/src/delivery/drain.ts`（台账 / `drainInbox` 副作用），`delivery.ts` 留纯
re-export barrel；`pi-agent-handoff` 扩展装配拆到 `pi-agent-handoff/extensions/parts/`（`tools.ts` / `commands.ts` /
`events.ts` / `runtime.ts`），入口只留路径常量、运行时创建与 `export default`。

**2026-12-20 keepalive-align-r2 P-1（等待箱 waiting 双轨，`pi-auto-core@0.4.0` 未发布）**：`pi-auto-core/src/waiting.mjs` 采用双轨 additive（Q1）：保留在线投影 `waiting/<pid>.json`（身份 `pid+procStart+sessionId`），新增离线/跨进程真源 `waiting/by-session/<sessionId>.json`（信封 `{contractVersion:3, sessionId, entries}`）；`writeWaitingForSession` 始终写 by-session、能解析到在线 pid 时同时投影，`removeWaitingForSession` 两处同撕，`readWaitingEntriesForSession` 合并两轨 + 按 `(source, ref)` 去重取更晚有效 deadline + **读时剪掉过期条目**；`describeSession` 输出字段不变（仍 v3 键集）。
过期/GC（Q4）：`validExpectWake` 对 `deadline=null` 用 `since + WAITING_GRACE_MS`（**30min**，与 hub 同口径）判失效，`since` = 最近一次同 `source+ref` 登记/刷新时间（不新增 `lastWrite` 字段）；新增 `pruneWaiting(root, {now})` 清死信封、过期条目与空 by-session 文件。
词表（Q6）：`WAITING_SOURCES = ["mailbox", "taskboard"]`，`subagent` 已移除（不再产出/不再被接受；hub 读侧仍容错旧源）。写方口径：`pi-mailbox` 离线排队写 `{source:"mailbox", ref:<message id>, since, deadline:queuedAt+7d}`（`pi-mailbox/bin/mailbox-send` + `src/delivery/pending.ts` 认领/GC 撕）；`pi-taskboard` 在 session 目标通知默认 `--queue-if-offline`，`queued` 回执记冻结事件 `notify.deferred` 并封存 outbox 行（不删行丢件；`notify.expired` 仅留不可排队目标），写/撕 waiting 走 `src/core/notify.mjs` + `src/core/tx.mjs`（Q2）。Q3 离线唤醒（`POST /v1/sessions {id,cwd}` resume，不传 `boot`、无 prompt，默认关 opt-in）归 `pi-taskboard` pump，仅对受管 session 目标且需预检 inactive/handedOffTo/子会话/存在性。

## 2. 归属规则（四条）

1. **一个行为只有一个定义文件**：同一能力出现第二份实现即违反本口径；存量未迁文件登记为 G5 的 `legacy`
   （待迁清单），棘轮只许收紧不许扩大。
2. **插件之间不 import 对方实现，只 import toolkit**（`pi-plugin-kit` 以及建成后的 L1 工具包）。
3. **toolkit 只导出函数，不注册工具/命令/事件**（已裁定：`pi-session-registry` 的 writer 扩展单独放 `extensions/`，
   库面 `pi-session-registry/lib` 仍只导出函数；写方归 `pi-session-registry`）。
4. **跨进程边界（文件/CLI/HTTP）才允许契约 + 版本对拍**；包内/进程内共享一律走 import，不再用第二份实现
   加「行为对拍」代替收敛。

## 3. 能力归属表

> 「现状实现」按 2026-12-18 实测 `grep` 填写；`pi-plugin-kit/src/*.mjs` 是 L0 目标 owner 时即当前唯一 owner（`pi-plugin-kit/index.mjs` 只是显式列名 barrel，不含实现体）。
> `legacy` 文件与 `tools/boundary-gates.mjs` 的 `CAPABILITIES[*].legacy` 保持一致（G5 白名单）。

| 能力 | 现状实现（实测 file 列表） | 目标唯一 owner | 本轮动作/后续批次 | G5 capability id |
|---|---|---|---|---|
| 消息注入 | **L1 owner：`pi-session-inject/src/inject.mjs`**（零依赖库：`normalizeInjectOptions` / `injectUserMessage` / `tryInjectUserMessage` / `injectCommand` / `isStaleContextError`）；8 处薄调用点：`pi-auto/extensions/pi-auto.ts`、`pi-auto-boot/extensions/pi-auto-boot.ts`、`pi-auto-timer/extensions/pi-auto-timer.ts`、`pi-auto-bg/extensions/pi-auto-bg.ts`、`pi-agent-handoff/extensions/parts/events.ts`、`pi-mailbox/index.ts`（`src/delivery/drain.ts` 的 `isStaleCtx` 转出调用 `isStaleContextError`，经 barrel `src/delivery.ts` 导出）、`pi-reload-queue/extensions/pi-reload-queue.ts`、`pi-undo/extensions/undo.ts`；另 `pi-session-registry/extensions/pi-session-registry.ts` 复用 `isStaleContextError`（stale ctx 判据，不是消息注入调用点）（G5 legacy 已清空；`tests/contracts/contract-check.mjs` 仅是契约字符串断言，G5 排除） | `pi-session-inject`（L1，已建库；G5 owner = `pi-session-inject/src/inject.mjs`） | 本轮 A 建库 + B 迁 7 处薄调用点（legacy 已清空）；lane C 起 registry writer 扩展也改 import `isStaleContextError`（本地正则副本已删）；S 收口 | `message-inject` |
| 审计落盘 | 实现：`pi-plugin-kit/src/log.mjs`（`appendAuditLine`，本轮 B 批次已迁入）；薄包装/调用方：`pi-auto-core/src/paths.mjs`、`pi-agent-handoff/src/audit-log.ts`、`pi-peer-agent/src/state.mjs`、`pi-reload-queue/extensions/pi-reload-queue.ts`（对外签名/JSONL 字段不变）；`pi-wechat-gateway/src/gateway.ts`（`realDeps.log` 调 `appendAuditLine(logFile, { kind, ...fields }, { maxBytes: Number.MAX_SAFE_INTEGER })`，保持不轮转与 `{ts, kind, ...fields}` 字段序，2026-12-18 lane A 迁入）；`pi-mailbox/src/log.mjs#logLine`（薄包装委托 `appendAuditLine`，2026-12-18 capability-converge2 lane B1 迁入） | `pi-plugin-kit`（L0） | 已收口（G5 legacy 已清空） | `audit-log` |
| 日志轮转 | `pi-plugin-kit/src/log.mjs`（`rotateLog` / `rotateLogUnique`）；`pi-mailbox/src/log.mjs#rotateLog`（薄包装委托 kit `rotateLogUnique`，保持旧参数位次与 void 返回，2026-12-18 lane B1 迁入） | `pi-plugin-kit`（L0） | 已收口（G5 legacy 已清空；pattern 按实现体判，不再误命中薄包装） | `log-rotate` |
| pid/proc 判活 | `pi-plugin-kit/src/proc.mjs`（`pidAlive` / `procStart`）；薄包装/转出：`pi-session-registry/src/registry.mjs`（`pidAlive` / `readProcStart` 薄包装 kit，2026-12-18 lane B1 迁入）、`pi-mailbox/src/presence.mjs`（纯转出 registry） | `pi-plugin-kit`（L0） | 已收口（G5 legacy 已清空） | `pid-alive` |
| 时长解析 | 实现：`pi-plugin-kit/src/time.mjs`（`parseAfter` 宽松口径 + `parseDurationMs` 严格窄口径，2026-12-18 lane D 迁入）；`pi-auto-core/src/duration.mjs`（已改薄转出）；`pi-taskboard/src/boot.mjs`（`parseDurationMs` 已改薄转出 kit，保留既有导出名） | `pi-plugin-kit`（L0） | 本轮 B 收敛 parseAfter + lane D 收敛 parseDurationMs（G5 legacy 已清空） | `duration-parse` |
| 定时句柄 | 实现：`pi-plugin-kit/src/time.mjs`（`once` / `every` / `cancel` / `unref` / `guard`，本轮 B 迁入）；`pi-auto-core/src/schedule.mjs`（已改薄转出，`guard` 只注入审计 onError） | `pi-plugin-kit`（L0） | 本轮 B 收敛；G5 legacy 已清空 | `schedule-handles` |
| 原子写（原子替换） | `pi-plugin-kit/src/atomic.mjs`（`writeJsonAtomic` + 文本版 `writeFileAtomic`，2026-12-18 lane D 迁入）；薄包装：`pi-mailbox/src/contract.mjs#atomicWriteJson`（委托 kit `writeJsonAtomic` 保持单行/0600/fsyncDir/失败抛错，lane B1）、`pi-session-registry/src/registry.mjs#writePresenceJsonAtomic`（薄包装 kit `writeJsonAtomic`，lane B1）、`pi-taskboard/src/pointer.mjs#writeAtomic`（薄包装 kit `writeFileAtomic`，显式 0644/0700）、`pi-session-integrity/src/paths.mjs#writeJson`（薄包装 kit）、`web-search/src/config.ts#setEnvValue`（内联原子写改走 kit `writeFileAtomic`，保留 0600/失败清理/抛错，lane A） | `pi-plugin-kit`（L0） | 已收口（G5 legacy 已清空） | `atomic-rename` |
| hub 端点解析 + HTTP | **L1 owner：`pi-hub-client/index.mjs`**（仅依赖零依赖 `pi-plugin-kit` 的库：`hubConfigDir` / `normalizeHubHost` / `resolveHubEndpoint` / `authHeaders` / `isLocalEndpoint` / `hubManaged`；lane H 起另含可选 HTTP 传输面 `hubFetchJson` / `hubErrorOf` / `HUB_PATHS`）；3 处薄委托：`pi-agent-handoff/src/providers/hub.ts`（保留 `{url,token,tokenSource}` 形状与 `hubCapability`/`hubSubmit`）、`pi-peer-agent/src/transports/hub.mjs`（保留自己的超时/重试/401 词表与 `HUB_TIMEOUT_MS`/`HUB_MIN_BRIEF_CHARS`/`kindForSource`）、`pi-taskboard/src/boot.mjs`（options 薄适配 + 保留 `port` 字段与 `hubConfigDir`/`normalizeHubHost`/`DEFAULT_HUB_PORT` 导出）；存量独立实现（G5 legacy）：`pi-auto-lease/src/lease.ts`（`resolveLeaseEndpoint` 严格门槛安全阀：`PI_HUB=1` + `PI_HUB_URL` + `PI_HUB_TOKEN` + http(s)，不读 listen.json/不回退 token 文件，有意不并入；从 `pi-auto` 的 `units/lease` 拆出后本阶段仍保留，后续大版本再移除）；注：`pi-hub-status/src/status.ts` 的 `resolveHubTarget` 口径不同（监听面只读展示），有意不合并、不算第二份实现 | `pi-hub-client`（L1，已建库；G5 owner = `pi-hub-client/index.mjs`） | lane B 建库 + 迁 3 处 resolver 薄委托（C33 12 组对拍）；G5 legacy 收紧到仅剩 lease 严格门槛（迁包后路径 `pi-auto-lease/src/lease.ts`，本阶段保留）；lane H 起 HTTP 传输面也在本库（见下行） | `hub-endpoint` |
| hub HTTP 层（handoff `hubSubmit` / peer `hubSpawn` / taskboard `hubRequest`） | **L1 owner：`pi-hub-client/index.mjs`**（可选 HTTP 传输面：`hubFetchJson` / `hubErrorOf` / `HUB_PATHS`；只搬同形搬运：URL 拼接、`authHeaders`/`content-type`、fetch 注入、调用方显式 `timeoutMs` 的 `AbortSignal.timeout`、一次 `res.text()`→JSON 解析、嵌套/扁平错误信封解包；**不设默认超时、不内置重试、不做词表/字段校验分类**）；三消费方薄调用：`pi-agent-handoff/src/providers/hub.ts`（`hubSubmit` 保持无超时 + `HUB_REASON`/`retryable`；`hubCapability` 坏 JSON/404/401 仍判无能力）、`pi-peer-agent/src/transports/hub.mjs`（`hubProbe`/`hubSpawn` 保留 `HUB_TIMEOUT_MS`、掉 `from` 重试、401/404/405 词表与 `kindForSource`）、`pi-taskboard/src/boot.mjs`（`hubRequest` 保留 `{ok,status,data}`、5s/1.5s/60s 调用方超时、未解析端点守卫） | `pi-hub-client`（L1；G5 owner = `pi-hub-client/index.mjs`） | 2026-12-18 capability-converge3 lane H 收口：传输面入库 + 三消费方改薄（行为保持；2 处边界加固已登记：handoff 成功态 `null` JSON 体由抛 TypeError 改为 `hub-bad-response`、错误体空 `code` 由空 reason 改为 `http-<status>`）；G5 `hub-http` legacy 已清空；contract-check C34 对拍覆盖 timeout/非 JSON/401/重试分支 | `hub-http` |
| 在线名册扫描 | **已收敛到 `pi-session-registry/src/registry.mjs`**（`listPresence` / `listLivePresence` 唯一实现 + `readPresence` / 写方扩展；G5 owner）；三消费方（`pi-mailbox/src/presence.mjs` 转出、`pi-wechat-gateway/src/presence.ts` 薄包装调 registry、`pi-peer-agent/src/state.mjs` 转出）均已改接 registry 库；`pi-mailbox/index.ts` 的 `/mailbox` 命令仍直接读 presenceDir 做展示（白名单 C28 已登记）；**`pi-mailbox/src/contract.mjs#selfCheckMailbox` 口径方向**：改走 `pi-session-registry/lib` 的读面（`listPresence`/`readPresence` 或 registry 暴露的校验面），让 presence 解析/必填字段/版本判定只活在 registry 一处（lane B 收口中；若尚未落盘以 `pi-mailbox/src/contract.mjs` 当前代码为准） | `pi-session-registry`（L1，已建：库 + writer 扩展） | 本轮已收口（A 建包 + B 迁三消费方；G5 legacy 已清空）；lane B 继续收口 `selfCheckMailbox` 走 registry | `presence-scan` |
| 来源闸（`takeover/allow.json` 判据） | **L1 owner：`pi-source-gate/index.mjs`**（仅依赖零依赖 `pi-plugin-kit` 的库：`parseAllowDocument`（失败带 `problem` 码，成功精确 `{defaultEnabled, workspaces}`）/ `allowWorkspace(allow, cwdReal)`（调用方负责 realpath）/ `resolveAllowFile`（`PI_SPAWN_ALLOW_FILE` > `PI_TASKBOARD_ALLOW_FILE` > 默认路径）/ `sourceAllowed`（`UNATTENDED_SOURCES` + `explicitAllow`））；3 处薄适配/转出：`pi-peer-agent/src/policy.mjs`（转出并保留既有导出名）、`pi-peer-agent/src/spawn-api.mjs`（`resolveAllowFile` 委托 `pi-source-gate`，`taskboardEnv:false` 保持 peer 旧口径）、`pi-taskboard/src/pump.mjs`（`parseAllowDocument` 剥 `problem`、`workspaceAllowed` 内部 realpath + 失败保留原串、`resolveAllowFile` 保留 `PI_TASKBOARD_ALLOW_FILE` 优先级） | `pi-source-gate`（L1，已建库；G5 owner = `pi-source-gate/index.mjs`） | 本轮 lane B 建库 + 迁 2 处；收尾批迁 `spawn-api.mjs` 的 `resolveAllowFile`（G5 legacy 已清空） | `source-gate` |
| settle 派发仲裁 | `pi-plugin-kit/src/dispatch.mjs`（`claimSettleDispatch`，唯一实现）；派发调用方 `pi-agent-handoff/extensions/parts/events.ts`、`pi-reload-queue/extensions/pi-reload-queue.ts` 经 G4 派发表登记，不算实现 | `pi-plugin-kit`（L0） | 已收口（G4 管派发者 ↔ 表，G5 管唯一实现） | `settle-dispatch` |
| glob→RegExp | 实现：`pi-plugin-kit/src/helpers.mjs`（`globToRegExp`，2026-12-19 lane a 迁入）；薄转出/调用：`pi-file-write-guard/src/glob.ts`（转出 kit，保留 `matchesAnyGlob` 单段锚定）、`pi-project-rules/src/engine.mjs`（`pathGlob` 改 import kit） | `pi-plugin-kit`（L0） | 2026-12-19 lane a 收口（G5 legacy 已清空；`**/` 统一为 `(?:[^/]+/)*`，并归一反斜杠） | `glob-match` |
| sha256 + 规范化 JSON | 实现：`pi-plugin-kit/src/helpers.mjs`（`sha256Hex` / `canonicalJson`，2026-12-19 lane a 迁入）；薄包装/转出：`pi-taskboard/src/core.mjs`（`boardForCwd` 改 `sha256Hex`）、`pi-project-rules/src/engine.mjs`（`sha256`/`canonicalJson` 转出 kit）、`pi-auto-core/src/paths.mjs#cwdTag`（改 `sha256Hex(cwd).slice(0,8)`，导出名保留）；2026-12-19 lane A 另把 7 处内联 `createHash("sha256")`（`pi-agent-handoff/src/brief.ts`、`pi-auto-boot/src/units/boot/index.ts`、`pi-auto/src/units/session/boot-done.ts`、`pi-file-write-guard/src/readstate.ts`、`pi-mailbox/src/delivery/plan.ts`、`pi-peer-agent/src/state.mjs`、`pi-session-integrity/src/paths.mjs`）改走 `sha256Hex`；G5 `hash-canonical-json` pattern 已扩到任意函数/箭头/顶层内联 `createHash("sha256")`（lane C） | `pi-plugin-kit`（L0） | 2026-12-19 lane a 收口（G5 legacy 已清空）；lane A 收敛 7 处内联 + lane C 扩 G5 pattern（回归必红） | `hash-canonical-json` |
| 会话 id（ctx → sessionId） | 实现：`pi-plugin-kit/src/helpers.mjs`（`sessionIdOf`，2026-12-19 lane a 迁入，try/catch 不可用返回 `""`）；薄调用：`pi-project-rules/src/gate.mjs`、`pi-auto-bg/src/index.ts`、`pi-auto-timer/src/index.ts`（auto 调用点保留 `|| "unknown"` 兜底） | `pi-plugin-kit`（L0） | 2026-12-19 lane a 收口（G5 legacy 已清空） | `session-id` |
| 每小时 spawn 计数 | 实现：`pi-plugin-kit/src/helpers.mjs`（`countSpawnsThisHour(records, now)`，2026-12-19 lane a 迁入；跳过 `reused===true`，`at ∈ [now-1h, now]`，坏项防御）；薄包装：`pi-peer-agent/src/state.mjs`（转出 kit）、`pi-taskboard/src/pump.mjs`（保留读 ledger 目录、计数委托 kit） | `pi-plugin-kit`（L0） | 2026-12-19 lane a 收口（G5 legacy 已清空） | `spawn-count` |
| 可复用会话判据 | **L1 owner：`pi-session-registry/src/registry.mjs`**（`pickReusablePeer(peers, { cwd, excludeSessionIds, env })`：空闲 `busy===false`、排除 self/boot/子代理归档/excludeSessionIds、要求非空 sessionId、cwd realpath 精确匹配，返回 `{ pid, sessionId, cwd, labels }`）；薄包装/转出：`pi-peer-agent/src/state.mjs`（纯转出 registry，保留导出名）、`pi-taskboard/src/mailbox.mjs#reusableSessionFor`（只保留 cwd 归一化与空 cwd 拒绝，判据全调 registry；本地 `isSubagentRunSessionFile` 已删，`package.json` 新增 `pi-session-registry` 依赖） | `pi-session-registry`（L1，G5 owner = `pi-session-registry/src/registry.mjs`） | 2026-12-19 lane a 收口（两份判据合并为一份；G5 legacy 已清空） | `reusable-peer` |
| 命令行参数分词 | 实现：`pi-plugin-kit/src/helpers.mjs`（`tokenizeCommandArgs(args)`：quote-aware，正则 `"([^"]*)"|'([^']*)'|(\S+)/g` 逐字沿用旧实现）；薄调用：`pi-taskboard/extensions/pi-taskboard.ts#parseCommandArgs`、`pi-peer-agent/extensions/pi-peer-agent.ts#parseCommandArgs`（flag 解析留原处） | `pi-plugin-kit`（L0） | 2026-12-19 lane a 收口（G5 legacy 已清空） | `cli-tokenize` |
| goal 截断 | 实现：`pi-plugin-kit/src/helpers.mjs`（`clampText(value, max)`：trim 后非空截到 ≤max，否则 `undefined`）；薄委托：`pi-agent-handoff/src/audit-log.ts#clampGoal`（保留上限 `AUDIT_GOAL_MAX_CHARS`=200）、`pi-peer-agent/src/env.mjs#clampGoal`（保留默认 `DEFAULTS.maxGoalChars`） | `pi-plugin-kit`（L0） | 2026-12-19 lane a 收口（G5 legacy 已清空） | `clamp-goal` |
| env 正毫秒解析 | 实现：`pi-plugin-kit/src/helpers.mjs`（`parseEnvPositiveMs(env, key, fallbackMs)`：trim 后 Number 有限且 >0 才用，否则 fallback）；薄委托：`pi-agent-handoff/src/wait.ts#waitTimeoutMs`（`process.env` + `PI_AGENT_HANDOFF_WAIT_MS` + 90s 默认）、`pi-session-integrity/src/commands.mjs#waitTimeoutMs`（传入 env + `PI_SESSION_INTEGRITY_WAIT_MS` + 90s 默认） | `pi-plugin-kit`（L0） | 2026-12-19 lane a 收口（G5 legacy 已清空） | `env-positive-ms` |
| 文件 mtime | 实现：`pi-plugin-kit/src/paths.mjs`（`fileMtimeMs(target)`：statSync mtimeMs，缺失/读不到返回 `undefined` 不抛）；调用方：`pi-session-registry/src/registry.mjs#collectPresenceGarbage`、`pi-mailbox/src/gc.ts`（卫生清理自接 `?? Date.now()`，保持「读不到按现在算」）；`pi-file-write-guard/src/config.ts#configFingerprint`（不再带本地 `fileMtimeMs` 副本，直接 import kit） | `pi-plugin-kit`（L0） | 2026-12-20 lane u 收口（三份本地 statSync mtime 副本合一；G5 legacy 已清空） | `file-mtime` |
| 老件退休审计去重 | 实现：`pi-auto-core/src/paths.mjs#auditLegacyOnce(pid, kind, ids, detail)`（按批指纹 `pid:kind:排序 ids` 只落一条 `audit`）；调用方：`pi-auto-timer/src/store.ts#retireLegacyTimers`、`pi-auto-bg/src/store.ts#retireLegacyBgJobs`（删各自本地 `legacyAudited` Set 与函数，行为保持） | `pi-auto-core`（L1） | 2026-12-20 lane u 收口（timer/bg 两份逐字副本合一；G5 legacy 已清空） | `audit-once` |
| 等待件条目归属 | 实现：`pi-auto-core/src/waiting.mjs#isOwnWaitingEntry(entry, sessionId)`（`origin==="shared"` 或非空且相等的 `sessionId`；缺/空 `sessionId` 的 v1 条目不算）+ 同文件等待箱读写助手（`writeWaitingForSession`/`removeWaitingForSession`/`readWaitingEntriesForSession`/`pruneWaiting`，双轨 `waiting/<pid>.json` + `waiting/by-session/<sessionId>.json`）；调用方：`pi-auto-core/contract.mjs#describeSession`、`pi-auto-timer/src/store.ts#isOwnTimer`、`pi-auto-bg/src/store.ts#isOwnJob`（薄委托，保留导出名）、`pi-mailbox`（`bin/mailbox-send` + `src/delivery/pending.ts`）、`pi-taskboard`（`src/core/notify.mjs` + `src/core/tx.mjs`） | `pi-auto-core`（L1） | 2026-12-20 lane u 收口（contract/timer/bg 三份判据合一；G5 legacy 已清空）；同日 keepalive-align-r2 P-1 加双轨等待箱写/读/prune 助手（仍由 `src/waiting.mjs` 唯一实现） | `waiting-owner` |
| auto 状态根解析 | 实现：`pi-auto-core/src/paths.mjs#autoRoot(opts)`（`PI_AUTO_AGENT_STATE` 优先，否则 `opts.agentDir || agentDir(opts.env)` + `/state/auto`，无参走 `process.env`）；薄委托：`pi-auto-core/contract.mjs#autoRoot(opts)`、`pi-auto-core/src/waiting.mjs#waitingRoot(opts)` | `pi-auto-core`（L1；G2 状态根唯一写方仍按子目录四写方） | 2026-12-20 lane u 收口（contract/waiting 两份 opts 副本合一；`pi-auto/src/contract.mjs` 按原 ABI 转出） | `auto-root` |
| 等待件扩展会话 scope/receiving | 实现：`pi-auto-core/src/state.mjs#createSessionScope(fallback)`（`selfScope()` 读 `session-<pid>.json`，缺省 fallback/`unknown`；`receiving()` 读 `keepAlive===true`，无状态 fail-open `true`）；调用方：`pi-auto-timer/extensions/pi-auto-timer.ts`、`pi-auto-bg/extensions/pi-auto-bg.ts`（解构注入，实例内 `session_start` 更新 fallback） | `pi-auto-core`（L1） | 2026-12-20 lane u 收口（timer/bg 扩展两份内联副本合一；G5 legacy 已清空） | `session-scope` |
| 共享 waker wake 入口 | 实现：`pi-auto-core/src/ports.mjs#createSharedWake(ownWaker)`（优先槽上共享 waker，否则 ownWaker）；调用方：`pi-auto-boot/extensions/pi-auto-boot.ts`、`pi-auto-timer/extensions/pi-auto-timer.ts`、`pi-auto-bg/extensions/pi-auto-bg.ts`（`const wake = createSharedWake(ownWaker)`，行为保持） | `pi-auto-core`（L1） | 2026-12-20 lane u 收口（三个扩展相同的 wake lambda 合一；G5 legacy 已清空） | `shared-wake` |
| 路径/家目录/JSON 状态 IO | **L0 owner：`pi-plugin-kit/src/paths.mjs`**（`agentDir` / `homeDir` / `expandHome` / `canonPath` / `readJson`）、`pi-plugin-kit/src/atomic.mjs`（`writeJsonAtomic`）、`pi-plugin-kit/src/time.mjs`（`localDate` / `shellQuote`）；薄包装/转出：`pi-taskboard/src/paths.mjs`（`expandHome` 转出 kit）、`pi-taskboard/src/pointer.mjs#resolvePointerFile`（默认根走 kit `agentDir(env)`，lane I）、`pi-wechat-gateway/src/status.ts` / `src/main.ts`（`readJson` 走 kit；status 侧失败返回 null）、`pi-plugins-ecosystem/src/settings.mjs`（`agentDir` 委托 kit `agentDir`+`expandHome`，保留 override 优先级；`resolveSource` 的 `~` 展开走 kit `expandHome(source, env)`，lane I）、`pi-session-registry/src/registry.mjs`（`registryRoot` 唯一 owner，`expandHome` 走 kit，2026-12-18 D2；`canonPath` 薄委托 kit `canonPath`）、`pi-taskboard/src/mailbox.mjs`（`reusableSessionFor` 直接用 kit `canonPath`，2026-12-18 mailbox 评估）、`pi-mailbox/src/paths.mjs`（`mailboxRoot` 薄包装转出 `registryRoot` 保留 deprecation 警告；`expandHomeTilde` 转出 kit）、`pi-mailbox/src/attachments.ts#uploadsDirs`（HOME 走 kit `expandHome("~", env)`（等价内部 `homeDir(env)`），删 `node:os` import，lane I）、`web-search/src/config.ts#loadConfig`（删内联 `readJsonFile`，走 kit `readJson`；`invalidConfigFiles` 保留坏 JSON 报 78，lane I）、`pi-hub-client/index.mjs`（`readJson` 走 kit）、`pi-source-gate/index.mjs`（`homeDir`/`agentDir`/`expandHome` 删本地副本改 import kit）、`pi-auto-core/contract.mjs`（`agentDirOf`/`autoRoot`/`readJson`/`procStartOf` 委托 kit；`pi-auto/src/contract.mjs` 按原 ABI 转出）；`pi-hub-status/extensions/pi-hub-status.ts`（`configDir` 已改走 `pi-hub-client#hubConfigDir`，2026-12-18 用户点名合并，G5 legacy 清空） | `pi-plugin-kit`（L0；D2 名册根唯一 owner = `pi-session-registry/src/registry.mjs#registryRoot`） | 2026-12-18 capability-converge2 lane A/B1/B2/C 收口 + capability-converge3 lane I 收口 5 处内联存量 + mailbox 评估（`expandHome` 重载/env 透传、`canonPath` 下沉 kit、hub-status `configDir` 改走 `pi-hub-client#hubConfigDir`）；G5 `path-json-io` pattern 已扩到内联写法，legacy 已清空 | `path-json-io` |
| bash 变异面检测与档位 | **L1 owner：`pi-bash-guard/index.mjs`**（零 runtime 依赖纯库：`BASH_MUTATION_KINDS` / `DANGER_ORDER` / `defaultTmpDirs` / `maskQuoted` / `detectBashMutations` / `detectBashMutation` / `bashMutationReason` + `BASH_FACE_ENV` / `DEFAULT_BASH_KINDS` / `bashFaceModeFromEnv` / `resolveBashFaceMode` / `resolveBashKindMode` / `evaluateBashFace`；无扩展、无 `pi.extensions`、不进 `settings.packages`）；唯一消费方：`pi-file-write-guard/extensions/write-guard.ts`（唯一 `tool_call` / `tool_result` 守门链；`src/config.ts` 用其 `BASH_MUTATION_KINDS` / `DEFAULT_BASH_KINDS` / 类型，原 `src/bashgate.ts` / `src/bashface.ts` 已删，零第二份实现或默认表） | `pi-bash-guard`（L1，已建库） | 2026-12-19 候选 5 收口：bash 变异面判据从 write-guard 拆为 L1 库（纯搬运，行为逐字保持；env `off` 压过配置 / `dd_of`·`truncate` 硬拦 / `sed` 首拦后 `warn_after_block` 断言全保留；用例 28） | —（未机检） |
| 来源标签/合批 | `pi-plugin-kit/src/merge-tag.mjs`（`notifyTag` / `parseNotifyTag` / `tagMessage` / `mergeBatch`） | `pi-plugin-kit`（L0） | 已收口；本轮未纳入 G5 pattern | —（未机检） |
| 进程身份/托管判据 | `pi-plugin-kit/src/identity.mjs`（`inChildProcess` / `bootMarker` / `sessionIdentity` / `deliverAsOf`） | `pi-plugin-kit`（L0） | 已收口；本轮未纳入 G5 pattern | —（未机检） |

## 4. G5 机检口径（与 `tools/boundary-gates.mjs` 对齐）

- **扫描范围**：只扫根 `package.json` 的 `workspaces` 目录，沿用 `walk()` / `stripComments()` / `SKIP_DIRS`
  （跳过 `test/`、`node_modules/`、`.pi/`、`archive/`、`dist/`、`coverage/`）。
- **排除项**：`*.d.ts` / `*.d.mts` / `*.d.cts` 是类型声明不是实现；`tests/contracts/contract-check.mjs` 是跨仓契约
  验证器（命中来自字符串/断言），不是第二份实现，放入 `G5_EXCLUDE_FILES`。
- **pattern 口径**：按实现体写（函数定义 + 体内关键动作），不按函数名或调用点写；这样改薄为 `export { … } from
  "pi-plugin-kit"` 后不再命中，`legacy` 可以随迁移收紧。
- **失败格式**：每个命中一行 `FAIL G5:<id> <file> ...`，汇总行
  `G5 capabilities=<n> violations=<m> root=<...>`，退出码 0/1；根缺 `package.json` 时诚实 SKIP（77）。
- **阴性控制**：`legs/a2-g5-negative.sh`（临时 root 注入 `pi-auto/x.ts` 的 `sendUserMessage` 必红；`settle-dispatch` 的 owner
  `pi-plugin-kit/src/dispatch.mjs` 命中必绿）；`path-json-io` 用 `git show 1112981:<file>` 的旧实现注入临时 root（auto contract /
  hub-client / source-gate / registry / mailbox paths+log+contract / taskboard paths / ecosystem settings）必红，当前仓 PASS。
  `path-json-io` pattern 按函数体动作判（`expandHome*` 的 `~/` 展开、`agentDir*` 的 `PI_CODING_AGENT_DIR`、`homeDir` 的
  `HOME`/`os.homedir`、`readJson` 的 `JSON.parse`、`mailboxRoot`/`registryRoot` 旧 `os.homedir` 拼路径），薄转出/薄包装不命中。
  2026-12-18 lane I 把 pattern 扩到内联写法（非 `agentDir*` 函数/表达式读 `PI_CODING_AGENT_DIR` 回退 `HOME`/`.pi`、
  env 变量 `?.trim() || os.homedir()`、非 `expandHome*` 函数内 `.startsWith("~")` 拼家目录、`readJson*` 函数内 `JSON.parse`），
  由 lane I 的 `i1-inline.sh` 做阴/阳控制：临时 root 注入 5 种旧内联实现必红（`FAIL G5:path-json-io <file>`），
  薄包装/薄转出/kit owner 必绿，当前仓 `violations=0`；`canonPath`/`canonCwd` 自拼 realpath+expandHome 也纳入 pattern（薄委托 kit 不命中）。
- **`message-inject`（2026-12-18 session-inject lane A/B）**：L1 owner = `pi-session-inject/src/inject.mjs`；
  B 批次已把 5 个消费点迁成薄调用点，G5 legacy 已清空。
  `reusable-peer` / `cli-tokenize` / `clamp-goal` / `env-positive-ms`（2026-12-19 l2-sink2）：`legs/a2-negative.sh` 把 `git show HEAD:<file>`
  的旧实现注入临时 root（peer-agent state/extensions/env、taskboard mailbox/extension、handoff audit-log/wait、
  session-integrity commands）必 rc=1 且逐条命中 4 个 capability，当前仓 PASS。
  `pi-session-registry` 的 presence 写方归属已裁定并落地：写方（writer 扩展）与名册库同归 `pi-session-registry`；
  `presence-scan` 的 G5 owner = `pi-session-registry/src/registry.mjs`，legacy 已清空（2026-12-18 收口）。
- **`hash-canonical-json`（2026-12-19 lane C）**：pattern 新增任意函数/箭头/顶层内联 `createHash("sha256")` 形态
  （不限定函数名 `sha256*`/`cwdTag`），使绕过 kit `sha256Hex` 的第二份实现必红；owner 仍为 `pi-plugin-kit/src/helpers.mjs`，
  测试/声明/`tests/contracts/contract-check.mjs` 与 `scripts/`、`tools/` 不在 G5 扫描范围。lane A 已把 7 处内联改走 kit，当前仓 `violations=0`。
- **2026-12-20 lane u 新增 6 项能力棘轮**：`file-mtime`（owner `pi-plugin-kit/src/paths.mjs`）、`audit-once` / `auto-root`（owner `pi-auto-core/src/paths.mjs`）、`waiting-owner`（owner `pi-auto-core/src/waiting.mjs`）、`session-scope`（owner `pi-auto-core/src/state.mjs`）、`shared-wake`（owner `pi-auto-core/src/ports.mjs`）；按实现体判（`statSync(...).mtimeMs` / `[...ids].sort()`+`audit` / `origin === "shared"` / `PI_AUTO_AGENT_STATE`+`state,auto` / `selfScope` 内 `readState(process.pid)` / `getSharedWaker() ?? ownWaker`），薄委托/薄包装不命中。阴性控制 `legs/u2-negative.sh` 把 `git show HEAD:<file>` 的旧实现注入临时 root 必 rc=1 且逐条命中 6 个 id，当前仓 `G5 capabilities=27 violations=0`。

## 5. 稳健性待办（2026-12-18 用户口径）

### 已收口（2026-12-18 capability-converge2）

原「稳健性待办」的原子写语义差异 / 日志轮转参数位次 / pid/proc 判活口径 / G5 未覆盖原子写，已在本批按 D1
（允许 L1 与契约出口依赖零依赖 `pi-plugin-kit`）全部收口，不再登记 legacy：

- 原子写：`pi-mailbox/src/contract.mjs#atomicWriteJson`、`pi-session-registry/src/registry.mjs#writePresenceJsonAtomic`、
  `web-search/src/config.ts#setEnvValue` 全部委托 kit `writeJsonAtomic` / `writeFileAtomic`（各自选项显式传入，语义保持）。
- 日志轮转 / 审计：`pi-mailbox/src/log.mjs#rotateLog` / `logLine` 委托 kit `rotateLogUnique` / `appendAuditLine`。
- pid/proc 判活：`pi-session-registry/src/registry.mjs#pidAlive` / `readProcStart` 薄包装 kit。
- 路径/家目录/JSON 读取：本批**具名 helper / 转出点**已收口到 kit 或 D2 名册根 owner（G5 新增 `path-json-io`，legacy 已清空；完整清单见能力表）。
- **2026-12-18 capability-converge3 lane I + mailbox 评估**：5 处内联存量全部收口（G5 `path-json-io` legacy 已清空）：
  - `pi-taskboard/src/pointer.mjs#resolvePointerFile`：内联 agentDir 改走 kit `agentDir(env)`。**行为变更（显式登记）**：`PI_CODING_AGENT_DIR` 现按 kit 口径 trim 后非空才用；未设时按传入 `env.HOME` trim 后回退，再退 `os.homedir()`（旧实现不 trim、回退读 `process.env.HOME` 且缺失时退 `"/"`）。`pi-taskboard/test/pointer-resolve.test.mjs` 锁定。
  - `pi-mailbox/src/attachments.ts#uploadsDirs`：内联 `env.HOME?.trim() || os.homedir()` 改走 kit `expandHome("~", env)`（与 kit 内部 `homeDir(env)` 共用实现；`homeDir` 未导出），删 `node:os` import；语义保持（HOME trim 后优先，否则系统家目录），`attachments.test.mjs` 新用例锁定。
  - `pi-plugins-ecosystem/src/settings.mjs#resolveSource`：内联 `~` 展开改走 kit `expandHome(source, env)` 并把 `env` 从 `installedPackages` 透传下来。**行为变更（显式登记）**：旧 `startsWith("~")` 会把 `~user` 当作 `~` 展开到当前家目录；现遵循 kit `expandHome` 只认裸 `~` 与 `~/…`，`~user/pkg` 原样按相对 `baseDir` 解析；`~`/`~/…` 现也遵循 `env.HOME` 优先。`settings.test.mjs` 新用例锁定。
  - `web-search/src/config.ts#loadConfig`：删内联 `readJsonFile`，改走 kit `readJson`；语义等价（文件缺失/空文件/坏 JSON 均返回 `undefined`），`invalidConfigFiles` 与 CLI 坏 JSON 报 78 的判据保留。`project-config-trust.test.mjs` 新用例锁定坏配置不崩 + 坏文件上报。
  - `pi-hub-status/extensions/pi-hub-status.ts#configDir`：2026-12-18 用户点名后**已合并**：删内联 configDir，改走 `pi-hub-client#hubConfigDir`（新增 `dependencies.pi-hub-client 0.1.1`，catalog requires 同步）；`os.homedir()` 回退改为 `hubConfigDir` 的 `env.HOME` 优先口径（行为登记：传入自定义 env.HOME 时按新口径，正常进程两者相同），`command.test.mjs` 新用例锁定 env.HOME 路径；G5 `path-json-io` legacy 清空。
  - **同批 API 收敛（mailbox 评估）**：kit `expandHome` 加 JSDoc `@overload`（string 入参返回 string，零行为变化，清掉 TS 侧 cast）；`pi-mailbox/src/paths.mjs#expandHomeTilde(p, env?)` 透传 env，`attachments.ts#uploadsDirs` 的 `PI_HUB_UPLOAD_DIR` 分支与双根分支配对（此前临时 HOME 下两分支口径不一致）；`pi-taskboard/src/mailbox.mjs#reusableSessionFor` 接 env 并由 `pump.mjs` 透传；`canonPath`/`canonCwd` 同构两份下沉 kit `canonPath(p, env?)`，registry `canonPath` 改薄委托、taskboard `canonCwd` 删除直接用 kit。均有用例锁定（mailbox 143→144、taskboard 105→106、kit 用例 63→64）。

### 延后项（本批只记录，不做）

| 待办 | 现状 | 规划/记录 |
|---|---|---|
| **hub HTTP 层**（handoff `hubSubmit` / peer `hubSpawn` / taskboard `hubRequest` 3 份独立 HTTP 实现） | **2026-12-18 capability-converge3 lane H 已收口**：传输机制收敛到 `pi-hub-client#hubFetchJson`/`hubErrorOf`/`HUB_PATHS`，失败语义与字段校验仍留各调用方；`hub-endpoint` legacy 仅保留 lease 严格门槛安全阀（路径 `pi-auto-lease/src/lease.ts`），G5 `hub-http` legacy 清空；`contract-check` C34 对拍 timeout/非 JSON/401/重试分支 | 已实施方案见 `HUB-HTTP.md`（capability-converge3 计划记录）|

注：`pi-hub-status/src/status.ts#resolveHubTarget`（监听面只读展示）与 `pi-auto-lease/src/lease.ts#resolveLeaseEndpoint`
（严格门槛安全阀）按 `HUB-HTTP.md` 明确不并入 hub HTTP 合并。
