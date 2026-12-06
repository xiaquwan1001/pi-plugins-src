# 已归档仓库（2026-12-05 建立，2026-12-05 晚修正）

## 结论

`pi-auto` 只收敛**无人值守持续自动化**这一件事。原独立自研插件**不并入**本仓，各自保留独立 GitHub 仓与
`~/pi-plugins/<name>` 独立 git 工作区。

## 只剩一个归档仓

| 仓库 | 状态 | 说明 |
|---|---|---|
| `xiaquwan1001/pi-wechat-assistant-plus` | archive（保留） | 已被 `pi-wechat-gateway` 取代；本地备份 `~/backups/pi-plugins-prune-20261204-204334/`，可删 |

## 已撤销的归档（2026-12-05 晚）

`pi-agent-handoff`、`pi-wechat-gateway`、`pi-context-readout`、`pi-file-write-guard`、`pi-review-chain`、
`pi-sub-view`、`pi-session-lock`、`pi-mailbox`、`pi-web-search-local`、`pi-firefox-browser-prompt`、
`pi-sessions-index`（2026-12-06 退役：原生 picker 已支持 scope=all + 排序）—— 全部 `unarchive`；源码仍以各仓自身为准，本仓不再保留 `plugins/` 快照。

## 评估后不采用：agents-cron（2026-12-05）

评估舱 `~/pi-orch-lab`（2026-12-04 立）试验过用第三方 `agents-cron` 0.18.2 做「间隔型任务 + 隔离 Task Session」，
**结论：不并入 pi-auto，整个 cron 层退役**。

| 证据 | 读数（退役前最后状态） |
|---|---|
| 任务 | 3 条，projectDir 全是 `~/pi-orch-lab`：`lab-noop` 每 30min（enabled，成功 31 次、输出 NOOP）、`lab-loop` 每 24h（disabled）、`lab-1m` 每 60s（disabled） |
| 实际价值 | 唯一 enabled 的是 noop 心跳，没有产生任何真实工作 |
| 与 pi-auto 的关系 | `~/.pi/agent/state/auto/plan.json` 4 个项目均与评估舱无关；pi-auto 的 `schedules` 只有 `once`/每天固定时刻 |
| 结论 | 间隔型任务本仓不做（不做 interval 语义），常驻项目会话已由 pi-auto 覆盖 ⇒ agents-cron 无存在理由 |

处置：`systemctl --user disable --now pi-agents-cron.timer`；unit 移入 `~/pi-plugins/archive/systemd/`；
`~/.agents/cron` 与 `~/pi-orch-lab` 归档到 `~/archive/agents-cron-eval-20261205/`（可整包删除）。

## 保留（不归档）

- `xiaquwan1001/pi-auto`：本仓（无人值守自动化）。
- `xiaquwan1001/pi-agent-config`：个人配置，不是插件。
- `xiaquwan1001/pi-archimedes`、`xiaquwan1001/pi-subagents`：上游 fork。
