# next-round-20261220 PLAN —— 插件继续拆分 + 工具统一/能力下沉 + hub↔plugin 商议（保活/boot/lobcorp/mailbox 唤醒边界）

**最后核实**：2026-12-20｜**状态**：active（6 条并行 lane + reviewer）
**BASE** = `d013525`（工作树干净）｜**扁平**：1 层，无 lane-lead

## 本轮目标

用户口径：继续做插件功能拆分、工具统一与能力下沉、与 hub 侧商议核对会话保活状态以及自动化项目 boot；另需与 hub 两仓商议两件事：① lobcorp 用现在的自动化插件，每当规划任务的会话停止，没有其他方式拉起负责规划任务的新会话；② mailbox 通知是否允许唤醒沉睡的会话（需草案商议能力边界）。

| lane | 做什么 | 交付 |
|---|---|---|
| **p** | 插件功能拆分（pi-taskboard 最大产品文件） | `pi-taskboard/src/core/tasks-write.mjs` 拆 `src/core/tasks-write/*.mjs` + barrel 兼容 |
| **q** | 插件功能拆分（pi-peer-agent） | `pi-peer-agent/src/spawn.mjs` 拆 `src/spawn/*.mjs` + barrel 兼容 |
| **u** | 工具统一与能力下沉（剩余重复/半下沉项，强制 G5/契约/测试） | 可安全下沉项落地 + 报告（无法下沉的登记理由） |
| **k** | 会话保活状态与 hub 侧核对/商议 | `evidence/keepalive-audit.md` + `CONSULT-keepalive.md`（给 hub 的商议稿） |
| **b** | 自动化项目 boot + lobcorp 规划会话停止后无法拉起新会话（plugin/hub 两侧商议） | `evidence/boot-lobcorp-audit.md` + `CONSULT-boot-lobcorp.md` |
| **m** | mailbox 通知是否允许唤醒沉睡会话（能力边界草案） | `evidence/mailbox-wake-audit.md` + `CONSULT-mailbox-wake.md` |
| **r** | 产出方之外的独立复核 | `evidence/reviewer-report.md`（verdict + gate 退出码） |

## lane 表（文件互斥，硬约束）

| lane | 范围（只改这些） | 做什么 | 验收 / gate 命令 |
|---|---|---|---|
| **p** | `pi-taskboard/src/core/tasks-write.mjs`、`pi-taskboard/src/core/tasks-write/**`、`pi-taskboard/test/**` | 把 913 行 `tasks-write.mjs` 按功能拆子模块 + 显式 barrel（14 个导出名逐名等价，禁 `export *`）；行为/用例不变；不改版本/CHANGELOG/其他包 | `bash .pi/plans/next-round-20261220/gate.sh --lane p` |
| **q** | `pi-peer-agent/src/spawn.mjs`、`pi-peer-agent/src/spawn/**`、`pi-peer-agent/test/**` | 把 467 行 `spawn.mjs` 按编排/判定/传输辅助拆子模块 + 显式 barrel（5 个导出名 `spawn/listSpawned/notifyPeers/resolveAllowFile/transports` 等价，禁 `export *`）；行为/用例不变；不改版本/CHANGELOG/其他包 | `bash .pi/plans/next-round-20261220/gate.sh --lane q` |
| **u** | `pi-plugin-kit/**`、`pi-session-registry/**`、`pi-session-inject/**`、`pi-source-gate/**`、`pi-hub-client/**`、`pi-auto*/**`、`pi-mailbox/**`、`pi-agent-handoff/**`、`pi-bash-guard/**`、`pi-file-write-guard/**`、`web-search/**`、`pi-project-rules/**`、`docs/capabilities.md`、`docs/ownership.md`、`tools/boundary-gates.mjs`、`tests/contracts/**`（**不含 `pi-taskboard/**`、`pi-peer-agent/**`**） | 盘点并把剩余可安全下沉/统一的重复实现收到既有 L0/L1 owner（薄包装保持行为；不强并语义不同实现）；每项补阳/阴控制；同步 G5/文档；交付报告 `evidence/unify-report.md`（含未能下沉项理由） | `bash .pi/plans/next-round-20261220/gate.sh --lane u` |
| **k** | 只写 `.pi/plans/next-round-20261220/{evidence/keepalive-audit.md,CONSULT-keepalive.md}` | 只读核对 plugin↔hub 会话保活状态（contract v3 waiting/expectWake、lease、notify_outbox、mailbox pending、hub auto-status/reclaim、运行态样本可用只读命令）；给 hub 的商议稿（现状/分歧/建议契约/待拍问题，带 `file:line`/命令读数） | `bash .pi/plans/next-round-20261220/gate.sh --lane k` |
| **b** | 只写 `.pi/plans/next-round-20261220/{evidence/boot-lobcorp-audit.md,CONSULT-boot-lobcorp.md}` | 只读审计自动化 boot 全链路（taskboard boot/schedule、pi-auto-boot、`~/.config/pi-hub/boot-sessions.json`、systemd units、hub spawn/boot）；分析 lobcorp「规划任务会话停止后没有其他方式拉起负责规划任务的新会话」并给 plugin/hub 两侧方案与问题清单 | `bash .pi/plans/next-round-20261220/gate.sh --lane b` |
| **m** | 只写 `.pi/plans/next-round-20261220/{evidence/mailbox-wake-audit.md,CONSULT-mailbox-wake.md}` | 只读审计 mailbox 通知/投递/离线队列与各唤醒通道（hub prompt、peer-agent spawn、taskboard pump、boot）；产出「是否允许 mailbox 通知唤醒沉睡会话」能力边界草案（分层选项、风险、幂等/防重、plugin/hub 侧职责与待拍问题） | `bash .pi/plans/next-round-20261220/gate.sh --lane m` |
| **r** | 只写 `.pi/plans/next-round-20261220/evidence/reviewer-report.md` | 产出方之外的 reviewer：独立重跑全门（含 s1/s2/u 包测试 + G5 + contract-check + gate 全 lane），抽核三份商议稿的实证锚点与越界，给 verdict | `bash .pi/plans/next-round-20261220/gate.sh --lane r` |

## 硬约束

- 腿一律 `legs/<域><n>-<名>.sh` 一个文件；`gate.sh` 只 `source ~/.pi/agent/bin/gatekit.sh`，不自抄 PASS/FAIL 计数。
- 写面见 `expected-paths.txt`；各 lane 互斥。**不改 `pi-hub/**`**（只读）；不 commit/tag/push/发版；不 bump 任何 package.json 版本；不写 CHANGELOG（归父会话收口）。
- 行为保持：拆分只搬不改语义；公开导出与 CLI/入口行为不变；每包测试只增不减；禁 `export *`。
- 数字/结论必须可复算（命令或 `file:line`）；不许编造读数；商议稿必须同时给出 plugin 侧与 hub 侧职责/待拍问题。
- 资源：本批无构建槽/大内存任务。

## 验收

1. `bash .pi/plans/next-round-20261220/gate.sh` 汇总 PASS>0 且 FAIL=0。
2. `gateplan check .pi/plans/next-round-20261220` FAIL=0（WARN 需能解释）。
3. reviewer 报告落盘且 verdict 明确；提交/发版/回填由父会话另做。
