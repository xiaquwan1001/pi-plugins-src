# pi-plugins（本机自制 pi 插件统一入口）

**物理位置（唯一）**：`~/pi-plugins/<name>`，17 个项目各自是独立 git 工作区；注册表 SSOT = `registry.tsv`（8 列：name/group/path/legacy/repo/install/status/summary），改完 `pi-plugins refresh` 重建 `README.md` + `sessions.md` 并认领新会话。

**过渡软链（2026-11-27 搬迁）**：老路径全部保留为指向 `~/pi-plugins/*` 的软链 —— `~/pi-loop-core`、`~/pi-agent-handoff`、`~/pi-file-write-guard`、`~/pi-extras`、`~/pi-archimedes`、`~/pi-wechat-assistant-src`、`~/pi-wechat-assistant-patches`、`~/pi-extensions`、`~/pi-fabric-resume`、`~/pi-web-remote`、`~/.pi/agent/extensions/{web-search,pi-mailbox,firefox-browser-prompt}`、`~/.pi/agent/local-packages/provider-manager`、`~/.pi/boot-agents`。⇒ 记忆/技能/AGENTS.md/systemd 里的旧引用无需改动；核对用 `pi-plugins legacy`。搬迁清单与回滚依据：`~/backups/pi-plugins-move-20261127-213434/MANIFEST.json`。2026-12-06 已删：`~/pi-sessions-index`（插件退役 + 目录归档）、`~/.pi/agent/extensions/{session-lock.ts,sudo-ttl.ts}`（改 settings.packages）。

**2026-12-07 再定位：会话完整性 → 多进程同写守卫**：`pi-session-integrity` 0.4.0 停写 `session-history/` 每个会话一份的影子副本（本机旧库 2026-12-07 已 `legacy --purge` 删除：4564 个目录 / 2.26 GB），`CORE_API_VERSION` 1→2（删 `sync`/`syncAll`/`restore`/`salvageFile`/`pruneShadows`）。依据：硬件已稳（崩溃损失口径过时）+ 断电损失由夜间收尾 agent（`pi-auto`）兜，副本没有收益。新口径：只在「同一份会话文件可能被两个进程同时追加」时动 —— claim 心跳（`session-integrity/claims/<key>-<pid>.json`，pid+starttime 校验、一进程一文件）+ `/proc` 写 fd（只认 O_WRONLY/O_RDWR）为硬信号，命中才告警一次 + 一份分歧点快照 + `session_before_switch` 拒绝切进（可关）；空闲期增长/截短为软信号只报告。`ctx.fork` 只在命令上下文可用 ⇒ 让位是真手动的 `/session-integrity-fork`。0.4.1 修 `/reload` 崩溃：pi 的 reload 只重编扩展不清 ESM 缓存，扩展已改为按 core.mjs 的 mtime 变 URL 动态 import（静态值 import 会拿到旧 core）。

**会话归属**：相关会话**实体**在 `~/.pi/agent/sessions/--home-xuqianhui-pi-plugins--/`（清单 `.pi-plugins-sessions.json`），它们原 slug 目录里留同名软链，所以在老目录 `pi --resume` 也照样看得见；子代理 run 内 `session.jsonl` 不搬（父会话要靠它续）。`cd ~/pi-plugins && pi` 的 `/resume` 只列这些（58 条）。

**settings.json 已改指新路径**：`../../pi-plugins/pi-agent-handoff`、`../../pi-plugins/pi-extras/packages/model-speed`、`../../pi-plugins/pi-wechat-assistant-src`，以及 `subagents.defaultSubagentOnlyExtensions` 的绝对路径。

**验收口径**：`pi list` 能解析全部 packages；`pi -p --no-session "..."` 回 `SMOKE-OK`（扩展全加载）；`pi-plugins doctor`+`legacy` 全绿；四个自研仓 `npm test`/`npm run smoke` 过（loop-core 16、agent-handoff 18、file-write-guard 44、extras 22 checks）。

**本机 SSOT 边界（2026-12-09 A3-04/05）**：根 `README.md`/`sessions.md`/`registry.tsv` 与 `.pi/memory`、`.pi/plans`、`archive/` 是**本机数据，只进私有仓** —— 公开面由 `scripts/export-public-snapshot.sh` 剔除（后两者）或重新生成（README）。
所以**不要为了「脱敏」手改生成物**：`README.md`/`sessions.md` 由 `build.py` 按 registry 生成，手改会直接破坏 `build.py --check`（rc=1 漂移）与 SSOT；要改内容改 `registry.tsv` 再 `pi-plugins refresh`。
同理，`docs/demo.png` 这类「渲染成像素的本机数据」由 `.pi/bin/demo-shots.sh` 在消毒环境（`HOME=/tmp/pi-demo-home` + 只装本包的 agentDir）重渲染，而不是 P 图。

**坑（2026-12-10，CI 实测）**：`pi-file-write-guard` 的 `bash_mutation` 把 `$TMPDIR` + `/tmp` + `/var/tmp` 都当临时根
（`src/bashgate.ts:defaultTmpDirs()`）⇒ **夹具别放 `/tmp`**：任何「在 /tmp 造既有文件再断言被拦」的用例在本机会绿
（`TMPDIR=~/.cache/pi-tmp` 时 /tmp 不在根内）、在 CI 上必红（`TMPDIR` 未设 ⇒ 工作区就在 /tmp ⇒ 被豁免）。
写这类用例一律 `mkdtempSync(join(<包根>, ".tmp-tests", …))` 并在 `after()` 清理（`pi-file-write-guard/test/guard.test.ts` 是范式）。
同一条口径也适用于写「断言写入/拦截」类门禁的外部仓（hub 侧已采纳）。
