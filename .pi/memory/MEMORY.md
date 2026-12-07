# pi-plugins（本机自制 pi 插件统一入口）

**物理位置（唯一）**：`~/pi-plugins/<name>`，17 个项目各自是独立 git 工作区；注册表 SSOT = `registry.tsv`（8 列：name/group/path/legacy/repo/install/status/summary），改完 `pi-plugins refresh` 重建 `README.md` + `sessions.md` 并认领新会话。

**过渡软链（2026-11-27 搬迁）**：老路径全部保留为指向 `~/pi-plugins/*` 的软链 —— `~/pi-loop-core`、`~/pi-agent-handoff`、`~/pi-file-write-guard`、`~/pi-extras`、`~/pi-archimedes`、`~/pi-wechat-assistant-src`、`~/pi-wechat-assistant-patches`、`~/pi-extensions`、`~/pi-fabric-resume`、`~/pi-web-remote`、`~/.pi/agent/extensions/{web-search,pi-mailbox,firefox-browser-prompt}`、`~/.pi/agent/local-packages/provider-manager`、`~/.pi/boot-agents`。⇒ 记忆/技能/AGENTS.md/systemd 里的旧引用无需改动；核对用 `pi-plugins legacy`。搬迁清单与回滚依据：`~/backups/pi-plugins-move-20261127-213434/MANIFEST.json`。2026-12-06 已删：`~/pi-sessions-index`（插件退役 + 目录归档）、`~/.pi/agent/extensions/{session-lock.ts,sudo-ttl.ts}`（改 settings.packages）。

**2026-12-07 重定位：单写者锁 → 会话完整性**：`pi-session-lock` 0.7.2 + `pi-session-follow` 0.1.2 整体删除（git 历史可回滚），替代物是 `pi-session-integrity`（settings 已改指 `../../pi-plugins/pi-session-integrity`）。口径：**不持锁、不弹窗、不拦输入**，只做增量影子副本 `<agentDir>/session-history/<sha>/shadow.jsonl` + 尾行半行修复 + 影子/快照恢复 + `salvage` 抢救「崩溃半行粘连」+ `baseline` 全库铺开（4533 个 / 2.3 GB / 4.3 s）+ `prune` 盘点孤儿影子。命令 `/session-integrity*`（`/session-guard*` 别名）。npm latest = 0.3.0。依据：实测（稳态）4534 个会话里 **34 个损坏**（30 个含 NUL 行、4 个有不可解析行），pi 加载时静默跳过 —— 这些锁一条都管不到（评估早期报的 97 里约 63 个只是活进程正在追加的瞬时态；NUL 段另有 `stability-sentinel` 会截掉）。pi-hub 已回落到自带 `session-lock-fallback.mjs`（`pi-hub doctor` 显示 `session lock: fallback`，`no-plugin`/`lock-fallback` 测试全过），**不要**再重装 pi-session-lock。

**会话归属**：相关会话**实体**在 `~/.pi/agent/sessions/--home-xuqianhui-pi-plugins--/`（清单 `.pi-plugins-sessions.json`），它们原 slug 目录里留同名软链，所以在老目录 `pi --resume` 也照样看得见；子代理 run 内 `session.jsonl` 不搬（父会话要靠它续）。`cd ~/pi-plugins && pi` 的 `/resume` 只列这些（58 条）。

**settings.json 已改指新路径**：`../../pi-plugins/pi-agent-handoff`、`../../pi-plugins/pi-extras/packages/model-speed`、`../../pi-plugins/pi-wechat-assistant-src`，以及 `subagents.defaultSubagentOnlyExtensions` 的绝对路径。

**验收口径**：`pi list` 能解析全部 packages；`pi -p --no-session "..."` 回 `SMOKE-OK`（扩展全加载）；`pi-plugins doctor`+`legacy` 全绿；四个自研仓 `npm test`/`npm run smoke` 过（loop-core 16、agent-handoff 18、file-write-guard 44、extras 22 checks）。
