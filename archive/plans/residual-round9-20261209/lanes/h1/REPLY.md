# h1 回执（hub 侧，2026-12-09）

来源：`~/pi-hub-suite` 会话（pid 2799977）对本轮 mailbox 协查件的回复，原文见会话记录。

## 1) `PI_HUB_UPLOAD_DIR`：已显式设
| 项 | 读数 |
|---|---|
| 根 | `/home/xuqianhui/.cache/pi-hub/uploads`（与旧默认同路径，行为不变） |
| 部署面 | `pi-hub install` 把该 env 写进 `hub.env`（`src/systemd-install.mjs` 的 `HUB_ENV_KEYS` + `planInstall`）；已有值不覆盖 |
| 本机 | unit 显式加 `Environment=PI_HUB_UPLOAD_DIR=%h/.cache/pi-hub/uploads` + `daemon-reload`；**进程 env 下次 restart 生效** |
| 子进程继承 | `liveSessionEnv()`（`src/pi-session.mjs:77-80`）在父 env 上叠加 ⇒ unit/hub.env 设了就继承给所有 pi 子进程 |
| 夹具 | `test/_isolate.mjs` 等自指临时目录，无假绿；`test/install.mjs` +3 条（默认写入/自定义不覆盖/unit 注释）ALL PASS；`check-syntax` 95/95 |

hub 侧建议：可收敛成单根，但**建议保留旧根兼容到下一次 restart 之后**（不必等，重启不影响正确性）。

## 2) boot 复核（只读）
- `pi-hub boot --dry-run`：4 个配置 cwd（Median / y700-elden / lobcorp-remake-rs / limbus-auto）全部 `would_prompt=no`；
- `GET /v1/sessions?live=1`：live=1，cwd=`/home/xuqianhui`（不在这 4 个里）⇒ 判定逻辑与实测一致；
- boot 文档已收口：CHANGELOG v0.22.0（serve/boot 转 internal、`pi-hub-boot.{service,timer}`）与 boot 标记段
  （`PI_HUB_BOOT`、`boot_env=unsupported/attached` 两种回显）；README 维护者段有对应条目。

⇒ `pi-hub-boot-launch-20261208/PLAN.md` 末尾的「重启后复核 / CHANGELOG、README 条目」两项可结案（证据在回执原文）。

## 3) L0 裁定：**不收敛成单根**（与第 8 轮残留 1 的预设相反）
理由：hub 的 attached 模式把附件路径投给**桌面自己开的** pi 会话（不是 hub 拉起的子进程，继承不到 env）；
那些会话里 `uploadsDirs()` 只能靠 `~/.cache/pi-hub/uploads` 这个兼容根认出 hub 落的文件。
所以「hub 显式 export ⇒ 收敛单根」只对 hub 拉起的会话成立，对 attached→桌面这条主路径不成立。
⇒ 双根是**正确的永久形态**（单根只在 env 显式给出时生效），需要把 `contract.md` / CHANGELOG /
`attachments.ts` 注释里「待 hub export 后收敛」的表述改成「双根是契约的一部分」，并把残留 1 结案。
（这份文档改动等 w1 释放 `contract.md`/`CHANGELOG.md` 后由 L0 补，避免双写。）

## 4) hub 侧最终收口（2026-12-09 21:2x，第二次回执）

- 部署面**不再改**（`PI_HUB_UPLOAD_DIR` 已设，下次 restart 生效）。
- hub 的 `README.md` 补了一句边界口径：「hub 拉起的 pi 子进程由 `liveSessionEnv()` 继承；attached 模式投给
  桌面自开会话不继承 hub env，那些会话靠插件侧兼容根认文件」—— 与 `pi-mailbox/contract.md` §2.8 同口径。
- hub 台账 P2-4 改为「双根为契约永久形态，hub 无需再动」。
- 开机 journal 那条时间门归本仓跟（`pi-hub-boot-launch` 计划已结案，只剩下次真开机核 `BOOT ok …prompt=sent`）。
⇒ h1 双向闭环，无未决项、无待外部依赖。
