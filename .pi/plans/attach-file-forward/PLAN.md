# attach-file-forward — hub attach 模式接收附件（第一里程碑）

日期 2026-12-08 · L0 父会话 · 范围：**只改 pi-hub 仓库**，pi-mailbox 内部实现暂缓

## 已定架构决策（用户口径）

- 本侧（pi-mailbox / attach 层）**只做地址引用**，不传二进制、不落盘。
- 附件字节由 **pi-hub 侧接住**：复用既有 `POST /v1/upload` 的落盘约定（`UPLOAD_DIR = $PI_HUB_UPLOAD_DIR || ~/.cache/pi-hub/uploads`），返回可被 agent 读取的绝对路径。
- owner 会话（pi 进程）收到的是**正文 + `[附件] <绝对路径>` 引用行**，由它自己用 read 工具读图/读文件。
- 安卓端**已支持发图**（`ViewModel.kt:1812` `api.prompt(id, composed.text, composed.images)`，文档附件走文本 paths），端侧零改动是首选目标。

## 现状（实测）

- `pi-hub/src/attached-session.mjs:283-290` `#forward()` 见到 `payload.images` 直接抛 409 `attached_read_only`，正文「attach 模式只转发文本（没有 token 流也没有图片通道）」。
- `src/server.mjs:1687-1693`、`1723-1728` `/prompt` 与 `/follow-up` 已解析 `images = [{data, mimeType}]`（≤4 张）。
- `src/server.mjs:1938-1948` `/v1/upload` 落盘命名规则：`${Date.now().toString(36)}-${randomBytes(3).toString("hex")}-${safeName}`，mode 0700/0600。

## Lane

| lane | 边界（唯一写者） | 产物 | gate |
|---|---|---|---|
| H | `~/pi-hub-suite/pi-hub/src/attached-session.mjs` + `test/` + 相关 docs | attach 转发附件 | gate.sh H |
| M | pi-mailbox（**暂缓**，用户明确"不需要马上"） | — | — |
| C | mailbox 协调 pi-hub 侧会话（**阻塞**：当前名册无 pi-hub 会话，实测 8 个在线会话均非该仓库） | 待发协调文案 | — |

## 硬约束

1. 不改 `pi-mailbox`、不改 `pi-hub-android`。
2. 不 `npm publish`、不 `git push`；只改工作区。
3. `node test/check-syntax.mjs` 必须过；新测试可跑。
4. 附件大小上限沿用 `/v1/upload` 的 `MAX_UPLOAD`；`images` 仍按 4 张上限。

## 验收

`bash .pi/plans/attach-file-forward/gate.sh`
