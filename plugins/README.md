# plugins/ —— 原独立仓的源码快照

2026-12-05 起 GitHub 只保留一个自研 pi 插件仓 `pi-auto`。这里是从各独立仓 `git archive HEAD` 导出的**源码快照**
（含历史提交内容，不含 `.git`）；本地开发仍在 `~/pi-plugins/<name>` 的独立 git 工作区，推送/回滚照旧。

| 目录 | 原仓库 | 说明 |
|---|---|---|
| `pi-agent-handoff/` | `xiaquwan1001/pi-agent-handoff` | session_handoff |
| `pi-wechat-gateway/` | `xiaquwan1001/pi-wechat-gateway` | 微信 iLink 网关 |
| `pi-context-meter/` | `xiaquwan1001/pi-context-meter` | context_usage + /context |
| `pi-file-write-guard/` | `xiaquwan1001/pi-file-write-guard` | 写回保护 |
| `pi-review-chain/` | `xiaquwan1001/pi-review-chain` | xq.review-chain workflow |
| `pi-sub-view/` | `xiaquwan1001/pi-sub-view` | 子代理会话实时渲染 |
| `pi-session-lock/` | `xiaquwan1001/pi-session-lock` | 单会话单写者锁 |
| `pi-mailbox/` | `xiaquwan1001/pi-mailbox` | 文件信箱注入 |
| `pi-web-search-local/` | `xiaquwan1001/pi-web-search-local` | 多后端搜索/抓取 |
| `pi-firefox-browser-prompt/` | `xiaquwan1001/pi-firefox-browser-prompt` | 浏览器指引懒加载 |
| `pi-sessions-index/` | `xiaquwan1001/pi-sessions-index` | 会话索引 / sessidx |
| `pi-wechat-assistant-plus/` | `xiaquwan1001/pi-wechat-assistant-plus` | 已退役的旧增强层（仅历史） |

- 快照清单与提交号：`MANIFEST.tsv`。
- 各目录保留自己的 `package.json`/README/测试；不在本仓根做 npm workspace 聚合，避免和 `pi-auto` 自身包冲突。
- 上游 fork（`pi-archimedes`、`pi-subagents`）不在快照内，仍保留原 fork 仓以便跟上游/提 PR。

## 更新快照

本地插件仓改完、提交后：

```bash
cd ~/pi-plugins/pi-auto
scripts/sync-plugin.sh pi-mailbox     # 或 --all
git add plugins/pi-mailbox plugins/MANIFEST.tsv
git commit -m "chore(plugins): sync pi-mailbox @ <commit>" && git push
```

- 快照只含**已提交**内容（`git archive HEAD`），未提交改动不会进本仓。
- 原独立仓已 archive，`git push` 会失败；新改动在本地仓提交后，用上面的 sync 流程进 `pi-auto`。
- `MANIFEST.tsv` 记录每个目录对应的原仓库与提交号；`--list` 看可用名字。
