# layer-audit-20261219 PLAN —— 分层审计可修订项（文档漂移 + 形态收敛）与 L2 代码体量史

**最后核实**：2026-12-19｜**状态**：active
**BASE** = `04ab5e8`｜**扁平**：1 层（lane 直接列在下面，不设 lane-lead）

## 本轮目标

| 项 | 本轮 | 判据（腿） |
|---|---|---|
| ① 文档漂移：`docs/ownership.md` §1 漏登 `pi-project-rules` 的 `session_start/session_compact/session_tree` handler（plugin-review 18 条 P2 的根因）；`docs/capabilities.md` 分层清单补 `mcp-stdio-server`(L1) 与漏列 L2 包（`pi-project-rules`/`pi-plugins-ecosystem`/`pi-hub-status`/`pi-session-registry` writer 扩展） | 做（lane a） | `A2` |
| ② 形态收敛：`web-search` 源码移入 `src/`；3 个包（`pi-agent-handoff`/`pi-file-write-guard`/`pi-mailbox`）`files` 补 `"docs"`（README 引用 `docs/demo.png` 而 tarball 缺图）；`pi-project-rules` 包根 `exports["."]` 对齐插件约定（指向扩展入口，engine 走显式子路径） | 做（lane a） | `A1` `A2` |
| ③ L2 15 个插件的代码体量构成与人类可读发展史（几千行怎么来的） | 只读调研，落报告（lane b） | `B1` |
| ④ 发布收口（版本回填 registry/catalog/refresh、commit、tag、双推、npm-pub publish、verify --content） | 父会话在 reviewer 放行后做 | `E1` |

## lane 表（文件互斥）

| lane | 范围（只改这些） | 做什么 | 验收 |
|---|---|---|---|
| **A** | `docs/ownership.md`、`docs/capabilities.md`、`web-search/**`、`pi-project-rules/**`、`pi-agent-handoff/{package.json,CHANGELOG.md}`、`pi-file-write-guard/{package.json,CHANGELOG.md}`、`pi-mailbox/{package.json,CHANGELOG.md}`、`pi-plugins-ecosystem/{catalog.json,test/**}`、`package-lock.json`、`.pi/responsibility/registration.tsv`、`registry.tsv`、`tsconfig.json`、`scripts/plugin-review.mjs`（仅当路径判据需要）；口径见 `expected-paths.txt` | 文档漂移修复 + 形态收敛 + 改动包用例/版本/CHANGELOG；经裁定 A：lane a 已回填 5 包的 `catalog.json` version 与 `registry.tsv` install 列 npm 版本号、并刷新 `package-lock.json` 的 workspace 版本；registry summary/活跃列、`README.md`/`sessions.md`、发布仍由父会话（lane E）收口；不 commit/tag/publish | `A1` `A2` |
| **B** | 只读全仓；唯一可写 `.pi/plans/layer-audit-20261219/evidence/l2-volume-report.md` | 调研 L2 15 包体量构成（LOC 分文件/分层来源）与历史（`git log`/CHANGELOG 锚点），出人读报告；不改代码 | `B1` |
| **E** | 父会话收口 | 发布面回填 + 门 + 发布 | `E1` |

## 硬约束

- 腿一律 `legs/<域><n>-<名>.sh` 一个文件，不在 `gate.sh` 里内联长脚本。
- 不自抄 PASS/FAIL 计数：`gate.sh` 只 `source` `~/.pi/agent/bin/gatekit.sh`。
- 写面已声明在 `expected-paths.txt`；不碰别的 lane 的文件。
- 不改目录名/npm 包名（已登记的有意不一致）；不重构 `pi-auto/src/contract.{ts,mjs}`；版本口径按仓内惯例（`web-search`/3 包补 files = patch；`pi-project-rules` 破坏性 exports 变更 = minor），同步各包 CHANGELOG。
- 复核下沉：lane a/b 产出后派产出方之外的 `reviewer` 独立重跑同 gate + 抽核。

## 验收

1. `bash .pi/plans/layer-audit-20261219/gate.sh` 汇总 PASS>0 且 FAIL=0（lane e 收口后全跑）。
2. `gateplan check .pi/plans/layer-audit-20261219` 无 FAIL（WARN 要能说出理由）。
