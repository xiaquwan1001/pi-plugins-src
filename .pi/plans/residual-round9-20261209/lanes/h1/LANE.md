# lane h1 — 给 pi-hub 的协查件（用户本轮指定：hub 侧只走 mailbox 通信）

## 背景
- 第 8 轮残留 1：外部 hub 项目尚未显式 export `PI_HUB_UPLOAD_DIR`。`pi-mailbox/src/attachments.ts`
  现为双根（`PI_HUB_UPLOAD_DIR` 设了 ⇒ 单根；未设 ⇒ `<agentDir>/uploads` + `~/.cache/pi-hub/uploads` 兼容读）。
- 现役 hub 的 systemd unit（`~/.config/systemd/user/pi-hub.service`）**没有**该 env；
  `pi-hub/src/config.mjs:9-10` 回落 `~/.cache/pi-hub/uploads`；
  `src/pi-session.mjs:79` 的 `liveSessionEnv()` 在父 env 上叠加 ⇒ unit 里设了就会被所有 hub 拉起的 pi 子进程继承。
- 另两条 hub 侧待办（`~/pi-plugins/.pi/plans/pi-hub-boot-launch-20261208/PLAN.md` 末尾）：
  hub 重启后复核 `pi-hub boot --dry-run` 的 live 判定；boot 的 CHANGELOG/README 条目是否已收口。

## 要求（写进 MESSAGE.md）
1. 在 hub 的部署面（systemd unit / 启动包装）显式设 `Environment=PI_HUB_UPLOAD_DIR=%h/.cache/pi-hub/uploads`
   （或你们新选定的根），并在 README 的环境变量表旁注明「pi 子进程由 `liveSessionEnv()` 继承」；
   确认 `test/_isolate.mjs` 之类夹具不会因此假绿。
2. 回答：`pi-hub boot --dry-run`（重启后）的 live 判定是否已复核通过；boot 的 CHANGELOG/README 是否已写。
3. 回信通道：`mailbox-send --pid <本会话 pid>` 或 `mailbox-send -C ~/pi-plugins "…"`；带 `--id` 以避免重投。

## 产物
- `MESSAGE.md`：发给 hub 的正文（人话、≤20 行、带上下文与验收口径）。
- `SEND.log`：`mailbox-send` 的 stdout 回执（必须含 `file=`）。
- `REPLY.md`：收到回执后再补（本轮未收到就在 REPORT 里登记「等外部」）。
