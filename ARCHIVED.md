# 已归档仓库 / 待删除清单（2026-12-05）

GitHub 只保留 `xiaquwan1001/pi-auto` 一个自研 pi 插件仓。以下仓库已 **archive**（只读），
源码快照已进本仓 `plugins/<name>/`，可以安全删除。

## 已归档（可删）

| 仓库 | 快照 |
|---|---|
| `xiaquwan1001/pi-agent-handoff` | `plugins/pi-agent-handoff/` |
| `xiaquwan1001/pi-wechat-gateway` | `plugins/pi-wechat-gateway/` |
| `xiaquwan1001/pi-context-meter` | `plugins/pi-context-meter/` |
| `xiaquwan1001/pi-file-write-guard` | `plugins/pi-file-write-guard/` |
| `xiaquwan1001/pi-review-chain` | `plugins/pi-review-chain/` |
| `xiaquwan1001/pi-sub-view` | `plugins/pi-sub-view/` |
| `xiaquwan1001/pi-session-lock` | `plugins/pi-session-lock/` |
| `xiaquwan1001/pi-mailbox` | `plugins/pi-mailbox/` |
| `xiaquwan1001/pi-web-search-local` | `plugins/pi-web-search-local/` |
| `xiaquwan1001/pi-firefox-browser-prompt` | `plugins/pi-firefox-browser-prompt/` |
| `xiaquwan1001/pi-sessions-index` | `plugins/pi-sessions-index/` |
| `xiaquwan1001/pi-wechat-assistant-plus` | `plugins/pi-wechat-assistant-plus/`（已退役，仅历史） |

## 保留（不删）

- `xiaquwan1001/pi-auto`：唯一自研插件仓。
- `xiaquwan1001/pi-agent-config`：个人配置，不是插件。
- `xiaquwan1001/pi-archimedes`、`xiaquwan1001/pi-subagents`：上游 fork，跟 PR 用。

## 删除命令（用户执行）

```bash
for r in pi-agent-handoff pi-wechat-gateway pi-context-meter pi-file-write-guard \
         pi-review-chain pi-sub-view pi-session-lock pi-mailbox \
         pi-web-search-local pi-firefox-browser-prompt pi-sessions-index \
         pi-wechat-assistant-plus; do
  gh repo delete "xiaquwan1001/$r" --yes
done
```

## 反悔（取消归档）

```bash
gh repo unarchive xiaquwan1001/<repo> --yes
```
