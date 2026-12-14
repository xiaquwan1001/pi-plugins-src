# REPORT — 插件间 API 对外收敛（2026-12-14）

slug: `api-surface-20261214`；PLAN 同目录。范围与判据见 PLAN §1–§5。

## 1. 结论（数字）

| 项 | 读数 |
|---|---|
| 摘掉的零消费方子路径出口 | **7**（handoff-api / auto-contract / spawn-api / reload-queue / hub-status / web-search-tools / ecosystem-status） |
| 保留并登记的对外出口 | **3 类**：`pi-mailbox/contract` + `pi-mailbox/addressing`、`pi-session-integrity/core`、`pi-plugins-ecosystem/catalog` |
| 统一后的版本常量 | **4** 个规范名（mailbox / SI / spawn / handoff）+ **3** 个旧名 alias（`CONTRACT_VERSION` / `CORE_API_VERSION` / `SPAWN_PROVIDER_VERSION`） |
| 诊断形状 | `no-provider` 与 `version-mismatch:<got>:<want>` 分开；两处 provider 查找（pi-auto / pi-session-spawn）都有结构化 reason |
| 改动包 | **9** 个（含版本抬升） |
| 新用例 | pi-auto **+2**、pi-session-spawn **+1**，另有 3 个包补 alias 同值断言（mailbox / SI / handoff） |
| 各包 `npm test` | handoff 136（130 pass+6 skip）/ auto 172 / mailbox 138 / SI 62 / spawn 48 / reload 20 / hub-status 15 / web-search 49 / ecosystem 21；**fail=0** |
| `gate.sh` | A 段 **27 PASS / 0 FAIL**；S 段见 §3 |
| `push-public-snapshot.sh --dry-run` | 末行 `OK：快照干净（4.7M，362 文件）` |
| `verify.sh --tests` | **13 PASS / 0 FAIL / 0 skip**（含 release-face 用例数↔registry 15/15、G3 15 包 0 violation） |

## 2. 判定与理由（按仓规则 33 自行选档，不留待确认）

1. **8 个零消费方候选里只砍 7 个**，`pi-mailbox/addressing` 保留：它不是死出口 —— `contract-check.mjs` C28
   把「读方只 import 它」写成了判据文本，`docs/ownership.md` §2 也把它列为读方入口；摘掉会让 C28 指向不存在的
   入口，并把外部读方逼回自己拼 `presence/<pid>.json`（C28 明令禁止）。已写进 ownership §4 的对外契约表。
2. **旧版本名不删、只做 alias**：`CORE_API_VERSION` 被 C4 门与 `test/reload-cache.test.mjs` 按**字面量**读/改写，
   `CONTRACT_VERSION` 被 C2 按值 import；直接改名会同时改门禁语义。规范名与旧名同值，用例兜底。
3. **pi-auto 的期望版本是镜像常量**（`HANDOFF_PROVIDER_API_VERSION`）：`pi-auto` 刻意不依赖 `pi-agent-handoff`
   （没装它也要能收工/提醒），所以两侧版本靠失配诊断兜底，而不是靠 import 共享。
4. **摘出口 = 只收窄发布面**：源码文件全部保留，包内继续按相对路径 import；不改任何运行时行为。
5. `pi-plugin-kit` 不设版本常量：叶子库只有函数导出，破坏性变更由 semver 表达；加一个零消费方的版本号只是噪声。

## 3. 验收（逐条机检）

- `bash .pi/plans/api-surface-20261214/gate.sh`：A1 出口清单 / A2 规范名+alias 同值 / A3 三态诊断（**真构造
  `version:2` 的 provider**，退回 `no-provider` 或当成可用都红）/ A4 ownership+registry 登记，**27 PASS / 0 FAIL**；
  S 段 typecheck + contract（C1–C29）+ 9 包测试 + verify 全绿（读数见 `gate.sh` 末行）。
- 阴性控制（新增用例即判据）：`pi-auto/test/pi-auto.test.mjs` 两条把 `globalThis` provider 的 `version` 改成 2，
  断言 `version-mismatch:2:1`、审计行同值、且文案**不出现**「没有加载」；`pi-session-spawn/test/extension.test.mjs`
  直接对 fake registry 断言 `no-provider` / `version-mismatch:2:1` / 同版本 ok 三态。
- `bash tools/verify.sh --tests`：`SUMMARY pass=13 skip=0 fail=0 mode=full`（release-face --tests 15/15；portability 15/15；prepublish block=0）。
- `bash scripts/push-public-snapshot.sh --dry-run`：`block=0 ... OK：快照干净`。
- `bash scripts/check-release-face.sh`：`pass=19 fail=0`（9 条「本地 X 未发布」形态合法）。

## 4. 发版与留下的人工项

- 9 包版本抬升：handoff 0.11.0→0.12.0、auto 3.4.1→4.0.0、mailbox 0.10.5→0.11.0、SI 0.6.1→0.7.0、
  spawn 0.1.3→0.2.0、reload-queue 0.1.7→0.2.0、hub-status 0.1.1→0.2.0、web-search 0.3.7→0.4.0、
  ecosystem 0.1.1→0.2.0；`catalog.json` 用 `check-catalog.mjs --write` 回填，registry 用「本地 X 未发布」形态。
- 发布动作：`npm-pub publish -w <pkg>` × 9（`PATH="$HOME/bin:$HOME/.local/bin:$PATH"`，凭据在 keyring，
  无 2FA 缺口），9/9 返回 `+ <pkg>@<new>`；轮询 `npm-pub view <pkg> version` 到 **9/9 latest 到位**后，
  把 registry 的「（本地 X 未发布）」摘掉并回填 `npm:<pkg>@<new>`（C25 + release-face 仍 31/19 全过）。
- 公开镜像：pre-push 钩子已同步（`OK：公开仓 main 已更新（HEAD=ba7edd0）`），全量矩阵在公开仓跑。
- **无遗留人工项**。
