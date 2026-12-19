# Reviewer 独立复核报告 —— split-units-20261219

**日期**：2026-12-19｜**复核者**：reviewer（只读；不采信自报，全部重跑）｜**BASE/工作树**：`fc866de` + 未提交改动（wave1 A/C、wave2 B、wave3 D）

**Verdict**：**PASS-WITH-NOTES**（无 P0/P1；4 条 P2 记录型 + 父会话 E 收口清单）

---

## 1. 门禁重跑（自己跑，不采信自报）

| 命令 | 退出码 | 摘要 |
|---|---|---|
| `bash .pi/plans/split-units-20261219/gate.sh`（all，含 e1） | **0** | `SUMMARY pass=5 fail=0 skip=0`；A1/C1/B1/D1/E1 全 PASS |
| `bash tools/verify.sh` | **0** | `SUMMARY pass=12 skip=0 fail=0 mode=fast`（G1/G2/G4/G5、contract、release-face、prepublish-scan、docs-gate、registration-matrix、catalog、portability、typecheck） |
| `node tests/contracts/contract-check.mjs` | **0** | `SUMMARY pass=34 fail=0` |
| `gateplan check .pi/plans/split-units-20261219` | **0** | `SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0`（无 WARN 需解释） |
| `node scripts/check-registration-matrix.mjs` | **0** | `rows=110 packages=24 no-surface=6 dup-keys=0 warn=0` |
| `bash scripts/check-release-face.sh` | **0** | `SUMMARY pass=28 fail=0 skip=0 mode=offline` |

包用例实测：`pi-auto 150/150`、`pi-auto-core 5/5`、`pi-auto-timer 27/27`、`pi-auto-bg 18/18`、`pi-taskboard 120/120`、`web-search 50/50`、`pi-session-integrity 72/72`。

---

## 2. 越界核对（`git status --porcelain` + expected-paths.txt）

- 与 `expected-paths.txt` 比对：**真越界 0 个**。
- 未列入 expected-paths.txt 的改动 17 个（全部为 lane D 范围内「注释/旧路径引用」改动，已逐文件用去注释比对确认**代码 token 未变**）：
  `pi-agent-handoff/{extensions/pi-agent-handoff.ts,src/providers/hub.ts}`、`pi-hub-client/{index.mjs,README.md}`、`pi-peer-agent/src/{spawn-api.mjs,state.mjs,transports/hub.mjs}`、`pi-file-write-guard/src/readkind.ts`、`pi-session-integrity/core.mjs`、`pi-session-registry/{src/registry.mjs,README.md}`、`pi-wechat-gateway/src/{config.ts,main.ts,mcp.ts}`、`mcp-stdio-server/index.mjs`、`web-search/mcp-server.mjs`。其中 7 个是 `layer-next-audit-20261219/evidence/b-comments-audit.md` 明确列出的目标；其余是「旧路径引用文字」修正（`docs/contract-mailbox.md` / `tests/contracts/contract-check.mjs`），全部落在注释里。
- `.github/workflows/ci.yml`：仅 1 行 `pi-mailbox/bin/contract-check.mjs` → `tests/contracts/contract-check.mjs`（父会话已授权的收口面）。
- 版本号：`git diff -- '*package.json'` **无任何 `"version"` 变更**（已有包版本保持原样）；新包 3 个均 `0.1.0`。
- 新依赖：仅 `pi-auto` 加 `pi-auto-core ^0.1.0`；3 个新包依赖 `pi-auto-core ^0.1.0` / `pi-plugin-kit ^0.6.9` / `pi-session-inject ^0.1.0`（均为仓内 workspace，已发布或本轮首发）；`package-lock.json` 只新增 3 个 workspace link + 依赖项（+56 行），无外部新包。
- 无新增脏文件（未跟踪项只有本轮产物 + `.pi/plans/split-units-20261219/`；无 progress.md 之类散件）。

---

## 3. 关键语义抽查

### 3.1 契约外置（lane A）
- `tests/contracts/{contract-check.mjs,contract-c29.mjs,core-exports.snapshot.txt}` + `docs/contract-mailbox.md` 均在盘上；`pi-mailbox/bin/` 只剩 `mailbox-send`（`npm pack --dry-run -w pi-mailbox` 实测含 `bin/mailbox-send`，**不含** `contract-check`/`contract.md`）。
- 等价性：`diff HEAD:pi-mailbox/bin/contract-check.mjs tests/contracts/contract-check.mjs` 共 190 行 diff，**只有路径/注释改动**（脚本出口 `tests/contracts/...`、C2/C7/C20/C23/C24/C21/C29 读路径、C5/C6/C8/C29 的说明文字），无判据删除；`contract-c29.mjs` 与原文件 **逐字相同**；`core-exports.snapshot.txt` 与原文件 **逐字相同**；`docs/contract-mailbox.md` 与 `HEAD:pi-mailbox/contract.md` **逐字相同**。
- C1/C2/C20/C23/C24 读取路径断言实测存在且已指向新文件：C2 `read("docs/contract-mailbox.md")`、C20 同、C23 改读 `pi-auto-core/index.d.mts`（18 字段仍冻结）、C24 消费方 `pi-auto-core/src/wake.mjs`、C21 快照 `tests/contracts/core-exports.snapshot.txt`、C29 纯函数 `tests/contracts/contract-c29.mjs`。
- 旧路径残留：排除 `.pi/plans/` 历史报告与 CHANGELOG 的全仓 grep **0 处**（`tools scripts build.py package.json .pi/responsibility/registration.tsv pi-mailbox README docs` 及所有包源码/README 均无 `pi-mailbox/bin/contract-*`、`pi-mailbox/contract.md`、`pi-mailbox/bin/core-exports.snapshot`）。

### 3.2 包内模块拆分（lane C）
- 导出集对比（脚本解析 `export const/function/class` + `export {…}`，HEAD vs 现 barrel）：
  - `pi-taskboard/src/core.mjs`：HEAD 47 → NOW 47，**missing=[] extra=[]**；
  - `pi-taskboard/src/boot.mjs`：HEAD 64 → NOW 64，**missing=[] extra=[]**；
  - `pi-session-integrity/core.mjs`：HEAD 60 → NOW 60，**missing=[] extra=[]**；`src/guard.mjs`：HEAD 3 → NOW 3；
  - `web-search/src/config.ts`：HEAD 20 → NOW 20（其余 keyring 符号全部从 `./keyring.ts` 重导出，含 type-only；`config.ts` 单独就覆盖了 HEAD 全部 20 个名字）。
- `pump.mjs:558` 动态 `import("./core.mjs")` 取 `core.reapForPump`：barrel 仍导出（`core.mjs:43`），`lifecycle.mjs` 用 `reap.mjs#reapInTx`，可达；`pump.test.mjs` 绿。
- 测试：taskboard 120、web-search 50、integrity 72 全过；C1 腿阈值（core ≤130 行 / boot ≤260 行 / 子模块数）实测 45 / 86 / 4 / 6。

### 3.3 pi-auto 拆分（lane B）
- 新包完整性：`pi-auto-core`（`index.mjs`/`index.d.mts`/`contract.mjs`/`contract.d.mts`/`src/7 文件`/`test`/README/CHANGELOG/LICENSE/tsconfig，**无 `pi.extensions`**，exports `.`+`./contract`+`./package.json`）；`pi-auto-timer`/`pi-auto-bg`（`extensions/*.ts` + `src/{index,store}.ts` + `test` + README/CHANGELOG/LICENSE/tsconfig，`pi.extensions` 各 1 个，`files` 含 extensions/src/README/CHANGELOG/LICENSE）。三包 LICENSE 21 行、CHANGELOG 有 `0.1.0 — 2026-12-19` 条目。
- G1/G2/G4/G5 全 PASS；`registration.tsv` 行：`auto_timer→pi-auto-timer`、`auto_bg→pi-auto-bg`，新增 `pi-auto-core … no-surface`（与 kit/mcp-stdio/session-inject/hub-client/source-gate 同形），registration-matrix rows=110 绿。
- 四处一致：`package.json` workspaces、`registry.tsv`、`catalog.json`（3 新包 version 0.1.0、requires/kind/tier/loadsAs）、`scripts/ci-matrix.json`（3 条 `validate`）齐全，catalog/contract C26/verify 均绿。
- 状态根：`tools/boundary-gates.mjs` `STATE_ROOTS state/auto` writers = `pi-auto`（session/next/boot-*/audit）+ `pi-auto-timer`（timers/**）+ `pi-auto-bg`（bg/**），`allowMultipleWriters:true`，readers 含 `pi-auto-core`，与 `docs/ownership.md §2` 逐字一致；G2 violations=0。
- `pi-auto-unattended/contract` 出口：`pi-auto/package.json exports["./contract"] = ./src/contract.mjs`；`src/contract.mjs` 从 `pi-auto-core/contract` 显式转出 13 个名字（HEAD 也是 13 个，逐一对应），`AUTO_API_VERSION=2` / `CONTRACT_VERSION=2` / `DEFAULT_BG_TIMEOUT_MS` 不变；实测 `import` 后 `keys=13, AUTO_API_VERSION=2`。
- 旧位置移除：`pi-auto/src/units/timer`、`units/bg` 目录已不存在；kit 5 文件已删；`pi-auto` 仅剩 session/night/boot/lease/contract/policy。
- 代码搬运等价性：`pi-auto-timer/src/{index,store}.ts`、`pi-auto-bg/src/{index,store}.ts` 与 HEAD 的 `units/{timer,bg}/` 逐行 diff **只有 import 路径改动 + 注释压缩**，导出名集合完全相同；`pi-auto/src/units/*`、`extensions/pi-auto.ts` 的 diff 为 import 改 `pi-auto-core` + 端口化（`getWaitingUnit`/offerSharedWaker/setWaitingChangeHandler），settle/事件通道、`agent_before_settle`/`agent_settled` 等 handler 行号与 `docs/ownership.md §1` **逐一相符**（155/156/159/163/172/194/198/252；timer 53/68；bg 52/67）。
- 用例不缩水：HEAD `pi-auto/test` 的 **184 个 test 名全部仍在**（分布在 pi-auto 150 / core 5 / timer 27 / bg 18 = 200 条），新增 6 条（5 条 core + 1 条 timer）；`pi-auto/test/helpers.mjs` 现在同时 register `pi-auto` + `pi-auto-timer` + `pi-auto-bg`，跨扩展协作在集成用例里覆盖。
- 未实现 loop：`loop` 在三新包中只出现在「不做 loop」的 README/命令描述文本；无 loop 新机制。
- `tsconfig.json` 根已纳入 3 个新包的类型面；`npm run typecheck`/verify typecheck 绿。

### 3.4 注释清理（lane D）
- 严格「只改注释/文档」核验：对全部改动 `.ts/.mjs` 做「去注释后内容」与 HEAD 比对，**D 面文件全部无代码差异**（差异只出现在 A/B/C 的代码/测试面：pi-auto/*、pi-taskboard/*、pi-session-integrity/src/guard.mjs、web-search/src/config.ts、pi-mailbox/test/contract.test.mjs 路径文本、pi-taskboard/test/boot.test.mjs 读新路径、tools/boundary-gates.mjs）。
- 公共 API JSDoc/why 保留抽 3 点：
  1. `pi-file-write-guard/src/readkind.ts`——fail-closed（「no evidence ⇒ truncated」，branches 1-3 不放宽）与 branch-5 why（`truncated:false`+offset/limit ⇒ `ranged`）保留；
  2. `pi-session-integrity/core.mjs`——`CORE_API_VERSION` 字面量形状/C4 读法契约与「只增不改」声明保留；
  3. `web-search/src/config.ts` 头 + `web-search/src/keyring.ts`——keyring 异步/超时 env/trust boundary 保留，示例移走。
- 删除量：D 面原位编辑文件净删注释实测（handoff 34-14、readkind 33-9、registry 19-7、integrity core 25-8 等）与 evidence 记的 ~151 行整删同量级，无矛盾。
- `registration.tsv`：D 只改 `pi-agent-handoff` 6 行 `path:line` 数字（157→137、240→220、448→428、471→451、478→458、483→463），归属/名称未动；registration-matrix 绿。

---

## 4. 阴性 / 假绿视角（门本身的可绕过性）

- **c1-splits**：判据是「子模块数 ≥3/≥2 + barrel 行数 ≤130/≤260」。把实现搬进单个大文件即可满足（现状 `pi-taskboard/src/core/lifecycle.mjs` ≈59 KB 占绝对大头）；「等价性」并非由该门保证，而是靠导出集不变 + 120 条用例。本次经我独立比对确认等价，但门阈值本身是弱判据。
- **d1-comments**：只看 `head -45/60` 的注释行计数阈值，把流水账块挪到文件中部即可过，且不检查 why/JSDoc 是否被误删（evidence 的「保留 why」只是自述）。本次实测是删/压而非挪移，且抽查 3 处 why 仍在；但门若要防复发，建议后续加「注释块长度上限」而不是只查 head。
- **a1-contract**：旧路径残留 grep 是**固定文件清单**（tools/scripts/build.py/package.json/registration/pi-mailbox/README/docs 三件/pi-mailbox/test），不覆盖 `pi-wechat-gateway`、`mcp-stdio-server`、`web-search/mcp-server.mjs`、`docs/` 其余文件；我另做了全仓 grep 确认 0 残留，但门自身有盲区。
- **b1-auto**：ownership 检查只 `grep -q 包名`（出现在任意位置即可过），不校验 §1 行号/§2 写方分工；状态根由独立 G2 覆盖（本次一致）。
- **e1-surface**：只检查 expected-paths.txt 路径「在盘上」，不检查 diff 落域，因此 17 个未列入 expected 的 D 文件它不会拦（见 Finding 1）。

---

## 5. Findings（均已验证为 P2，不阻塞合并）

- **Finding P2-1｜expected-paths.txt 未列 lane D 跨包文件与 ci.yml**（`.pi/plans/split-units-20261219/expected-paths.txt`）。证据：上文 17 个 D 面文件 + `.github/workflows/ci.yml` 不在清单。修复：派单/收口时把 D 的 `b-comments-audit` 目标文件与 `.github/workflows/ci.yml` 追加进 expected-paths.txt（不改代码）。
- **Finding P2-2｜C23 现校验手写 `.d.mts` 而非运行实现**（`tests/contracts/contract-check.mjs:1073-1102`）。`docs/capabilities.md` 旧注也说过「d.mts 与实现两侧一起改」。本次我核对 `pi-auto-core/src/state.mjs` 初始状态字段与 `index.d.mts:AutoState` 18 字段一致；但声明可独立漂移。最小修：由 `pi-auto-core/test/core.test.mjs` 补一条 `writeState -> readState` 形状断言，或让 C23 同时扫 `src/state.mjs` 的字段。可选，非本轮必需。
- **Finding P2-3｜timer/bg 端口化的两处轻微语义漂移**（`pi-auto-timer/extensions/pi-auto-timer.ts:43-46`、`pi-auto-bg/extensions/pi-auto-bg.ts:42-45`、`pi-auto/extensions/pi-auto.ts:211-233`）：
  (a) `receiving` 从 pi-auto 内存态 `rtRef.state.keepAlive === true` 改为读盘 `readState(process.pid)`，**状态文件不存在时默认 true**（旧实现为 false）——仅影响「尚无状态文件」的瞬时窗口，实际无等待件可排；
  (b) `session_start` 里 pi-auto 与 timer/bg 扩展各自都做 prune/reconcile/adoptWaiting；若 timer/bg 的 handler 先跑，`adoptWaiting` 会被先消费，pi-auto 的 `wait-adopted` 审计事件可能不落（仅审计记录损失，行为等价）。已由集成用例覆盖功能面；若要保住审计，可让 pi-auto 的 adopt 审计改为查询单元返回/或由 timer/bg 侧落审计。
- **Finding P2-4｜文档/台账小残留**（父会话收口顺手修）：
  - `registry.tsv` pi-auto 行描述仍写 `+ auto_timer / auto_bg（超时保底杀进程组）`（已迁出）；
  - `registry.tsv` pi-plugin-kit 行「14 个消费包」未含 pi-auto-core/timer/bg（应 17）；
  - `pi-mailbox/README.md`「C1–C28 共 28 条」为历史遗留（现 34 条）；
  - `docs/capabilities.md` 消息注入行动作列仍写「迁 5 处薄调用点」（该行已改 7 处）；
  - `pi-auto/package.json` `pi-plugin-kit ^0.6.8` 与新包 `^0.6.9` 不一致（无行为影响，可随 bump 统一）。

---

## 6. 父会话 E 收口清单（供执行，复核者不改）

### 6.1 本机 settings.json（**必须**，否则功能消失）
- `~/.pi/agent/settings.json` 的 `packages` 现只有 `../../pi-plugins/pi-auto`。需新增：
  - `../../pi-plugins/pi-auto-timer`
  - `../../pi-plugins/pi-auto-bg`
  - `pi-auto-core` 是 L1 库，**不要**加进 packages。
- 已在根的 `node_modules` 见到 3 个新 workspace 软链（12:58）；改完 settings 后 `/reload` 或重启，验证 `auto_timer`/`auto_bg` 工具与 `/timer`、`/auto` 命令都在。

### 6.2 版本 bump 清单（现状 → 建议）
| 包 | 现版本 | 建议 | 理由 |
|---|---|---|---|
| pi-auto-core / pi-auto-timer / pi-auto-bg | 0.1.0（未发布） | **0.1.0 首发** | 新包 |
| pi-auto-unattended (`pi-auto`) | 6.1.6 | **7.0.0** | 破坏性：`auto_timer`/`auto_bg`/`/timer` 拆出到独立包，需用户改 settings.json；新增依赖 `pi-auto-core ^0.1.0` |
| pi-mailbox | 0.12.8 | 0.13.0 | tarball 不再带契约 gate/`contract.md`；文档路径迁出（仓外引用 `pi-mailbox/contract.md` 会断） |
| pi-taskboard | 0.3.8 | 0.3.9 | 内部模块拆分，导出/入口不变 |
| web-search | 0.5.5 | 0.5.6 | `config.ts`→`keyring.ts` 拆分 + 头注释压缩，导出不变 |
| pi-session-integrity | 0.10.6 | 0.10.7 | `guard-utils.mjs` 拆分 + 头注释压缩，导出不变 |
| pi-agent-handoff | 0.13.10 | 0.13.11 | 仅注释/旧路径文本 |
| pi-hub-client / pi-peer-agent / pi-file-write-guard / pi-session-registry / pi-wechat-gateway | 0.1.4 / 0.6.8 / 0.5.6 / 0.1.5 / 0.10.6 | 各 +patch | 仅注释/旧路径文本（若本轮不重发，可先不 bump；但重发必须 bump） |
| mcp-stdio-server | 0.2.3 | 0.2.4 | 仅注释文本（同上；注意发布顺序：先 mcp-stdio-server 再 wechat-gateway/web-search） |
| pi-plugin-kit / pi-session-inject | 0.6.9 / 0.1.0 | 不变 | 本轮无改动；新包依赖已满足（首发前确认这两个版本在 npm 上已存在） |

### 6.3 回填 / 同步
- **CHANGELOG**：每个 bump 包补条目；`pi-auto` 的 7.0.0 条目必须写「timer/bg 拆到 pi-auto-timer / pi-auto-bg，settings.json 需加这两个包；`pi-auto-unattended/contract` ABI（AUTO_API_VERSION=2）不变」；3 个新包已有 0.1.0 条目。
- **registry.tsv**：3 新包 `npm:pkg（未发布）` → `npm:pkg@0.1.0`，install 列 timer/bg 补 `settings.json: ../../pi-plugins/pi-auto-<x>`（core 保持 `-`）；pi-auto 行更新版本段/描述（去 auto_timer/auto_bg 描述）；pi-plugin-kit 行消费包 14→17；已核「用例 N」= pi-auto 150 / core 5 / timer 27 / bg 18 与实测一致。`check-release-face.sh` 会校验 npm 段与 package.json 一致，bump 后必须同步。
- **catalog.json**：新包 version 0.1.0 已填；已有包 bump 后同步其 `version` 字段（catalog 门会校验）。
- **package-lock.json**：bump 后 `npm install --package-lock-only`（lock 内 workspace 包 version 需与 package.json 一致）。
- **README / docs**：根 `README.md` 若列包清单/用例数需补 3 新包；`pi-auto/README.md` 已更新；顺手修 P2-4 的 4 处小残留（pi-mailbox README C1–C34、registry 描述、capabilities「5 处」→7、pi-auto kit 下限统一 0.6.9）。
- **发布顺序**：`pi-plugin-kit@0.6.9`（已发）/ `pi-session-inject@0.1.0`（已发）→ `pi-auto-core@0.1.0` → `pi-auto-timer@0.1.0` + `pi-auto-bg@0.1.0` → `pi-auto-unattended@7.0.0`；其余已改包按依赖顺序（mcp-stdio-server → wechat-gateway/web-search 等）。
- **收口门与提交**：`bash .pi/plans/split-units-20261219/gate.sh`（应仍 5/0）、`bash tools/verify.sh --content`、`gateplan check .pi/plans/split-units-20261219`、`shipcheck`、发布后快照/回填；按 A/C/B/D 分 commit 或单 commit，tag + 双推；`handoff-watch` 等仓外消费方仍读 `pi-auto-unattended/contract`（ABI 未变，无需改）。

---

## 7. 结论

- 正确面：四腿 + 全仓门 + 契约 34 条 + registration/catalog/release-face/check-release-face 全绿；契约文本/快照与拆分类导出集经独立比对**逐名等价**；lane D 经去注释比对确认**零代码改动**；新包结构/门禁/台账齐全；184 个原有 pi-auto 用例名全部保留。
- 无 P0/P1。4 条 P2 为台账卫生、门阈值可绕过性提示、两处轻微语义漂移提示、文档小残留。
- **Merge verdict：OK with notes**（收口前按 §6 执行；建议至少把 settings.json 加两包与版本 bump 作为发版前硬项）。
