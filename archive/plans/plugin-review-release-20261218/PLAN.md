# PLAN —— plugin-review 修复批发版（2026-12-18）

> 目的：把 `3492efa` 修复批（9 包 README/reload-queue 源码；+ 上轮 reviewer 两条 P2 备注）落成 npm 新版本，满足「门绿 → commit → tag → git-dual-push → 发版 → 回填再推 → verify --content」。
> 版本不动大版本：9 包各 patch bump；`pi-plugin-kit` 0.6.2 仅 README 变化，消费方仍 pin 0.6.1（无需 repin 级联）。

## 1. 版本账

| 目录 | npm 名 | 旧 → 新 | 内容 |
|---|---|---|---|
| pi-session-integrity | pi-session-integrity | 0.10.0 → 0.10.1 | README 排障章节（doc-only） |
| pi-mailbox | pi-mailbox | 0.12.0 → 0.12.1 | README 排障章节（doc-only） |
| pi-auto | pi-auto-unattended | 5.3.0 → 5.3.1 | README 排障章节（doc-only） |
| pi-undo | pi-undo-stack | 0.1.6 → 0.1.7 | README 环境变量说明（doc-only） |
| pi-plugin-kit | pi-plugin-kit | 0.6.1 → 0.6.2 | README 限制/排障（doc-only，消费方保持 pin 0.6.1） |
| pi-hub-status | pi-hub-status | 0.2.0 → 0.2.1 | README 排障章节（doc-only） |
| pi-peer-agent | pi-peer-agent | 0.5.0 → 0.5.1 | README 排障章节（doc-only） |
| pi-plugins-ecosystem | pi-plugins-ecosystem | 0.3.4 → 0.3.5 | README env/limits/排障 + catalog 刷新（9 包新版本 + 自版本） |
| pi-reload-queue | pi-reload-queue | 0.2.0 → 0.2.1 | 正常路径 audit 事件（tool/queued/dispatched/immediate）+ 4 测试（20→24）+ README env/排障 |

## 2. 并行 lane 表

| lane | 内容 | 范围/边界（只许改这些文件） | 验收 / gate |
|---|---|---|---|
| R | 版本/CHANGELOG/catalog/registry 预发版（含 ecosystem 测试硬编码版本同步、reload-queue 用例数 20→24）；不 commit/push/publish/tag | 上表 9 包的 `package.json`、`CHANGELOG.md`；`pi-plugins-ecosystem/catalog.json`、`pi-plugins-ecosystem/test/*.mjs`；`registry.tsv`；`README.md`/`sessions.md`（若 `pi-plugins refresh` 重生成） | R1 `bash tools/verify.sh --tests` 全绿；R2 `node scripts/check-catalog.mjs` PASS；R3 `bash scripts/check-release-face.sh --offline` PASS |
| P | 父会话：commit → tag（9 个 `<npm>@<ver>`）→ git-dual-push → `~/bin/npm-pub publish -w <dir>` → 复核 registry → `verify --content` → 回填 `registry.tsv` 状态列 + `settings.json` extensionChangelogVersions + `pi-plugins refresh` → 再 commit/push | tag、npm registry、`registry.tsv`、`~/.pi/agent/settings.json`、`README.md`/`sessions.md`、`.pi/plans/plugin-review-release-20261218/**` | P1 9 包 `npm-pub view` 版本落地；P2 `bash scripts/check-release-face.sh --content` 全过；P3 两远端 main+tags 同步；P4 reviewer 复核 PASS |

## 3. 口径

- 发布三条硬线：tag 已存在则停；版本提交只含版本文件（本批修复内容已在 3492efa 单独提交）；门红立即停报。
- 发版后 `--content` 必须过（同版本 tarball ↔ 本地 pack 逐字节），不算「发完」。
- 更新 `~/.pi/agent/settings.json` 的 `extensionChangelogVersions` 只改已加载的 6 个包（pi-auto/pi-mailbox/pi-session-integrity/pi-undo/pi-reload-queue/pi-peer-agent）对应版本。
