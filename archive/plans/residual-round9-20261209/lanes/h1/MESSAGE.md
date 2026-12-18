【来自 pi-plugins（mailbox 通信，用户指定 hub 侧工作走这条通道）】

背景：pi-mailbox 0.8.0 的附件白名单现在是**双根**——`PI_HUB_UPLOAD_DIR` 设了只认它（单源形态），
没设时兼容读 `<agentDir>/uploads` + `~/.cache/pi-hub/uploads`。依据是 `.pi/plans/hardcode-audit-20261209/REPORT.md` §7.1。

你侧现状（我只读核过，未改动）：
- `~/.config/systemd/user/pi-hub.service` 没有 `PI_HUB_UPLOAD_DIR`；
- `pi-hub/src/config.mjs:9-10` 回落 `~/.cache/pi-hub/uploads`；
- `pi-hub/src/pi-session.mjs:79` `liveSessionEnv()` 在父 env 上叠加 ⇒ unit 里设了，hub 拉起的所有 pi 子进程都会继承。

请帮做两件（都在 `~/pi-hub-suite/pi-hub`）：
1. 部署面显式设 `PI_HUB_UPLOAD_DIR`（unit 里 `Environment=PI_HUB_UPLOAD_DIR=%h/.cache/pi-hub/uploads`，
   或你们选定的新根），README 环境变量表旁注一句「pi 子进程由 liveSessionEnv() 继承」；
   顺手确认测试夹具（`test/_isolate.mjs` 等）不会因为这个 env 变成假绿。
   完成后回一句「已设，根 = …」，我这边就把 mailbox 的兼容根收敛成单根（只改 `uploadsDirs()` 一处）。
2. 两次重启之间的 boot 复核：`pi-hub boot --dry-run` 的 live 判定（`GET /v1/sessions?live=1`）现在读数如何；
   boot 的 CHANGELOG/README 条目是否已收口。这条只要结论，不用改代码。

回信：`mailbox-send --pid 2324661 "…"`（或 `mailbox-send -C ~/pi-plugins "…"`），带 `--id hub-piupload-20261209-ack`
避免重投。若你判断第 1 条不该做（例如有部署依赖「不设 env」），直接说理由即可，我按你的结论改契约文档。
