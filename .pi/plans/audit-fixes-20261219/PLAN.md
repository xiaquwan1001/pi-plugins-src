# audit-fixes-20261219 PLAN —— 修复 intrusion-sharing-split-audit 发现（P0/P1 + 高价值 P2）

**最后核实**：2026-12-19｜**状态**：active
**BASE** = `04f24cd`（审计提交；源码基线 `68977aa`）｜**扁平**：1 层（4 条互斥修复 lane A/B/C/D + S 写面 + reviewer）

## 本轮目标

按 `.pi/plans/intrusion-sharing-split-audit-20261219/evidence/{a,b,c,d}-*.md` 的发现做最小修复，行为保持（除明确登记的口径修正），不改并发会话已修改的 76 个脏文件（baseline-dirty.txt 内的路径禁止触碰，避免混入未提交工作）：

| 项 | 本轮 | 判据（腿） |
|---|---|---|
| ① 依赖库共享 P1：kit 导出 homeDir + 3 处改 import；7 处 sha256 改 `sha256Hex` | 做（lane A） | `A1` |
| ② mailbox/运行时开关 P1：`PI_MAILBOX_INJECT=off`、`PI_MAILBOX_POLL_MS`、quiet 总开关、`selfCheckMailbox` 走 registry、browserfetch 旧 profile 清理 | 做（lane B） | `B1` |
| ③ 工具唯一/文档/账本 P1：provider 机检正则扩面、ownership/logs 写方与 MCP 现状、registry stale-context 复用 pi-session-inject | 做（lane C） | `C1` |
| ④ 功能拆分 P1：taskboard core/tasks、project-rules engine、peer spawn-api 模块拆分（barrel/导出面不变） | 做（lane D） | `D1` |
| ⑤ 写面核对 + reviewer 独立复核 | 父会话 + reviewer | `S1` |

## lane 表（文件互斥）

| lane | 范围（只改这些） | 做什么 | 验收 |
|---|---|---|---|
| **A** | `pi-plugin-kit/{src/paths.mjs,index.mjs,README.md,test/primitives.test.mjs}`、`pi-wechat-gateway/src/config.ts`、`pi-auto/src/units/{session/boot-done.ts,boot/index.ts}`、`pi-hub-client/{index.mjs,index.d.mts}`、`pi-agent-handoff/src/brief.ts`、`pi-file-write-guard/src/readstate.ts`、`pi-mailbox/src/delivery/plan.ts`、`pi-peer-agent/src/state.mjs`、`pi-session-integrity/src/paths.mjs` | homeDir 导出+3 消费方；sha256Hex 7 消费方；相关测试通过 | `A1` |
| **B** | `pi-mailbox/{index.ts,src/contract.mjs,src/delivery/drain.ts,README.md}`、`pi-session-integrity/src/guard.mjs`、`web-search/bin/browserfetch.mjs`、`web-search/README.md` | mailbox 注入/轮询开关、selfCheck 走 registry、guard quiet 开关、browserfetch 旧 profile 清理 | `B1` |
| **C** | `pi-session-registry/{extensions/pi-session-registry.ts,package.json,README.md}`、`scripts/check-registration-matrix.mjs`、`.pi/responsibility/registration.tsv`、`docs/ownership.md`、`docs/capabilities.md`、`tools/boundary-gates.mjs` | provider 机检、ownership 写方/现状、G5 hash 盲区、registry stale-context 收敛、registry 轮询关闭开关 | `C1` |
| **D** | `pi-taskboard/src/core/{tasks.mjs,tasks-write.mjs,tasks-query.mjs}`、`pi-project-rules/src/{engine.mjs,config.mjs,snapshot.mjs}`、`pi-peer-agent/src/{spawn-api.mjs,api-contract.mjs,spawn.mjs}` | 三个大文件按职责拆分（barrel/导出/行为不变）+ 包测试通过 | `D1` |
| **S** | `expected-paths.txt`、父会话收口 | 写面核对 + 提交 | `S1` |

## 硬约束

- 禁止触碰 `.pi/plans/intrusion-sharing-split-audit-20261219/baseline-dirty.txt` 里已有的 76 个脏路径（并发会话正在施工）；也不得改任何其他产品文件。
- 不改行为（除明确列出的口径修正 + CHANGELOG/README 说明），每个 lane 改完必须跑所涉包测试并把实测数字写回回报。
- 不 commit；由父会话按 expected-paths 精确 add 提交。
- 腿一律 `legs/<域><n>-<名>.sh`；`gate.sh` 只 source `~/.pi/agent/bin/gatekit.sh`。

## 验收

1. `bash .pi/plans/audit-fixes-20261219/gate.sh` 汇总 PASS>0 且 FAIL=0。
2. `gateplan check .pi/plans/audit-fixes-20261219` 无 FAIL。
3. 改动文件全部落在 expected-paths 内，未触碰 baseline-dirty 的既有脏文件。
