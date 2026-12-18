# CAPABILITIES —— 能力归属口径与现状清单（2026-12-18）

**状态**：active｜**对应计划**：capability-ownership（2026-12-18，内部记录）
**机器检查**：`node tools/boundary-gates.mjs g5`（已接入 `tools/verify.sh`），判据与白名单真源在同文件 `CAPABILITIES` 常量；
本文是**人读视图**，两边 id 必须一一对应，改实现/迁文件时同改。

## 1. 分层口径（本轮锁定）

- **L0 基元（函数，归 `pi-plugin-kit`）**：原子写/状态 IO、日志轮转、审计落盘、路径解析、pid/proc 判活、
  时长解析、定时句柄、来源标签/合批、settle 派发仲裁。
  `pi-plugin-kit` 只导出纯函数/纯数据，零宿主 import，几乎零状态（唯一例外是 `claimSettleDispatch` 的
  `globalThis` 仲裁槽，理由见 kit 源码注释）。
- **L1 toolkit（库，目标包）**：
  - `pi-session-inject`：向会话注入消息的唯一实现（`sendUserMessage` 的唯一调用面）；**本轮已建库（零依赖纯库，L1）**：
    `src/inject.mjs`（`normalizeInjectOptions` / `injectUserMessage` / `tryInjectUserMessage` / `injectCommand` /
    `isStaleContextError`；G5 `message-inject` owner）+ 手写 `src/inject.d.mts`；无扩展、不进 `settings.packages`。
  - `pi-session-registry`：判活/名册/项目会话枚举的唯一实现；**本轮已实现（库 + writer 扩展）**：
    `src/registry.mjs`（零依赖库，G5 `presence-scan` owner）+ `extensions/pi-session-registry.ts`（每实例写名册/心跳/
    token 校验删除/GC 自愈；写方已从 pi-mailbox 收敛到这里，磁盘布局 `<mailboxRoot>/presence/<pid>.json` 保持兼容）。
  - `pi-hub-client`：hub 端点解析（resolver 家族 + 鉴权头）的唯一实现；**本轮已建库（零依赖纯库，L1）**：
    `index.mjs`（`hubConfigDir` / `normalizeHubHost` / `resolveHubEndpoint` / `authHeaders` / `isLocalEndpoint` /
    `hubManaged`；G5 `hub-endpoint` owner）+ 手写 `index.d.mts`；HTTP 层暂留原包，无扩展、不进 `settings.packages`。
  - `pi-source-gate`：`takeover/allow.json` 判据的唯一实现；**本轮已建库（零依赖纯库，L1）**：
    `index.mjs`（`SOURCE_GATE_API_VERSION` / `parseAllowDocument` / `allowWorkspace` / `resolveAllowFile` / `sourceAllowed` + `UNATTENDED_SOURCES`；
    G5 `source-gate` owner）+ 手写 `index.d.mts`；无扩展、不进 `settings.packages`。
- **L2 插件 = 只留编排**：`auto` / `handoff` / `mailbox` / `peer-agent` / `taskboard` / `reload-queue` /
  `undo` / `file-write-guard` / `session-integrity` / `context-meter` / `web-search`；
  负责「何时、对谁、做什么」，不再各自实现 L0/L1 的能力体。
- **L3 服务/CLI**：`wechat-gateway`、`taskboard CLI`、`mailbox-send`。

## 2. 归属规则（四条）

1. **一个行为只有一个定义文件**：同一能力出现第二份实现即违反本口径；存量未迁文件登记为 G5 的 `legacy`
   （待迁清单），棘轮只许收紧不许扩大。
2. **插件之间不 import 对方实现，只 import toolkit**（`pi-plugin-kit` 以及建成后的 L1 工具包）。
3. **toolkit 只导出函数，不注册工具/命令/事件**（已裁定：`pi-session-registry` 的 writer 扩展单独放 `extensions/`，
   库面 `pi-session-registry/lib` 仍只导出函数；写方归 `pi-session-registry`）。
4. **跨进程边界（文件/CLI/HTTP）才允许契约 + 版本对拍**；包内/进程内共享一律走 import，不再用第二份实现
   加「行为对拍」代替收敛。

## 3. 能力归属表

> 「现状实现」按 2026-12-18 实测 `grep` 填写；`pi-plugin-kit/index.mjs` 是 L0 目标 owner 时即当前唯一 owner。
> `legacy` 文件与 `tools/boundary-gates.mjs` 的 `CAPABILITIES[*].legacy` 保持一致（G5 白名单）。

| 能力 | 现状实现（实测 file 列表） | 目标唯一 owner | 本轮动作/后续批次 | G5 capability id |
|---|---|---|---|---|
| 消息注入 | **L1 owner：`pi-session-inject/src/inject.mjs`**（零依赖库：`normalizeInjectOptions` / `injectUserMessage` / `tryInjectUserMessage` / `injectCommand` / `isStaleContextError`）；5 处薄调用点：`pi-auto/extensions/pi-auto.ts`、`pi-agent-handoff/extensions/pi-agent-handoff.ts`、`pi-mailbox/index.ts`（`src/delivery.ts` 的 `isStaleCtx` 转出调用 `isStaleContextError`）、`pi-reload-queue/extensions/pi-reload-queue.ts`、`pi-undo/extensions/undo.ts`（G5 legacy 已清空；`pi-mailbox/bin/contract-check.mjs` 仅是契约字符串断言，G5 排除） | `pi-session-inject`（L1，已建库；G5 owner = `pi-session-inject/src/inject.mjs`） | 本轮 A 建库 + B 迁 5 处薄调用点（legacy 已清空）；S 收口 | `message-inject` |
| 审计落盘 | 实现：`pi-plugin-kit/index.mjs`（`appendAuditLine`，本轮 B 批次已迁入）；薄包装/调用方：`pi-auto/src/kit/paths.ts`、`pi-agent-handoff/src/audit-log.ts`、`pi-peer-agent/src/state.mjs`、`pi-reload-queue/extensions/pi-reload-queue.ts`（对外签名/JSONL 字段不变）；`pi-wechat-gateway/src/gateway.ts`（`realDeps.log` 调 `appendAuditLine(logFile, { kind, ...fields }, { maxBytes: Number.MAX_SAFE_INTEGER })`，保持不轮转与 `{ts, kind, ...fields}` 字段序，2026-12-18 lane A 迁入）；存量同形实现（G5 legacy）：`pi-mailbox/src/log.mjs` | `pi-plugin-kit`（L0） | 本轮 B 收敛 4 处包装、A 迁 wechat（legacy 收紧）；仅 mailbox 仍登记 legacy（见「稳健性待办」） | `audit-log` |
| 日志轮转 | `pi-plugin-kit/index.mjs`（`rotateLog` / `rotateLogUnique`）；`pi-mailbox/src/log.mjs`（独立 `rotateLog`，参数位次与 kit 不同） | `pi-plugin-kit`（L0） | 本轮加 G5；mailbox 契约出口重叠诚实记入「稳健性待办」（不再宣称为永久例外） | `log-rotate` |
| pid/proc 判活 | `pi-plugin-kit/index.mjs`（`pidAlive` / `procStart`）；存量独立实现（G5 legacy）：`pi-session-registry/src/registry.mjs`（名册零依赖库自带 `pidAlive`/`readProcStart`，2026-12-18）；`pi-mailbox/src/presence.mjs` 已纯转出 registry，不再含实现体（G5 legacy 已于 2026-12-18 lane A 收紧） | `pi-plugin-kit`（L0） | 本轮加 G5；registry 保持 `./lib` 零 kit（传递面），口径记入「稳健性待办」 | `pid-alive` |
| 时长解析 | 实现：`pi-plugin-kit/index.mjs`（`parseAfter` 宽松口径 + `parseDurationMs` 严格窄口径，2026-12-18 lane D 迁入）；`pi-auto/src/kit/duration.ts`（已改薄转出）；`pi-taskboard/src/boot.mjs`（`parseDurationMs` 已改薄转出 kit，保留既有导出名） | `pi-plugin-kit`（L0） | 本轮 B 收敛 parseAfter + lane D 收敛 parseDurationMs（G5 legacy 已清空） | `duration-parse` |
| 定时句柄 | 实现：`pi-plugin-kit/index.mjs`（`once` / `every` / `cancel` / `unref` / `guard`，本轮 B 迁入）；`pi-auto/src/kit/schedule.ts`（已改薄转出，`guard` 只注入审计 onError） | `pi-plugin-kit`（L0） | 本轮 B 收敛；G5 legacy 已清空 | `schedule-handles` |
| 原子写（原子替换） | `pi-plugin-kit/index.mjs`（`writeJsonAtomic` + 文本版 `writeFileAtomic`，2026-12-18 lane D 迁入）；`pi-mailbox/src/contract.mjs`（`atomicWriteJson`）；`pi-taskboard/src/pointer.mjs`（`writeAtomic` 已改薄包装调 kit `writeFileAtomic`，显式传 0644/0700）；`pi-session-integrity/src/paths.mjs`（`writeJson` 已是薄包装调 kit）；另有未入 G5 pattern 的 `pi-session-registry/src/registry.mjs#writePresenceJsonAtomic`、`web-search/config.ts` 内联原子写 | `pi-plugin-kit`（L0） | 本轮加 G5；mailbox/registry/web-search 重叠仍记入「稳健性待办」（mailbox 契约条目保留在 legacy），lane D 已迁 taskboard pointer | `atomic-rename` |
| hub 端点解析 + HTTP | **L1 owner：`pi-hub-client/index.mjs`**（零依赖库：`hubConfigDir` / `normalizeHubHost` / `resolveHubEndpoint` / `authHeaders` / `isLocalEndpoint` / `hubManaged`；只搬 resolver 家族，**不搬 HTTP 层**）；3 处薄委托：`pi-agent-handoff/src/providers/hub.ts`（保留 `{url,token,tokenSource}` 形状与 `hubCapability`/`hubSubmit`）、`pi-peer-agent/src/transports/hub.mjs`（保留自己的超时/重试/401 词表与 `HUB_TIMEOUT_MS`/`HUB_MIN_BRIEF_CHARS`/`kindForSource`）、`pi-taskboard/src/boot.mjs`（options 薄适配 + 保留 `port` 字段与 `hubConfigDir`/`normalizeHubHost`/`DEFAULT_HUB_PORT` 导出，`hubRequest` 仍留原文件）；存量独立实现（G5 legacy）：`pi-auto/src/units/lease/index.ts`（`resolveLeaseEndpoint` 严格门槛安全阀：`PI_HUB=1` + `PI_HUB_URL` + `PI_HUB_TOKEN` + http(s)，不读 listen.json/不回退 token 文件，有意不并入）；注：`pi-hub-status/src/status.ts` 的 `resolveHubTarget` 口径不同（监听面只读展示），有意不合并、不算第二份实现 | `pi-hub-client`（L1，已建库；G5 owner = `pi-hub-client/index.mjs`） | 本轮 lane B 建库 + 迁 3 处薄委托（行为以 contract-check C33 12 组对拍为准）；G5 legacy 收紧到仅剩 lease 严格门槛 | `hub-endpoint` |
| 在线名册扫描 | **已收敛到 `pi-session-registry/src/registry.mjs`**（`listPresence` / `listLivePresence` 唯一实现 + `readPresence` / 写方扩展；G5 owner）；三消费方（`pi-mailbox/src/presence.mjs` 转出、`pi-wechat-gateway/src/presence.ts` 薄包装调 registry、`pi-peer-agent/src/state.mjs` 转出）均已改接 registry 库；`pi-mailbox/index.ts` 的 `/mailbox` 命令仍直接读 presenceDir 做展示（白名单 C28 已登记） | `pi-session-registry`（L1，已建：库 + writer 扩展） | 本轮已收口（A 建包 + B 迁三消费方；G5 legacy 已清空） | `presence-scan` |
| 来源闸（`takeover/allow.json` 判据） | **L1 owner：`pi-source-gate/index.mjs`**（零依赖库：`parseAllowDocument`（失败带 `problem` 码，成功精确 `{defaultEnabled, workspaces}`）/ `allowWorkspace(allow, cwdReal)`（调用方负责 realpath）/ `resolveAllowFile`（`PI_SPAWN_ALLOW_FILE` > `PI_TASKBOARD_ALLOW_FILE` > 默认路径）/ `sourceAllowed`（`UNATTENDED_SOURCES` + `explicitAllow`））；3 处薄适配/转出：`pi-peer-agent/src/policy.mjs`（转出并保留既有导出名）、`pi-peer-agent/src/spawn-api.mjs`（`resolveAllowFile` 委托 `pi-source-gate`，`taskboardEnv:false` 保持 peer 旧口径）、`pi-taskboard/src/pump.mjs`（`parseAllowDocument` 剥 `problem`、`workspaceAllowed` 内部 realpath + 失败保留原串、`resolveAllowFile` 保留 `PI_TASKBOARD_ALLOW_FILE` 优先级） | `pi-source-gate`（L1，已建库；G5 owner = `pi-source-gate/index.mjs`） | 本轮 lane C 建库 + 迁 2 处；收尾批迁 `spawn-api.mjs` 的 `resolveAllowFile`（G5 legacy 已清空） | `source-gate` |
| settle 派发仲裁 | `pi-plugin-kit/index.mjs`（`claimSettleDispatch`，唯一实现）；派发调用方 `pi-agent-handoff/extensions/pi-agent-handoff.ts`、`pi-reload-queue/extensions/pi-reload-queue.ts` 经 G4 派发表登记，不算实现 | `pi-plugin-kit`（L0） | 已收口（G4 管派发者 ↔ 表，G5 管唯一实现） | `settle-dispatch` |
| 路径/家目录/JSON 状态 IO | `pi-plugin-kit/index.mjs`（`agentDir` / `expandHome` / `readJson` / `writeJsonAtomic` / `localDate` / `shellQuote`） | `pi-plugin-kit`（L0） | 已收口；本轮未纳入 G5 pattern | —（未机检） |
| 来源标签/合批 | `pi-plugin-kit/index.mjs`（`notifyTag` / `parseNotifyTag` / `tagMessage` / `mergeBatch`） | `pi-plugin-kit`（L0） | 已收口；本轮未纳入 G5 pattern | —（未机检） |
| 进程身份/托管判据 | `pi-plugin-kit/index.mjs`（`inChildProcess` / `bootMarker` / `sessionIdentity` / `deliverAsOf`） | `pi-plugin-kit`（L0） | 已收口；本轮未纳入 G5 pattern | —（未机检） |

## 4. G5 机检口径（与 `tools/boundary-gates.mjs` 对齐）

- **扫描范围**：只扫根 `package.json` 的 `workspaces` 目录，沿用 `walk()` / `stripComments()` / `SKIP_DIRS`
  （跳过 `test/`、`node_modules/`、`.pi/`、`archive/`、`dist/`、`coverage/`）。
- **排除项**：`*.d.ts` / `*.d.mts` / `*.d.cts` 是类型声明不是实现；`pi-mailbox/bin/contract-check.mjs` 是跨仓契约
  验证器（命中来自字符串/断言），不是第二份实现，放入 `G5_EXCLUDE_FILES`。
- **pattern 口径**：按实现体写（函数定义 + 体内关键动作），不按函数名或调用点写；这样改薄为 `export { … } from
  "pi-plugin-kit"` 后不再命中，`legacy` 可以随迁移收紧。
- **失败格式**：每个命中一行 `FAIL G5:<id> <file> ...`，汇总行
  `G5 capabilities=<n> violations=<m> root=<...>`，退出码 0/1；根缺 `package.json` 时诚实 SKIP（77）。
- **阴性控制**：`legs/a2-g5-negative.sh`（临时 root 注入 `pi-auto/x.ts` 的 `sendUserMessage` 必红；`settle-dispatch` 的 owner
  `pi-plugin-kit/index.mjs` 命中必绿）。
- **`message-inject`（2026-12-18 session-inject lane A/B）**：L1 owner = `pi-session-inject/src/inject.mjs`；
  B 批次已把 5 个消费点迁成薄调用点，G5 legacy 已清空。
  `pi-session-registry` 的 presence 写方归属已裁定并落地：写方（writer 扩展）与名册库同归 `pi-session-registry`；
  `presence-scan` 的 G5 owner = `pi-session-registry/src/registry.mjs`，legacy 已清空（2026-12-18 收口）。

## 5. 稳健性待办（2026-12-18 用户口径）

以下重叠**不**定为「永久例外」，也**不**用对拍门兜底；诚实标记为待办，优先做功能服务重构（新 L1/服务包），
旧实现暂留但在日后设计新接口/新包时留出可替换的实现接口（如可注入的 atomic write / log rotate），
待机会收口：

| 待办 | 重叠人 | 备注 |
|---|---|---|
| 原子写语义差异（单行/0o600/fsync/throw vs pretty/umask/无 fsync/返回 boolean） | `pi-mailbox/src/contract.mjs#atomicWriteJson`、`pi-session-registry/src/registry.mjs#writePresenceJsonAtomic`、`web-search/config.ts` 内联 | 不宣称为例外；待日后接口化再分场景收口 |
| 日志轮转参数位次/保留期差异 | `pi-mailbox/src/log.mjs#rotateLog`（第 3 参 `now`）vs kit `rotateLogUnique`（第 3 参 `keepMs`） | 同日实现；不做「改名转出」 |
| pid/proc 判活口径差异（EACCES / 无 /proc 回退 / start 参数） | `pi-session-registry/src/registry.mjs#pidAlive`/`readProcStart` vs kit | registry `./lib` 保持零 kit（传递纯 Node 出口），待接口化 |
| G5 未覆盖的第三/第四份原子写 | `writePresenceJsonAtomic`、`web-search/config.ts` | 补 pattern 前不得偷偷加进 legacy（会扩大棘轮） |
