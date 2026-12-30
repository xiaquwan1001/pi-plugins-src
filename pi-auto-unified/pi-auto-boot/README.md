# pi-auto-boot

**开机简报与收工播报的实现库**。开机简报（`pi-auto-boot/extension`）由用户可见的 `pi-auto-unattended` 薄入口加载；收工播报由 Auto 在显式 `off` 时调用 `pi-auto-boot/boot-done`。本包自身无 `pi.extensions`，不在 `pi list` 单列。

启动方拉起会话时给子进程注入 `PI_BOOT=1`（兼容 `PI_HUB_BOOT=1`）；本包在**本进程第一次**
`session_start`（`reason === "startup"`）把项目里的 `.pi/boot/INBOX.md`（一次性指令原文）与
`.pi/boot/pointers`（只输出路径+行数指针行）拼成一条首轮消息投进本会话，并用 `rename` 认领保证只投一次。

本包不注册 tool；除开机注入外只注册一个用户显式操作的 TUI 命令 `/boot-inbox`（见下）。
简报不启动子进程、不改启动方配置、不解析项目文档文法、不建账本（rename 即 CAS）、不做跨进程信箱投递。
`PI_BOOT` / `PI_HUB_BOOT` 均非开启时简报零注入、零审计；子代理 / async runner（`inChildProcess()`）直接早退。

## 收工播报（`pi-auto-boot/boot-done`）

`broadcastBootDone({ cwd, sessionId, startedAt, note, next }): void` 只接收收工事实（类型 `BootDoneInput`，后三项可选），不注册事件或命令。Auto 只在 `auto_switch off` 或 `/auto off` 调用；内部清开关、退出与重载都不算收工。

- 仅 `PI_BOOT=1` 或 `PI_HUB_BOOT=1` 时发送。沿用 `<state>/boot-done/<扁平 sessionId>-<sha8>.json` 排他认领，重载后同一会话成功只发一次。
- 调用 `wechat-gateway send boot-<目录标签> "<摘要>" --priority=now`（微信网关 outbox，不是 mailbox）。摘要最多 5 行、400 字符；无 `note` 和 `next` 时只发一行。
- CLI 独立运行（detached + unref），15 秒超时；Auto 不等待结果。审计 `boot-done-broadcast` 或 `boot-done-broadcast skip`（`not-boot`、`already-sent`、`claim-failed`、`no-gateway`、`send-failed`）。找不到 CLI、超时或发送失败均释放认领，后续显式 `off` 可重试。

## `/boot-inbox` TUI 命令

hub 侧 per-plugin boot GUI 与 `/v1/workspaces/boot-inbox` 路由退场后，`.pi/boot/INBOX.md` 的查看/写入口留在本命令（不受 `PI_BOOT` 开关位限制，也不创建任何目录除非写入）：

- `/boot-inbox` 或 `/boot-inbox status`：显示当前 workspace 的 INBOX 状态（pending/stale/consumed/none/unknown）、年龄、mtime、消费归档与 pointers 只读视图。
- `/boot-inbox set <文本...>`：写入一次性指令；无文本时用 `ctx.ui.input` 输入，写前必须经 `ctx.ui.confirm` 确认（确认不可用即 fail-closed 拒绝写入），并复用 contract 的路径闸、原子写、`.bak-*` 备份与大小上限。
- `/boot-inbox clear`：确认后写入空内容以清除指令（保留文件并刷新 mtime；pointers 不受影响）。
- `/boot-inbox pointers`：只读显示 `.pi/boot/pointers`。

## 依赖关系

- `pi-auto-core`：状态根与审计（`audit` / `bootConsumedRoot`，根解析仍归 core，本包不自拼状态路径）、
  进程内共享槽（`offerSharedWaker` / `getSharedWaker` / `clearSharedWaker`，与 `pi-auto` / timer / bg 同一 waker 队列）。
- `pi-session-inject`：消息注入（`injectUserMessage` 是 `sendUserMessage` 的唯一调用面）。
- `pi-plugin-kit`：`bootFlagEnabled`（开机标志）/ `homeDir`（CLI 查找）/ `notifyTag`（来源标签 `【pi:auto:boot】`）/ `sha256Hex`（审计摘要和认领文件名）。

不依赖 `pi-auto` 主入口（无回边）；由 `pi-auto-unattended` 的 `extensions/pi-auto-boot.ts` 薄入口加载，与其他扩展在同一宿主进程里经 `pi-auto-core`
共享槽协作。简报归档在 `<state>/boot-consumed/<cwd slug>-<hash>/`，收工播报认领在 `<state>/boot-done/`，共用家族 `audit.log`。

## 开机简报行为边界

- **两个闸**：`PI_BOOT=1` 或 `PI_HUB_BOOT=1`（启动方开着拉子进程才有）＋ `session_start` 的 `reason="startup"`
  （进程级，不是会话级：同进程 `/new`/`/reload`/`/resume`/fork 都不会二次注入）。
- **顺序**：先 `rename` 认领（同步 CAS，多实例只有一个赢家），再 fire-and-forget 注入；
  认领后**不回滚**（宿主 `sendUserMessage` 返回 void、异步失败只 emitError，所以「投递成功再删」不可实现）。
  认领后掉电 = 少投一次（原件留在状态根，可人工找回）；方向是「宁可少发，不可重发」。
- **年龄闸**：`INBOX.md` 的 `mtime` 超过 24h（`BOOT_INBOX_STALE_MS`）就算陈旧：归档后**只丢指令**，
  `pointers` 照投（指针是工作面入口，不能连带丢），审计 `skip reason=inbox-stale` + `boot-brief` 记
  `inbox: "stale-archived"`。陈旧指令 + 没有指针 ⇒ 什么都不投（`no-brief`）。
- **审计**：`kind=boot-brief` / `boot-brief skip` / `boot-brief error`（落 `<agentDir>/state/auto/audit.log`）。
- **注入正文**：指针只输出「路径 + 行数」指针行，不内联正文（先读文件再动手）；空 INBOX + 空指针 ⇒ `null`
  （不投空消息）。

## 环境变量

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `PI_BOOT` / `PI_HUB_BOOT` | 未设置（关） | `1` = 启动方开机拉起的会话；开启后才读 `.pi/boot/*` 并投简报 |
| `PI_HUB` | 未设置 | 老启动方只给 `PI_HUB=1`（无 `PI_HUB_BOOT`）时留一条 `skip reason=no-boot-flag` 审计，不投递 |
| `PI_AUTO_AGENT_STATE` | `<agentDir>/state/auto` | 状态根（boot-consumed / boot-done / audit.log）；根解析由 `pi-auto-core` 提供 |
| `PI_AUTO_WECHAT_CLI` | 未设置 | 收工播报 CLI 路径；未指定时按 `PATH` → `~/.local/bin` 查找 `wechat-gateway` |
| `PI_AUTO_WAKE_MS` | `50` | 共享 waker 的合并窗口（毫秒；0 = 立即投） |

## 开发

```bash
npm install
npm run validate   # test + check + typecheck
```

结构：`extensions/pi-auto-boot.ts` 接 `session_start` / `session_shutdown`；`src/units/boot/index.ts`
是认领/年龄闸/审计单元（行为逐字保持自 `pi-auto/src/units/boot/index.ts`）；`src/policy/boot-brief.ts`
是纯策略（`parseBootPointers` / `headLines` / `assembleBootBrief`）；`test/` 覆盖策略层 + G1-G4 门禁 +
预算/来源标签。

发布：手工 `npm publish`（从 tag 的提交）。见 `CHANGELOG.md`。

## 许可

MIT

## `pi-auto-boot/contract` 契约出口（0.2.0+；0.3.0 精简）

纯 Node 叶子（只 import `node:` 内置、零副作用、无宿主依赖、可被 CJS `require()`），只保留运行期仍消费的
`<cwd>/.pi/boot/INBOX.md` 路径闸/陈旧判定/读写与 pointers 只读视图；`boot-list.txt` / `boot-aliases.tsv`
那一套 hub GUI 能力已于 0.3.0 删除（唯一消费者已退场）：

```js
import { readBootInbox, saveBootInbox, HttpError, resolveConfigDir } from "pi-auto-boot/contract";
const view = await readBootInbox({ rawCwd, knownCwds });
await saveBootInbox({ rawCwd, knownCwds, body: { content } });
```

- 常量：`BOOT_INBOX_MAX_BYTES=262144`、`BOOT_INBOX_STALE_MS=24h`。
- 错误形状：`HttpError(status, message, code)`（如 `path_not_allowed` / `body_too_large` /
  `invalid_boot_content` / `workspace_not_found`）。
