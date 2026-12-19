# split-units-20261219 PLAN —— 拆分各插件（功能独立即切分）+ 门禁/测试独立成单元 + 清理臃肿注释

**最后核实**：2026-12-19｜**状态**：active
**BASE** = `fc866de`｜**扁平**：1 层（lane 直接列在下面，不设 lane-lead）；按依赖分波执行（A,C 并行 → B → D → reviewer → E 收口）

## 本轮目标

| 项 | 本轮 | 判据（腿） |
|---|---|---|
| ① 门禁/契约独立成测试单元：`pi-mailbox/bin/contract-check.mjs`（1909 行）+ `contract-c29.mjs` + `core-exports.snapshot.txt` 迁到仓级 `tests/contracts/`；`pi-mailbox/contract.md` 迁 `docs/contract-mailbox.md`；产品包不再随 tarball 携带契约 gate；所有入口/引用/门禁同步 | 做（lane A） | `A1` |
| ② 其余插件的功能性模块拆分：`pi-taskboard/src/core.mjs`→`src/core/{lifecycle,notify,reap,format}.mjs`+barrel、`src/boot.mjs`→子模块；`web-search/src/config.ts` 提 `src/keyring.ts`；`pi-session-integrity` 纯 helper 提 `src/guard-utils.mjs`；公开导出/扩展入口/测试路径保持兼容 | 做（lane C） | `C1` |
| ③ `pi-auto` 拆分（用户点名方向）：共享运行时提 L1 `pi-auto-core`；`units/timer` → 独立 L2 包 `pi-auto-timer`；`units/bg` → 独立 L2 包 `pi-auto-bg`；`pi-auto` 留 session/handoff/night/boot/lease/contract；ownership/boundary-gates/registration/catalog/registry/ci-matrix/tests 同步；不实现 loop（只保留既有通道） | 做（lane B，A/C 完成后） | `B1` |
| ④ 清理臃肿注释：按 `layer-next-audit-20261219/evidence/b-comments-audit.md` 的 可删/改写 清单（P0/P1）清理流水账/长头注释/重复示例；公共 API JSDoc/why/契约出处保留 | 做（lane D，B 完成后） | `D1` |
| ⑤ 版本/CHANGELOG/registry/catalog/lock/README 回填、commit、tag、双推、发版、`verify --content`、快照 | 父会话收口（lane E） | `E1` |

## lane 表（文件互斥）

| lane | 范围（只改这些） | 做什么 | 验收 |
|---|---|---|---|
| **A** | `tests/contracts/**`、`docs/**`、`pi-mailbox/bin/**`、`pi-mailbox/contract.md`、`pi-mailbox/package.json`、`pi-mailbox/README.md`、`pi-mailbox/test/**`、`tools/verify.sh`、`scripts/**`、`build.py`、`package.json`、`.pi/responsibility/registration.tsv`、根 `README.md`(仅必要引用) | 契约 gate/快照/契约文档外置 + 入口/引用/门禁/文档同步；不改版本号 | `A1` |
| **C** | `pi-taskboard/src/**`、`pi-taskboard/test/**`、`web-search/src/**`、`web-search/test/**`、`pi-session-integrity/src/**`、`pi-session-integrity/test/**`（及这些包 README 的路径引用） | 包内功能模块拆分（barrel 兼容、公开导出不变）；不改扩展入口/package.json/版本号 | `C1` |
| **B** | `pi-auto/**`、新包 `pi-auto-core/**`、`pi-auto-timer/**`、`pi-auto-bg/**`、`docs/**`、`tools/boundary-gates.mjs`、`.pi/responsibility/registration.tsv`、`package.json`(workspaces)、`registry.tsv`、`pi-plugins-ecosystem/catalog.json`、`scripts/ci-matrix.json`、`README.md`(必要引用) | pi-auto 拆 L1 共享运行时 + timer/bg 独立 L2 包；门禁/文档/台账同步；不改已有包版本号（新包 0.1.0） | `B1` |
| **D** | 注释清理涉及的源码/报告目标文件（以 `layer-next-audit-20261219/evidence/b-comments-audit.md` 清单 + 拆分后新路径为准）；不改其他行为 | 清理臃肿/流水账注释 + 压缩长头注释（P0/P1） | `D1` |
| **E** | 父会话收口 | 版本/回填/门/commit/tag/双推/publish/verify --content/快照 | `E1` |

## 硬约束

- 腿一律 `legs/<域><n>-<名>.sh` 一个文件，不在 `gate.sh` 里内联长脚本。
- 不自抄 PASS/FAIL 计数：`gate.sh` 只 `source` `~/.pi/agent/bin/gatekit.sh`。
- 写面已声明在 `expected-paths.txt`（各 lane 派单时追加/细化）；不碰别的 lane 的文件；同一时刻只让无文件交叉的 lane 并行。
- 行为保持：拆分/移位不改运行语义；每个包用例 + `bash tools/verify.sh` 必须绿；契约 gate 输出 `SUMMARY pass=34 fail=0` 逐字一致。
- 复核下沉：每波产出后派产出方之外的 `reviewer` 独立重跑同 gate + 抽核；父会话只核廉价锚点。

## 验收

1. `bash .pi/plans/split-units-20261219/gate.sh` 汇总 PASS>0 且 FAIL=0。
2. `gateplan check .pi/plans/split-units-20261219` 无 FAIL（WARN 要能说出理由）。
3. 发版后 `bash tools/verify.sh --content` 全绿，快照一致，`shipcheck` 全绿。
