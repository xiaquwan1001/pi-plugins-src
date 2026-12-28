# pi-session-registry

**在线会话名册（presence）的运行时写方 + pi 同项目 peer 判据**：纯名册契约（根/路径、字段与版本、心跳、pid/procStart 判活、labels、GC 判据、原子写、读面）已抽到零依赖的 `pi-presence-contract`（2026-12-27）；本包转出该契约面，只保留 pi 会话语义的 peer 判据，另导出 writer 扩展实现 `pi-session-registry/extension`（writer 侧的 stale ctx 判据复用 `pi-session-inject#isStaleContextError`，不保留本地正则副本）。**本包不再作为 `pi.extensions` 自动加载**；writer 入口由用户可见的 `pi-mailbox` 作为第二入口加载（`pi list` 不单列本包）。
每个交互式 pi 会话（`tui` / `rpc`）在 `session_start` 写一份 `<root>/presence/<pid>.json`，每 15s 心跳刷新，
退出时删掉；读方拿它回答「谁在线、在哪个 cwd、忙不忙、叫什么名字」。

磁盘布局与 pi-mailbox **完全兼容**：根仍是 `<root>` = 信箱根（默认 `~/.pi/agent/mailbox`），
路径仍是 `<root>/presence/<pid>.json`、`contractVersion: 2`。外部脚本（`mailbox-send` 等）不用改。

排障日志不再借用 mailbox 根的 `logs/`：本包写到自己的状态根 `<agentDir>/state/session-registry/logs/<kind>.log`
（`<agentDir>` 取 `pi-plugin-kit#agentDir`：`PI_CODING_AGENT_DIR` 或 `~/.pi/agent`）。

## 用法

### 作为扩展（writer，由 pi-mailbox 加载）

writer 实现在 `pi-session-registry/extension`，由 `pi-mailbox` 的 `extensions/presence-writer.ts` 薄入口加载；不需要手动调用，也不注册 tool / command。只在有 UI 的会话生效：

- `ctx.hasUI && (ctx.mode === "tui" || ctx.mode === "rpc")` 才写名册；`print` / `json` 模式不写。
- `session_start`：写名册并顺手做一次死件 GC 自愈。
- 心跳：每 15s（`DEFAULT_HEARTBEAT_MS = 15000`）刷新 `heartbeatAt` 与 `busy`，定时器 `.unref()`。
- `session_info_changed` / `agent_start` / `agent_settled`：刷新字段（`busy` / `heartbeatAt` / `sessionId` / 名字 / cwd），
  **不发送任何消息**。
- `session_shutdown`：清定时器；读盘上 JSON，**只有 `token === 本实例 token`** 才删除自己的文件。
- 启动自愈 + 运行期 60s 节流（`PRESENCE_GC_INTERVAL_MS`）清理死 pid 残留。
- 轮询关闭开关：`PI_SESSION_REGISTRY_OFF=off/0/false/no` 或 `PI_RUNTIME_QUIET=1/on/true/yes` 时不装 15s 心跳/GC 定时器
  （`session_start` / 事件驱动的显式写名册与启动自愈仍在，默认不变）。

### 作为库（`pi-session-registry/lib`）

```js
import {
  registryRoot,
  presenceDir,
  listPresence,
  listLivePresence,
  readPresence,
  writePresenceFile,
  resolveLabels,
  collectPresenceGarbage,
  peerSessionPresence,
  peersInCwd,
  canonPath,
} from "pi-session-registry/lib";

const root = registryRoot();
const live = listLivePresence({ root }); // 必填字段齐 + 心跳未过期 + pidAlive + procStart 一致
const sameCwd = peersInCwd(peerSessionPresence(live, { selfPid: process.pid }), canonPath(process.cwd()));
```

导出面（`REGISTRY_API_VERSION = 1`；纯契约转出 `pi-presence-contract`，本包仅 peer 判据依赖零 runtime 依赖的 `pi-plugin-kit`；writer 扩展另依赖 `pi-session-inject` 的 `isStaleContextError`，纯 `.mjs` + 手写 `registry.d.mts`）：

- 常量：`REGISTRY_API_VERSION`（契约常量由 `pi-presence-contract` 转出：`PRESENCE_REQUIRED`、`PRESENCE_CONTRACT_VERSION`、
  `DEFAULT_HEARTBEAT_MS`、`DEFAULT_STALE_MS`、`DEAD_PRESENCE_AGE_MS`、`PRESENCE_GC_INTERVAL_MS`）。
- 路径：`registryRoot(env)`（优先级 `PI_MAILBOX_DIR` > `~/.pi/agent/mailbox`；空白按未设，
  `~` / `~/x` 展开；旧 env 别名已删除）、`presenceDir(root)`。
- 判活：`pidAlive(pid)`（EPERM 算活）、`readProcStart(pid)`（`/proc/<pid>/stat` 第 22 字段，读不到 `undefined`）。
- 读面：`readPresence(pid, root)`、`listPresence(dir, {staleMs, now})`、`listLivePresence({env, root, now, staleMs})`。
- 同项目会话（本包自留）：`canonPath(p)`、`peersInCwd(entries, cwdReal)`、`isSubagentRunSessionFile(file)`、
  `isDescendantProcess(pid, ancestorPid, depth)`、`peerSessionPresence(entries, {selfPid, excludeDescendants})`。
- 写/配置/清扫：`writePresenceFile(pid, payload, root)`（tmp+rename 原子写，返回落盘路径）、
  `resolveLabels(cwd, env)`（返回 `{labels, source, dropped, truncated}`）、
  `collectPresenceGarbage(dir, now, isAlive, ownPid)`（返回 `{removed, inspected}`）。

纯名册契约的独立交付面见 `pi-presence-contract`（零依赖，可被非 pi 消费方直接 import）。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PI_MAILBOX_DIR` | 未设置 ⇒ `~/.pi/agent/mailbox` | 名册根（`<root>`）；设了就用它（`~` 前缀展开） |
| `PI_MAILBOX_LABELS` | 未设置 ⇒ 回退 `<cwd>/.pi/mailbox-target` | 逗号分隔；给了就**整体覆盖**标签文件；规范化小写、去重、非法逐条丢弃 |
| `PI_MAILBOX_LABELS_MAX` | 未设置（不限制，0 = 无限） | 设正数才给标签条数封顶；多出来的进 `dropped` |
| `PI_MAILBOX_LABELS_FILE_MAX_BYTES` | 未设置（不限制，0 = 无限） | 设正数才截断标签文件；只读整行，半行丢掉并标 `truncated:true` |
| `PI_SESSION_REGISTRY_OFF` | 未设置 | `off` / `0` / `false` / `no`（大小写不敏感）时 writer 扩展不装 15s 心跳/GC 定时器；默认不变 |
| `PI_RUNTIME_QUIET` | 未设置 | `1` / `on` / `true` / `yes` 时同上（统一静默键；默认不变） |

`resolveLabels()` 单条标签形状：`^[a-z][a-z0-9-]{0,15}:[a-z0-9][a-z0-9._-]{0,46}$`（总长 ≤64，全小写）。
标签路径只读文件、不改文件；丢弃/截断只在结果变化时记一行
`<agentDir>/state/session-registry/logs/error.log`（`where:"labels"`），15s 心跳不会重复刷日志。

## presence 字段表（`<root>/presence/<pid>.json`，`contractVersion: 2`）

| 字段 | 必填 | 类型 | 说明 |
|---|---|---|---|
| `pid` | ✅ | number | 写名册的进程 pid（也是文件名） |
| `cwd` | ✅ | string | 会话工作目录 |
| `heartbeatAt` | ✅ | ISO-8601 | 心跳时间；超过 90s（`DEFAULT_STALE_MS`）读方视为过期 |
| `contractVersion` | 写方总是写 | `2` | 与 `docs/contract-mailbox.md` 同值 |
| `sessionId` / `sessionFile` | 可选 | string / null | 会话实例身份 |
| `name` | 可选 | string / null | 会话名 |
| `mode` | 可选 | `"tui"` \| `"rpc"` | 留名册的模式 |
| `boot` / `bootSession` | 写方总是写 | boolean / string \| null | 自动化托管判据，口径在 `pi-plugin-kit#bootMarker` |
| `tmux` / `busy` | 写方总是写 | boolean | 是否 tmux、是否正在跑一轮 |
| `startedAt` | 写方总是写 | ISO-8601 | 本会话开始时间 |
| `labels` / `labelSource` | 可选 | string[] / `"env"` \| `"file"` \| `"none"` | 可寻址名字；没有标签时不写字段 |
| `procStart` | 可选 | string | `/proc/<pid>/stat` 第 22 字段；非 Linux/读不到不写 |
| `token` | 写方总是写 | string | 本实例随机串，用于安全删除（读方可忽略） |
| `delivered` | **不写** | — | 旧 pi-mailbox 字段；本扩展不再统计投递条数，读方按可选字段容忍 |

## 边界与限制

- 本扩展只写 `<root>/presence/<pid>.json` 与 `<agentDir>/state/session-registry/logs/*.log`（best-effort 排障日志）；**不写 inbox**、
  不消费消息、不注册 tool/command、不发送任何消息，也不写 pi-mailbox 的 `<root>/logs/`。
- 读面是 fail-open：坏件/半截 JSON/缺字段/目录读不了都返回空或跳过，不抛异常。
- `listLivePresence` 对 `procStart` 的比对只在能读到现 starttime 时生效（Linux）；非 Linux/权限不足按未知处理，不误杀。
- `collectPresenceGarbage` 只按「pid 死活 + 5 分钟 mtime 宽限」清理；活 pid（哪怕心跳很旧）与自己的 pid 永不删。
- `token` 校验防误删：`session_shutdown` / stale ctx teardown 读盘上 JSON，token 不匹配（例如新实例已覆盖）
  时**不删**文件；写失败只记 `error.log`，绝不阻断会话。
- 不负责投递、路由、调度；这些归 pi-mailbox / pi-peer-agent / 其他编排包。

## 排障

- 名册没出现：确认会话是 `tui` 或 `rpc` 且 `hasUI` 为真（`print`/`json` 模式不写）；查
  `<agentDir>/state/session-registry/logs/error.log` 是否有 `where:"session_start"` 或 `where:"writePresence"`。
- 心跳不刷新：15s 定时器被 `.unref()`；会话退出时清掉；`PI_SESSION_REGISTRY_OFF=off` 或 `PI_RUNTIME_QUIET=1`
  时不装定时器（显式事件仍会刷新名册）。stale ctx 判据复用 `pi-session-inject#isStaleContextError`，只写
  `<agentDir>/state/session-registry/logs/teardown.log`（`reason` 带 `stale-ctx:*`），**不会**写 `error.log`（避免每拍刷屏）。
- 标签没生效或日志有 `where:"labels"`：核对 `PI_MAILBOX_LABELS` 是否覆盖了 `<cwd>/.pi/mailbox-target`；
  `dropped` 是被丢弃的非法条目（含超上限被截掉的），`truncated:true` 是文件超过字节上限只读了前半段。
- 幽灵会话/死件：启动自愈会清掉死 pid 且 mtime 超过 5 分钟的 `<pid>.json`；运行期每 60s 节流清扫一次。
  坏名文件（不是正整数 pid）同样按 mtime 过期清掉。
- 退出后文件还在：先看它是不是**别的实例**写的（`token` 不同）—— 本实例遵守 token 校验，不会误删新实例名册。
- 日志位置：`<agentDir>/state/session-registry/logs/error.log`、`teardown.log`、`presence.log`、`presence-gc.log`；
  轮转走 `pi-plugin-kit#appendAuditLine`（唯一名轮转，多会话不互相覆盖）。mailbox 根 `<root>/logs/` 只属于 pi-mailbox。

## 安装

作为 pi 包安装（扩展入口为 `./extensions/pi-session-registry.ts`）：

```bash
pi install npm:pi-session-registry
```

库面也可以被本仓其他包按 `pi-session-registry/lib` import。

## 测试

```bash
npm test -w pi-session-registry
```

覆盖：库判据（根优先级/`~` 展开、listPresence/listLivePresence TTL 与坏件、labels 覆盖/规范化/丢弃/上限/64KiB 截断、
原子写、GC、same-cwd peer 判据）与扩展生命周期（tui/rpc 写、print 不写、退出删、boot 标记、stale ctx 不刷屏、
labels 告警只记一次、异常退出样本：死 pid、过期心跳、procStart 不符、半截 JSON、token 不符不删）。
