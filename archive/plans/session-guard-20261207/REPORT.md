# REPORT: pi-session-integrity 落地（旧锁整体退役）

日期：2026-12-07 · 计划：`PLAN.md`（同目录）· 提交：见 `git log -1`

## 1. 结论（数字先）

| 项 | 结果 | 出处 |
|---|---|---|
| 新包 | `~/pi-plugins/pi-session-integrity` 0.1.0（npm 包名同目录名；`pi-session-guard` 被别人占用）（core 663 行 / 扩展 296 行 / CLI 190 行） | `wc -l` |
| 单测 + 真 pi e2e | **22 pass / 0 fail**（含真起 `pi --mode rpc -ne -e` 的 e2e，1.1 s） | `npm test -w pi-session-integrity` |
| typecheck | 0 error | `npm run typecheck`（根） |
| 旧包 | `pi-session-lock` 0.7.2 + `pi-session-follow` 0.1.2 **已 git rm**（历史可回滚） | `git status` |
| 全库审计（真实数据，稳态） | 4534 个会话 / 2280.5 MB：**损坏 34**（30 个文件含 NUL 行、4 个文件有不可解析行），正在写 0，34 个都已建影子 | `pi-session-integrity audit` |
| 存量基线 | `baseline` 4533 个会话 → 4466 个影子 / 2,390,871,861 B / **4.3 s**；重跑幂等（appendedBytes=0） | `pi-session-integrity baseline --quiet` |
| 真机影子 | 一次真实 `pi -p` 会话：影子 56,907 字节 = 原文件 56,907 字节（完整镜像） | `pi-session-integrity status <file>` |
| pi-hub 回落 | `session lock: fallback`；`no-plugin.mjs` 16 pass、`lock-fallback.mjs` OK | `pi-hub doctor`、`node test/*` |
| 接线 | `pi-plugins doctor` 整体正常；`docs-health` 0 FAIL；mailbox 契约 `C1`/`C4` 改指后 18 pass | 各命令 |

## 2. 设计（为什么不是锁）

- 本机实测的损失类型是「进程被杀/掉电/块清零/部分写」，锁在语义上管不到；锁防的双写会退化成「树多一根分支」，`/tree` 可见且影子把两边写入都留住。
- 因此扩展**没有任何 `input` / `user_bash` / `agent_start` 钩子**（`test/salvage.test.mjs` 用静态不变量钉住），只有 4 个会话边界钩子 + 30 s 定时。
- 唯一会改原始文件的动作：`repairTail()`（先落证再截掉不完整尾行）。

## 3. 落地面

- `pi-session-integrity/core.mjs`：`sync` / `inspect` / `repairTail` / `salvageLine` / `salvageFile` / `restore` / `auditSessions`；`CORE_API_VERSION = 1`。
- `extensions/session-guard.ts`：`session_start` 自检+追平、`agent_settled`、每 30 s、`session_before_compact`、`session_shutdown`；命令 `/session-guard{,-check,-restore,-audit}`。
- `bin/pi-session-integrity.mjs` + `~/.pi/agent/bin/pi-session-integrity` 软链；`audit` 退出码 2 = 发现损坏。
- `settings.json` packages 改指；`registry.tsv` 换条目；根 `package.json` workspaces、根 `tsconfig.json` include 同步。
- `pi-mailbox`：`contract-check.mjs` 去掉 lock/follow 两个转出出口，`C4` 改验 guard 的 `CORE_API_VERSION`；`contract.test.mjs` 删 follow 写方对拍。

## 4. 已知残余（不掩盖）

- 影子与原始文件同盘：扛不住整盘/家目录丢失（README「边界」写明）。
- **口径修正（重要）**：评估时报的「97 损坏 / 64 个尾部清零」把两类东西混在一起了 ——
  ①当时有 ~63 个文件只是**活进程正在追加**（`tailPartial` 是瞬时态，不是损坏）；
  ②`stability-sentinel`（`~/.local/share/stability-sentinel/nul-hits.log`，2026-12-07T18:18 那次扫描）
  会把 NUL 段**截掉**，所以 89 → 31 个含 NUL 的文件是它治的，不是本包。
  由此补了一道**新鲜度闸**（`PI_SESSION_INTEGRITY_FRESH_MS`，默认 5 s）：`repairTail` / `salvageFile --write`
  对 mtime < 5 s 的文件一律不动，`audit` 把它们单列 `writing`，避免「修一个正在被写的文件」。
- 已被 NUL 清零的字节不可逆；能救的是同一行里被粘连的完整条目（`salvage`）。
- `~/.pi/agent/session-locks/` 里旧锁目录仍在（无人再读；hub 回落实现按需自建/回收），本批未动。
- 新包已发布：`npm-pub publish` → `pi-session-integrity@0.1.0`（dist-tag latest，registry 复核过；`npm i` + bin + `import` 三项实测通过）。
- 旧包 npm 版本（`pi-session-lock@0.7.2`、`pi-session-follow@0.1.2`）仍在 registry 上：deprecate/unpublish 命令已交用户执行（2FA 人工步骤）。
