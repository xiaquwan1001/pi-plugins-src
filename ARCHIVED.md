# 已归档仓库（2026-12-05 建立，2026-12-05 晚修正）

## 结论

`pi-auto` 只收敛**无人值守持续自动化**这一件事。原独立自研插件**不并入**本仓，各自保留独立 GitHub 仓与
`~/pi-plugins/<name>` 独立 git 工作区。

## 只剩一个归档仓

| 仓库 | 状态 | 说明 |
|---|---|---|
| `xiaquwan1001/pi-wechat-assistant-plus` | archive（保留） | 已被 `pi-wechat-gateway` 取代；本地备份 `~/backups/pi-plugins-prune-20261204-204334/`，可删 |

## 已撤销的归档（2026-12-05 晚）

`pi-agent-handoff`、`pi-wechat-gateway`、`pi-context-meter`、`pi-file-write-guard`、`pi-review-chain`、
`pi-sub-view`、`pi-session-lock`、`pi-mailbox`、`pi-web-search-local`、`pi-firefox-browser-prompt`、
`pi-sessions-index` —— 全部 `unarchive`；源码仍以各仓自身为准，本仓不再保留 `plugins/` 快照。

## 保留（不归档）

- `xiaquwan1001/pi-auto`：本仓（无人值守自动化）。
- `xiaquwan1001/pi-agent-config`：个人配置，不是插件。
- `xiaquwan1001/pi-archimedes`、`xiaquwan1001/pi-subagents`：上游 fork。
