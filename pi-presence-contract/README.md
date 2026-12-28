# pi-presence-contract

**在线名册（presence）契约库（L1，零 runtime 依赖、零 pi / 宿主 import）**：把
`<root>/presence/<pid>.json` 的契约逻辑收口成纯 Node 库，供 `pi-session-registry`（writer + peer 判据）、
`pi-mailbox`、`pi-peer-agent` 与外部 `wechat-gateway` 共用。

本包只有库面：无 `extensions/`、无 `pi.extensions`、不注册 tool / command / 事件、不进 `settings.packages`。
不依赖 `pi-plugin-kit` 或任何 `@earendil-works/*`，纯 `.mjs` + 手写 `index.d.mts`。

## 边界

只包含名册契约本身：

- **根 / 路径**：`registryRoot(env)`（`PI_MAILBOX_DIR` > `~/.pi/agent/mailbox`；空白按未设，`~` 展开）、
  `presenceDir(root)`、`presenceFile(pid, root)`；
- **字段与版本**：`PRESENCE_REQUIRED`、`PRESENCE_CONTRACT_VERSION`；
- **心跳**：`DEFAULT_HEARTBEAT_MS`、`DEFAULT_STALE_MS`；
- **判活**：`pidAlive(pid, start?)`（`EPERM`/`EACCES` 算活；给了 `start` 时比对 `/proc/<pid>/stat` starttime）、
  `readProcStart(pid)`；
- **读面**：`readPresence(pid, root)`、`listPresence(dir, {staleMs, now})`、
  `listLivePresence({env, root, now, staleMs})`；
- **labels**：`resolveLabels(cwd, env)`（`PI_MAILBOX_LABELS` 整体覆盖 `<cwd>/.pi/mailbox-target`；
  非法逐条丢弃、条数/字节上限截断）；
- **GC 判据**：`DEAD_PRESENCE_AGE_MS`、`PRESENCE_GC_INTERVAL_MS`、
  `collectPresenceGarbage(dir, now, isAlive, ownPid)`；
- **原子写**：`writePresenceFile(pid, payload, root)`（单行 JSON、mode 0644、tmp+rename+fsync 目录）。

**不含**：mailbox 投递（inbox/pending/logs）、pi 会话/插件语义（subagent、后代进程、可复用 peer 判据）、
宿主生命周期。这些留在 `pi-session-registry` 或各自插件。

## 用法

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
} from "pi-presence-contract";

const root = registryRoot();
const live = listLivePresence({ root }); // 必填字段齐 + 心跳未过期 + pidAlive + procStart 一致
const labels = resolveLabels(process.cwd());
const file = writePresenceFile(process.pid, { pid: process.pid, cwd: process.cwd(), heartbeatAt: new Date().toISOString() });
```

## 导出面（`PRESENCE_API_VERSION = 1`）

- 常量：`PRESENCE_API_VERSION`、`PRESENCE_REQUIRED`、`PRESENCE_CONTRACT_VERSION`、
  `DEFAULT_HEARTBEAT_MS`、`DEFAULT_STALE_MS`、`DEAD_PRESENCE_AGE_MS`、`PRESENCE_GC_INTERVAL_MS`。
- 路径：`expandHome`、`registryRoot`、`presenceDir`、`presenceFile`。
- 判活：`pidAlive`、`readProcStart`。
- 读面：`readPresence`、`listPresence`、`listLivePresence`。
- 写/配置/清扫：`writePresenceFile`、`resolveLabels`、`collectPresenceGarbage`。
- 类型（`index.d.mts`）：`PresenceEntry`、`ResolvedLabels`。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PI_MAILBOX_DIR` | 未设置 ⇒ `~/.pi/agent/mailbox` | 名册根（`<root>`）；`~` 前缀展开 |
| `PI_MAILBOX_LABELS` | 未设置 ⇒ 回退 `<cwd>/.pi/mailbox-target` | 逗号分隔；给了就整体覆盖标签文件 |
| `PI_MAILBOX_LABELS_MAX` | 未设置（0 = 不限制） | 设正数才给标签条数封顶 |
| `PI_MAILBOX_LABELS_FILE_MAX_BYTES` | 未设置（0 = 不限制） | 设正数才截断标签文件（只读整行） |

`wechat-gateway` 若保留自己的 `WECHAT_GATEWAY_MAILBOX` 只读别名，应在调用 `registryRoot` 前自行处理
（本库只认 `PI_MAILBOX_DIR`，保持与 `pi-mailbox` 同式）。
