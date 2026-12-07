# CHANGELOG

## 0.4.0 — 2026-12-07

- **重定位：会话历史镜像 → 多进程同写守卫**。删掉每个会话一份的影子副本（`sync`/`syncAll`/`baseline`/
  `restore`/`salvageFile`/`pruneShadows`/快照归档），`CORE_API_VERSION` 1 → 2。
  依据：硬件已稳（崩溃损失口径过时），断电损失由夜间收尾 agent（`pi-auto`）兜；2.3 GB 全库镜像没有收益。
- 新增 claim 心跳（`session-integrity/claims/<key>-<pid>.json`，一进程一文件，pid + starttime 校验，
  过期/进程退出即失效；token 只删自己的登记）。
- 新增 `/proc` 写者检测：只看 O_WRONLY/O_RDWR 的 fd（只读者不算），只抓长持有者。
- 新增「空闲期增长/截短」软信号：**只报告不行动**（pi 自己也可能追加，误报代价高）。
- 冲突时的临时措施：一条告警 + 一份分歧点快照（`conflicts/<key>/<ts>-divergence.jsonl.gz`，同 episode 幂等）
  + `session_before_switch` 拒绝切进「正被别人写」的会话（`PI_SESSION_INTEGRITY_CANCEL_SWITCH=off` 可关）
  + 命令 `/session-integrity-fork` 让位到新会话文件（事件钩子拿不到 `ctx.fork`，这一步只能由命令触发）。
- 命令：`/session-integrity`、`-check`、`-fork`、`-conflicts`、`-legacy`、`-audit`；
  `-restore`/`-prune` 随副本机制退役（`/session-guard*` 别名保留）。
- CLI：`status|scan|claims|conflicts|legacy|audit|inspect|repair`；`legacy --purge` 才删旧影子库（默认 dry-run）。
- 保留：尾半行修复（只截最后一条没写完的行，孤儿字节落 `repairs/`），以及只读的 `inspect`/`audit`。
- 测试重写为 23 项：真子进程 claim/PROC 判定、快照幂等、软信号不动手、修尾不留副本、旧库清理，真 pi e2e 两条。

## 0.3.0 — 2026-12-07

- 命令正名 `/session-integrity*`（`-check` / `-restore` / `-audit` / `-prune`），`/session-guard*` 保留为别名。
- 环境变量正名 `PI_SESSION_INTEGRITY_*`；`PI_SESSION_GUARD_*` 仍被接受（新前缀优先）。
- 新增 `pruneShadows()` / CLI `prune`：盘点影子库，孤儿影子（原会话已删）默认只报告，显式 `--delete-orphan-days N` 才删。

## 0.2.0 — 2026-12-07

- `baseline`：给整个已有会话库一次性建影子（只读原文件；本机 4533 个 / 2.3 GB / 4.3 s，幂等）。
- 新鲜度闸 `PI_SESSION_INTEGRITY_FRESH_MS`（默认 5 s）：修尾/整份抢救对刚被写过的文件不动，
  `audit` 把这类文件单列 `writing`。

## 0.1.0 — 2026-12-07

首个版本：以「会话历史完整性」取代单写者锁。

- `core.mjs`：增量影子副本（只追加完整行）、`meta.json` 原子写、缩水/换 inode 时归档旧影子并重建基线。
- `repairTail()`：把不完整的尾行孤儿字节先落证，再截到最后一个 `\n`（阻止「半行 + 新 JSON 粘连」）。
- `inspect()`：NUL 行 / 不可解析行 / 可抢救行 / 尾半行。
- `salvageLine()` / `salvageFile()`：抢救「崩溃半行 + 下一次追加」粘连出的完整条目（dry-run 默认）。
- `restore()`：影子 + 快照按 `id` 去重重建，默认写新文件，`--in-place` 先备份。
- `auditSessions()`：离线全库扫描，出损坏/可恢复清单。
- 扩展：`session_start` 自检+追平、`agent_settled` / 每 30 s / `session_before_compact` / `session_shutdown` 同步；
  `session_before_switch` 在打开目标会话前修尾 + 抢救粘连行（不 cancel 切换）；
  命令 `/session-guard`、`/session-guard-check`、`/session-guard-restore`、`/session-guard-audit`。
- CLI：`pi-session-integrity status|audit|inspect|sync|baseline|repair|salvage|restore`。
- 新鲜度闸（`PI_SESSION_INTEGRITY_FRESH_MS`，默认 5 s）：`repairTail` / `salvageFile --write` 对刚被写过的文件
  一律不动（否则会截掉活进程正在追加的行）；`audit` 把这类文件单列为 `writing`，不计入损坏。
- **不持锁、不弹窗、不拦输入**（无 `input` / `user_bash` / `agent_start` 钩子，静态单测钉住）。
- 退役：`pi-session-lock` 0.7.2 与 `pi-session-follow` 0.1.2（本仓库同批删除；pi-hub 自动回落到自带的
  `session-lock-fallback.mjs`，`lockSource=fallback`，非错误）。
