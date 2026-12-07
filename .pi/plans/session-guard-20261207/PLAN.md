# PLAN: 退役 pi-session-lock / pi-session-follow，改为 pi-session-integrity（会话完整性保护）

## 0. 决策（2026-12-07，用户口径）

- 重心不是锁，是**会话历史不丢**；**不能过分阻碍使用**。
- 旧的「锁 + 冲突弹窗 + fork/跟随/让锁」整套退役，不再以锁为中心。
- 保留的唯一降级面：pi-hub 自带 `session-lock-fallback.mjs`，插件删掉后 hub 自动走 fallback（`lockSource=fallback`，非 error）。需跑 `pi-hub doctor` + `npm test` 核。

## 1. 本机实测（评估依据，2026-12-07）

- 5419 个会话文件 / 2.94 GB；**89 个含 NUL 空洞**（95 行不可解析、119,665 字节），**60 个尾部被清零＝最后一条消息已丢**（时间分布 11 月 82 / 12 月 7）。
- pi 加载时对坏行**静默跳过**（`session-manager.js:328 loadEntriesFromFile` → `parseSessionEntryLine` 返回 null），无告警。
- 追加走 `appendFileSync`（`session-manager.js:842`），非原子；崩溃留半行，下次追加把半行和新 JSON 粘连。
- 全文件重写只有 3 处：空文件初始化、`migrateToCurrentVersion`（本机仅 1 个 v1 文件）、`createBranchedSession`（写新文件）；**compaction 是追加，不重写**（旧 README 的立论在 1.8.0 已过期）。
- 旧包规模：extensions 857 行 + core 593 行 + pi-session-follow 804 行 + 8 个 e2e；锁目录 6 个活锁、无双写证据。

## 2. 新包 pi-session-integrity

### A. core.mjs（纯函数，可离线测）
- 影子副本 `<agentDir>/session-history/<sha256(realpath)[:32]>/shadow.jsonl`：
  `session_start` 记 `(dev,ino,size)`；只追加**新增的完整行**（不吞半行）；`meta.json` 原子写。
- 缩水/换 inode ⇒ 旧 shadow 归档 `snapshots/<ts>-<reason>.jsonl.gz`，按当前文件重建基线。
- `repairTail()`：尾行不完整 ⇒ 先把孤儿字节存 `snapshots/<ts>-tail-orphan.bin`，再把原文件截到最后一个 `\n`，同步修正 meta（消灭「半行粘连」）。
- `inspect()`：NUL 行 / 不可解析行 / 尾残 / 行数（扫描上限可配）。
- `restore()`：shadow + 全部 snapshot（含 .gz）按 id 去重重建，默认写**新文件**，不动原文件。
- `auditSessions()`：离线扫全库，出「损坏 / 可恢复 / 来源」清单。

### B. extensions/session-guard.ts（只报不拦）
- 钩子：`session_start`（自检+修复+追平）、`agent_settled` / `session_before_compact` / `session_shutdown` / 30s 定时（增量同步）。
- **没有 `input` / `user_bash` / `agent_start` 钩子**：一条写入都不拦，一次弹窗都不弹。
- 命令：`/session-guard`（状态）、`/session-guard-check`（立即自检+修复+同步）、`/session-guard-restore`（恢复到新文件，打印 `pi --session` 用法）。

### C. bin/pi-session-integrity（离线入口）
`status | audit [--json] | inspect <session> | restore <session> [--out|--in-place] | sync <session>`

### D. 验收（gate）
- `node --test test/*.test.mjs`：基线/增量/半行/缩水归档/NUL/修复/恢复/去重/审计。
- 真 pi e2e：造一个「半行 + NUL」会话，`-ne -e` 起 rpc ⇒ 尾已修、shadow 已建、NUL 有告警，且**输入不被拦**。
- `pi -p --no-session` 冒烟 0 error；`pi-plugins doctor` 全绿。

## 3. 退役清单
- `git rm -r pi-session-lock pi-session-follow`（历史留在 git；本机 `~/.pi/agent/session-locks` 清空）。
- `settings.json`：`../../pi-plugins/pi-session-lock` → `../../pi-plugins/pi-session-integrity`；版本键同步。
- 根 `tsconfig.json` include 换包名；`registry.tsv` 换条目；`pi-plugins refresh`。
- pi-mailbox 文档/契约里「pi-session-follow/lock 复用」的表述改成事实（只读跟随已退役）。
