# pi-auto-boot

**开机简报（boot-brief）的实现库**：从 `pi-auto` 拆出，负责「启动方拉起之后的那一句」。实现以 `pi-auto-boot/extension` 导出，**由用户可见的 `pi-auto-unattended` 薄入口加载**（本包自身无 `pi.extensions`，不在 `pi list` 单列）。

启动方（例如外部 hub 项目的 `pi-hub boot`）拉起会话时给子进程注入 `PI_HUB_BOOT=1`；本包在**本进程第一次**
`session_start`（`reason === "startup"`）把项目里的 `.pi/boot/INBOX.md`（一次性指令原文）与
`.pi/boot/pointers`（只输出路径+行数指针行）拼成一条首轮消息投进本会话，并用 `rename` 认领保证只投一次。

本包只做这一件事：不注册 tool/command；不 spawn、不改启动方配置、不解析项目文档文法、不建账本
（rename 即 CAS）、不做跨进程投递（归 `pi-mailbox`）。`PI_HUB_BOOT` 非开启时零注入、零审计；
子代理 / async runner（`inChildProcess()`）直接早退。

## 依赖关系

- `pi-auto-core`：状态根与审计（`audit` / `bootConsumedRoot`，根解析仍归 core，本包不自拼状态路径）、
  进程内共享槽（`offerSharedWaker` / `getSharedWaker` / `clearSharedWaker`，与 `pi-auto` / timer / bg 同一 waker 队列）。
- `pi-session-inject`：消息注入（`injectUserMessage` 是 `sendUserMessage` 的唯一调用面）。
- `pi-plugin-kit`：`notifyTag`（来源标签 `【pi:auto:boot】`）/ `sha256Hex`（审计摘要）。

不依赖 `pi-auto` 主入口（无回边）；由 `pi-auto-unattended` 的 `extensions/pi-auto-boot.ts` 薄入口加载，与其他扩展在同一宿主进程里经 `pi-auto-core`
共享槽协作。状态根 `<agentDir>/state/auto/boot-consumed/<cwd slug>-<hash>/`（连同家族共用的 `audit.log`），
本包只写 `boot-consumed/**`。

## 行为边界

- **两个闸**：`PI_HUB_BOOT=1`（启动方开着拉子进程才有）＋ `session_start` 的 `reason="startup"`
  （进程级，不是会话级：同进程 `/new`/`/reload`/`/resume`/fork 都不会二次注入）。
- **顺序**：先 `rename` 认领（同步 CAS，多实例只有一个赢家），再 fire-and-forget 注入；
  注入**同步抛**才回滚（宿主 `sendUserMessage` 返回 void、异步失败只 emitError，所以「投递成功再删」不可实现）。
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
| `PI_HUB_BOOT` | 未设置（关） | `1` = 启动方开机拉起的会话；开启后才读 `.pi/boot/*` 并投简报 |
| `PI_HUB` | 未设置 | 老启动方只给 `PI_HUB=1`（无 `PI_HUB_BOOT`）时留一条 `skip reason=no-boot-flag` 审计，不投递 |
| `PI_AUTO_AGENT_STATE` | `<agentDir>/state/auto` | 状态根（boot-consumed / audit.log）；根解析由 `pi-auto-core` 提供 |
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

## `pi-auto-boot/contract` 契约出口（0.2.0+）

纯 Node 叶子（只 import `node:` 内置、零副作用、无宿主依赖、可被 CJS `require()`），供 hub 等进程外消费方薄调用；
语义与 hub 冻结真源 `boot-config.mjs` 对齐：

```js
import { readBootList, saveBootList, validateBootList, readBootInbox, saveBootInbox } from "pi-auto-boot/contract";
const view = await readBootList({ configDir });
const validation = await validateBootList({ configDir, listContent, aliasesContent });
await saveBootList({ configDir, body: { listContent, validateOnly: true } });
await readBootInbox({ rawCwd, knownCwds });
await saveBootInbox({ rawCwd, knownCwds, body: { content } });
```

- 常量：`BOOT_LIST_MAX_BYTES=65536`、`BOOT_SESSIONS_MAX_BYTES=262144`、`BOOT_INBOX_MAX_BYTES=262144`、`BOOT_INBOX_STALE_MS=24h`。
- 错误形状：`HttpError(status, message, code)`（与 hub 错误码对齐，如 `path_not_allowed` / `body_too_large` /
  `invalid_boot_content` / `boot_validator_unavailable` / `workspace_not_found`）。
- 外部校验器 `PI_HUB_BOOT_VALIDATE_BIN` 不可用/超时/非 JSON/形状不合约 ⇒ `available:false, ok:null`（不伪造成功）。
