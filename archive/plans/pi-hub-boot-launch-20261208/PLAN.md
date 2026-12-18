# 开机自动拉起会话 —— 改由 pi-hub 侧提供（2026-12-08）

## 背景（实测）

- 2026-12-08 06:00:05 断电后开机；`journalctl --user` 里最后一次 `Started pi-auto.service - pi-auto：无人值守项目会话（开机/常驻确保每个选中目录有一个 agent）` 是 **12-07 06:00:18**，**12-07 10:00:22 Stopped**（`Unit pi-auto.service could not be found.`）。
- 代码侧：`~/.pi/boot-agents` commit `5548dd7`「1.0 精简为会话内两扩展（删服务侧/tmux/plan.json/retired）」；2.0 README 首句「不做 loop、不拉起会话、不用 tmux、没有守护进程」。**开机拉起能力已在 12-07 主动退役，不是故障。**
- systemd 侧自动化正常补跑：`dpkg-verify`（04:30 Persistent）06:01、`hw-boot-forensics` 06:00/06:32、`pcache-guard` 08:40；`docs-health`/`vivo-sh-guard` 09:00 尚未到点。
- 断电丢失进程内状态：12-07 晚 4 条待响计时器（22:09/22:29/22:53/23:00）+ 75 个 bg 条目。

## 决定（用户 2026-12-08）

开机拉起改走 **pi-hub 侧**（登录后用手机/网页 hub 比 tmux 方便），**不恢复 tmux 托管**。

## 现状能力（已核）

- `POST /v1/sessions {cwd|id, name?, model?}` → 起/续会话（`registry.open`）。
- `POST /v1/sessions/:id/prompt` → 投首轮任务。
- `interrupted.json` + `resumeAfterRestart`（`~/.config/pi-hub/admin.json`，默认 false）：只在 SIGTERM/重启路径写，**断电后无记录**；只 `registry.open()` 重建 idle、**绝不重发 prompt**。
- `PI_HUB_MAX_LIVE=5`（systemd unit 里设定），每子进程 200–300 MB。

## 需求

1. 开机（systemd user unit，`After=pi-hub.service`，`OnBootSec≈90s`）按白名单拉起会话并送首轮 prompt。
2. 幂等：同 cwd 已有 live 会话 → 跳过，不双写。
3. 失败口径：锁冲突 / 超 `PI_HUB_MAX_LIVE` / 目录不存在 / prompt 409 → `SKIP(原因)` 记日志，不影响其它条目。
4. 白名单可与 pi-auto 2.0 的会话内自动化共存（会话起来后 `auto_switch` 默认开）。

## 旧白名单（1.x plan.json 快照，取自 `~/backups/pi-auto-minimal-20261207-100022/plan.json`）

`legacy-plan.json` / `legacy-pi-auto.service` 同目录保留。

| 目录 | prompt（原样） | 备注 |
|---|---|---|
| `~/y700-elden` | 可以上机;不要发邮件；一个子代理用于拆分门禁 | |
| `~/lobcorp-remake-rs` | 按照域级内容拆分派发，允许子代理再派 | |
| `~/pi-plugins` | 继续做subagent插件有关的内容 | `until: 2026-12-07` **已过期** |
| `~/limbus-auto` | 控制面归并优先（TODO #128 / .pi/plans/control-plane-20261205/DISPATCH.md）… 真机跑批需人工授权 | |

## 待协调（mailbox 已发，2026-12-08）

- 落点：hub 仓加 `pi-hub boot` CLI + `~/.config/pi-hub/boot-sessions.json`，还是外部脚本调 `/v1/sessions` + `/prompt`（我这边只装 unit）。
- 幂等键（cwd vs sessionId 续接）、日志与 `SKIP` 口径、与 hub agent 正在改的 `server.mjs`/`registry.mjs` 是否冲突。
- 验收方式（他们的 gate/test 命令）。

## 本轮已清理（gio trash，可恢复）

- `~/backups/pi-auto-minimal-20261207-100022/`（5.5M，1.x daemon 全量）
- `~/backups/monorepo-20261206/pi-auto.{repo,files}`（1.x 源码快照）
- `~/.pi/agent/state/auto/retired/`（1.x `boot:true` 标记）
- `~/.pi/agent/state/auto/bg/` 75 → 1（只留今天的 `bg-mxdz84bv-f041`）+ 4 个死会话 bg 索引
- `~/.config/systemd/user/pi-hub.service.bak{,-2026-12-07}`、`.bak2-2026-12-07`

`automation --check`：6 问题 → 4（剩余 4 条是 `~/litellm` 的孤儿测试脚本，与本主题无关）。

## 实施（2026-12-08，与 pi-hub-suite agent pid 640779 对齐后）

口径（agent 直接定的）：落点 hub 侧 hidden 子命令 `pi-hub boot` + `~/.config/pi-hub/boot-sessions.json`；
幂等键 realpath(cwd) 对 live 集合；`GET /v1/sessions?live=1` 必须新增（合并列表 200 行窗口会挤掉 idle 久的 live）。

改动（`~/pi-hub-suite/pi-hub`，commit `1dfa853`）：
- `src/boot.mjs`（新）：`parseBootConfig` / `readBootFile`（缺文件=空清单，EACCES/JSON 坏/字段非法=`BootConfigError`）/ `latestActivityByCwd` / `planBootSessions`（disabled|missing_dir|live|expired|too_many_live）/ `executeBoot`（失败码复用 `admin.mjs#resumeSkipReason`；prompt 失败→`session_locked|prompt_rejected`；无 id→`open_failed`）
- `src/server.mjs`：`GET /v1/sessions?live=1` → `registry.list()` 快照
- `bin/pi-hub.mjs`：`boot` 进 HIDDEN_COMMANDS；`--config/--dry-run/--json/--wait-ready`
- `src/help-text.mjs`：boot 单条帮助
- `test/boot.mjs`（新）：38 断言，含 2 条阴性控制（realpath 不归一会漏 live；过期边界 `>` 非 `>=`）
- `.pi/plans/hub-gaps/gate.sh`：server lane 白名单 + HIDDEN_CMDS + selftest 登记

读数：`gate --lane server` fails=0 skips=0 PASS；`gate --selftest` 5 项必红 OK；`node test/boot.mjs` 38 PASS；
独立实例 `?live=1` → `{"sessions":[],"total":0,"truncated":false,"live":true}`，`?limit=2` 形状未变；
`systemctl --user start pi-hub-boot.service` → status=0/SUCCESS，journal 三行 `BOOT skip … reason=hub_too_old`
（当前 hub 还是旧代码，保护生效：老 hub 不认 live=1 时全部跳过，不拿合并列表当 live）。

本机落地：`pi-hub-boot.service`（oneshot，绝对 node 路径 + `--wait-ready 60s`）+ `pi-hub-boot.timer`
（OnBootSec=90s，**enable 未 start**）；`~/.config/pi-hub/boot-sessions.json` 3 条（y700-elden / lobcorp-remake-rs / limbus-auto）。
**待 hub 重启后** `?live=1` 才生效 → 重启后跑 `pi-hub boot --dry-run` 复核真实 live 判定。

待办：重启后复核；CHANGELOG/README 条目（对方在改，等他们收口）；下次断电重启后验 journal 真拉起。

## 复核轮（2026-12-08，agent 独立复跑后提的两处口径）

复核结论：`node test/boot.mjs` 0 FAIL、`gate --lane server` PASS、`gate --all` PASS；commit 1dfa853 只含我 6 个文件。
hub 已重启到 v0.16.0（health: liveSessions=0 / sessionLock=builtin），`?live=1` 生效。

改动（commit `a785d45`，4 个文件）：
- `planBootSessions` 不再回单个 `liveCount`（= 判后 live 数，易被读成「当前 live」）→ `liveBefore` / `liveAfter` / `willOpen`；CLI `--json` 三字段分开给。
- dry-run 的 `opened[]` 保留 `prompt` 原文 + `wouldPrompt`，journal 行 `BOOT dry-run cwd=<real> would_prompt=<yes|no>`；真跑 `opened[]` 保留原文 + `promptSent`。
- `test/boot.mjs` 40 断言（新增「dry-run 不真发」「prompt 原文/promptSent」）。

真跑读数（v0.16.0，不真开）：3 条全 `would_prompt=yes`；`--json` liveBefore=0 willOpen=3 liveAfter=3；无 expired/missing_dir。

timer 状态：`is-enabled`=enabled（timers.target.wants 软链在），**未 start** —— `OnBootSec=90s` 已过，
start 会立刻真开 3 个会话+发 3 条 prompt；留待下次开机验证，或用户点头后手动 `systemctl --user start pi-hub-boot.service`。

## 收口（2026-12-08 09:3x）

- 复核通过后 agent 把 `a785d45` 随发版推到 origin：hub **v0.16.1**（commit `4132977`）在跑，`/v1/health` = 0.16.1 / live=0 / lock=builtin；本仓 `git status` 干净、ahead=0。
- `pi-hub-boot.timer`：enabled（timers.target 软链在）/ inactive —— 等下个开机周期看 `journalctl --user -u pi-hub-boot.service` 的三行 `BOOT ok …prompt=sent`。
- 文档/记忆：`docs-health --brief` → 0 FAIL / 0 WARN / 0 NOTE（184 文档 / 16 项目）；paseo 备份指针已随清理改掉。
- 遗留（不阻塞）：`automation --check` 还剩 1 条 `~/litellm/local-hooks/output_validator.py` 报「孤儿脚本」——是工具误报（它被 `proxy_hook.py` import，且是生产接线路径），脚本名不带 `lib-` 前缀所以没被当库。

## 结案（2026-12-09，经 mailbox 与 hub 会话核对；证据 `../residual-round9-20261209/lanes/h1/REPLY.md`）

- `pi-hub boot --dry-run`（hub v0.22.x）：4 个配置 cwd（Median / y700-elden / lobcorp-remake-rs / limbus-auto）
  全部 `would_prompt=no`；`GET /v1/sessions?live=1` → live=1、cwd=`/home/xuqianhui`（不在这 4 个里）⇒ live 判定与实测一致。
- boot 文档已收口：CHANGELOG v0.22.0（serve/boot 转 internal、`pi-hub-boot.{service,timer}`）+ boot 标记段
  （`PI_HUB_BOOT`、`boot_env=unsupported/attached`）；README 维护者段有对应条目。
- 顺带：hub 已显式 export `PI_HUB_UPLOAD_DIR`（`pi-hub install` 写入 `hub.env` + unit），pi 子进程经 `liveSessionEnv()` 继承。
- 剩余唯一环境门：下次真开机后看 `journalctl --user -u pi-hub-boot.service` 是否三行 `BOOT ok …prompt=sent`（人工/时间门，无需代码）。
