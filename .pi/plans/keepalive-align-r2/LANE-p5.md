# LANE-p5（P-5：全部消费方对 pi-auto-core 依赖统一 `^0.4.0`）

**状态**：完成（gate p5 全绿）｜**基线**：`34129f7`（P-1 已提交，pi-auto-core 0.4.0 本地未发布）｜**lane**：P-5（keepalive-align-r2 plugin 侧）
**上游依据**：`/home/xuqianhui/pi-hub/.pi/plans/session-keepalive-align-r2/{DECISIONS-R2.md（Q7）,IMPL-PLAN.md §3 P-5}` + 本仓 `.pi/plans/keepalive-align-r2/{PLAN.md,expected-paths.txt}`

## 范围（做到什么）

把所有声明 `pi-auto-core` 依赖的消费方统一抬到 `^0.4.0`，消除顶层 0.2.0 / 0.3.0 混装（P-1 已把 core 本地版本定为 0.4.0）。只改 7 个 `package.json` 的依赖范围 + 相应 `CHANGELOG.md` 一条简短记录；不改源码、不改 `pi-mailbox/package.json`（P-3 持有）、不改根 `package-lock.json`（父会话收口）、不改其他包。

| 包 | 旧范围 | 新范围 |
|---|---|---|
| `pi-auto-bg` | `^0.2.0` | `^0.4.0` |
| `pi-auto-timer` | `^0.2.0` | `^0.4.0` |
| `pi-auto-boot` | `^0.2.0` | `^0.4.0` |
| `pi-auto`（unattended 7.4.0） | `^0.3.0` | `^0.4.0` |
| `pi-auto-lease` | `^0.3.0` | `^0.4.0` |
| `pi-agent-handoff` | `^0.3.0` | `^0.4.0` |
| `pi-taskboard` | `^0.3.0` | `^0.4.0` |

`pi-mailbox/package.json` 不声明 `pi-auto-core` 依赖，未改。

## 改动文件

| 文件 | 改动 |
|---|---|
| `pi-auto-bg/package.json`、`pi-auto-timer/package.json`、`pi-auto-boot/package.json` | `dependencies["pi-auto-core"]` `^0.2.0 → ^0.4.0` |
| `pi-auto/package.json`、`pi-auto-lease/package.json`、`pi-agent-handoff/package.json`、`pi-taskboard/package.json` | `dependencies["pi-auto-core"]` `^0.3.0 → ^0.4.0` |
| 上述 7 包 `CHANGELOG.md` | 顶部各加一条 `## 未发布 — 2026-12-20（P-5：跟随 pi-auto-core 0.4.0）`：依赖范围抬到 `^0.4.0`，无代码/行为变化（未建新文件） |
| `.pi/plans/keepalive-align-r2/LANE-p5.md` | 本报告 |

未改：源码、`pi-mailbox/package.json`、根 `package-lock.json`、其他包/文档（P-6）、`registry.tsv`；未 commit/tag/push、未 `git add`。

## 读数与验证

- `npm ls pi-auto-core --all` → **rc=0**，树内所有消费者 deduped 到 `pi-auto-core@0.4.0 -> ./pi-auto-core`，**无** `invalid`、**无** 0.2.0/0.3.0 混装（修复前：`pi-auto-core@0.4.0 invalid`，被 `^0.3.0`/`^0.2.0` 多处标红，rc=1 ELSPROBLEMS）。
- `grep -lE "\"pi-auto-core\": \"\^0\.[23]\.0\"" pi-auto*/package.json pi-agent-handoff/package.json pi-taskboard/package.json pi-mailbox/package.json` → 无输出（无旧版本声明）。
- `npm --prefix pi-auto-bg test` → tests 18 / pass 18 / fail 0（rc=0）。
- `npm --prefix pi-auto-timer test` → tests 27 / pass 27 / fail 0（rc=0）。
- `npm --prefix pi-auto-boot test` → tests 20 / pass 20 / fail 0（rc=0）。
- `node tests/contracts/contract-check.mjs` → `SUMMARY pass=34 fail=0`（rc=0）。
- `node tools/boundary-gates.mjs g5` → `G5 capabilities=27 violations=0`（rc=0）。
- 参考回归（未改其文件，只读复跑）：`pi-auto` 141/141、`pi-auto-lease` 9/9、`pi-agent-handoff` 154（148 pass / 6 skip / 0 fail）、`pi-mailbox` 148/148、`pi-taskboard` 124（123 pass / 1 fail）。

## gate

- 命令：`bash .pi/plans/keepalive-align-r2/gate.sh --lane p5`
- **gate 退出码：0**（leg `p5-deps.sh` 内 `PASS core-dep-04 / no-core-old-grep / npm-ls / lane-report / pi-auto-bg-test / pi-auto-timer-test / pi-auto-boot-test / contract-check / g5`）

## 并发/遗留说明（如实记录，未越界）

- `pi-taskboard` 唯一红用例 `Q4 taskboard waiting：claim 写 expectWake(deadline=lease.expires_at)，heartbeat 续期，done 撤条目`（`pi-taskboard/test/outbox.test.mjs`）是 **P-1 裁定 A 的已知遗留**（老仿真时间戳 `t0=2_000_000` 被读时剪枝），归 **P-2** 修；与 P-5 依赖范围改动无关，本 lane 未碰其测试/源码（不在写面）。
- 根 `package-lock.json` 未更新（按任务要求归父会话收口）；当前 `node_modules/pi-auto-core` 是仓内符号链接 `-> ../pi-auto-core`，故 `npm ls` 已解析到 0.4.0，无需本 lane 改 lock。
- P-1 备注的 `registry.tsv` 第 75 行「本地 0.4.0 未发布」及真发版后的版本收口仍归父会话；P-6 负责 README/docs 与各包 CHANGELOG 的最终口径检查（本 lane 已按任务在各包 CHANGELOG 落一条简短记录）。
