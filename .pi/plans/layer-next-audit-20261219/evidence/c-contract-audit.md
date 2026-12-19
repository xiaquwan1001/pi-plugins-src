# C 腿审计：契约独立成测试单元（contract audit）

- **审计对象**：仓库 `/home/xuqianhui/pi-plugins` @ `94f2607`（工作树干净 + 本计划未跟踪目录 `.pi/plans/layer-next-audit-20261219/`）
- **日期**：2026-12-19｜**方式**：只读；仅本文件为写面
- **复算口径**：`git ls-files` 枚举 + `wc -l`；产品 LOC = 21 个 workspace 包根下 `{src,bin,extensions}` 与包根单文件入口的 `.ts/.mjs/.js/.cjs/.d.mts` 行数（不含 `test/`、`docs/`、`scripts/`、`tools/`、`archive/`、`.pi/`；含 `pi-source-gate` 的 2 个文件 138 行）。实测产品代码 **35261 行 / 161 个文件**，测试 **30419 行 / 133 个文件**，包内 docs **9261 行 / 51 个文件**（全部 `*.md`；原稿 9077/48 疑排除 3 个文件，未参与任何比例），`scripts/` **5141 行 / 19 个文件**（`scripts/*.{sh,mjs}` + `scripts/cleanroom/check-clean-install.sh`；原稿 5143 差 2 行，未参与任何比例）。

## 结论摘要

契约资产目前**物理上住在 `pi-mailbox` 这个产品包里**，并被 `pi-mailbox/package.json` 的 `files` 一起发布到 npm：核心载体 `pi-mailbox/bin/contract-check.mjs` 实测 **1909 行**（占产品 LOC 的 **5.41%**），加上 `contract-c29.mjs`（36 行）、`core-exports.snapshot.txt`（60 行）、`src/contract.mjs`（166 行）与 `src/contract.d.mts`（74 行），再加 `pi-auto/src/contract.*`（311 行）与 `pi-mailbox/contract.md`（395 行），**契约相关产品代码合计 2496 行（7.08%）**，连同快照/文档/弃用表共 **3083 行（8.74% 产品 LOC 当量）**。建议目标形态：**仓库级独立目录 `tests/contracts/`（不随任何包 tarball 发布、不计入产品包 LOC）**，沿用现有 `tools/verify.sh` / `scripts/gate-lib.sh` 入口；包内只保留最小 ABI 常量与运行期行为用例。按 P0/P1/P2 分三批迁移，总搬迁约 **2900 行 / 3 个批次**。

## 1. 现状清单：契约住在产品代码 / 发布 tarball 里的每一处

### 1.1 契约工具/判据（全部在 `pi-mailbox/bin/`，随 `files: ["bin"]` 发布）

| # | 文件:锚点 | 行数 | 占比 | 角色 |
|---|---|---|---|---|
| 1 | `pi-mailbox/bin/contract-check.mjs:1`（实测 1909 行，`wc -l`） | 1909 行 | 产品 LOC 5.41% | 跨仓契约 gate 唯一机检真源，32 个 C-id 检查函数 |
| 2 | `pi-mailbox/bin/contract-c29.mjs:7` | 36 行 | 0.10% | C29 判据纯函数（给 gate 的 D2 阴性控制直接 import） |
| 3 | `pi-mailbox/bin/core-exports.snapshot.txt:1` | 60 行 | 0.17% | C21 `core.mjs` 导出名冻结面快照数据（也在 `bin/` 内发布） |
| 4 | `pi-mailbox/package.json:39` `files` 数组含 `"bin"`（`:42`） | — | — | 上述 3 个文件随 npm tarball 发布 |

### 1.2 契约文档（在包根，随 `files` 发布）

- `pi-mailbox/contract.md:1`（标题 `contractVersion: 2`）共 **395 行**，被 `pi-mailbox/package.json:44` 显式列入 `files`，随包发布。§0 信箱根 `:13`、§1 presence `:43`、§2 inbox `:118`、§4 写方清单 `:236`、§5 版本策略 `:246`、§7 变更记录 `:332`、§9 弃用表 `:368`。
- 包内源码多处把它当「真源」引用：`pi-mailbox/src/contract.mjs:33`、`pi-mailbox/index.ts:35`、`pi-mailbox/src/attachments.ts:7`、`pi-mailbox/src/contract.mjs:39`。

### 1.3 产品代码里的版本常量（`*_API_VERSION` / `CONTRACT_VERSION`）

全仓 `export const <X>_API_VERSION|CONTRACT_VERSION` 共 **14 处**：

- `pi-mailbox/src/contract.mjs:42` `MAILBOX_API_VERSION = 2`；`:48` `CONTRACT_VERSION = 2`（旧名 alias）
- `pi-auto/src/contract.mjs:26` `AUTO_API_VERSION = 2`；`:28` `CONTRACT_VERSION = AUTO_API_VERSION`
- `pi-session-integrity/core.mjs:29` `SESSION_INTEGRITY_API_VERSION = 3`；`:36` `CORE_API_VERSION = 3`（被 `:33` 注释锁定字面形状，供 `src/core-loader.mjs:119` 与用例正则读取）
- `pi-session-registry/src/registry.mjs:27` `REGISTRY_API_VERSION = 1`；`:33` `PRESENCE_CONTRACT_VERSION = 2`
- `pi-session-inject/src/inject.mjs:14` `INJECT_API_VERSION = 1`
- `pi-agent-handoff/src/provider.ts:40` `HANDOFF_API_VERSION = 1`
- `pi-peer-agent/src/spawn-api.mjs:54` `SPAWN_API_VERSION = 1`
- `pi-hub-client/index.mjs:30` `HUB_CLIENT_API_VERSION = 1`
- `pi-source-gate/index.mjs:21` `SOURCE_GATE_API_VERSION = 1`
- `pi-auto/src/units/session/handoff-bridge.ts:23` `HANDOFF_PROVIDER_API_VERSION = 1`（镜像常量）

契约出口实现本体：`pi-mailbox/src/contract.mjs`（166 行）+ `contract.d.mts`（74 行）；`pi-auto/src/contract.mjs`（243 行）+ `contract.ts`（27 行）+ `contract.d.mts`（41 行）；`pi-mailbox/src/deprecations.mjs`（132 行，契约 §9 的代码化）。

### 1.4 文档里的对外面登记与口径

- `docs/ownership.md:136`「§4 对外契约面（import 出口 / `globalThis` provider / 版本常量）」区间 `:136`–`:173`（共 **38 行**，占 211 行 ownership 的 18%）。逐行登记：`:145` 信箱写方面、`:146` 信箱读方面（点名 `contract-check.mjs` C28 与 `presence.test.mjs:600,621`）、`:147` 在线名册面、`:148` 会话完整性面、`:151` 判活视图、`:152` 交接 provider、`:153` 拉起平级会话 provider；`:168` 记录 wechat `renderUnit`/`parseExecStart` 留给 contract-check C19 读；`:197`、`:203` 记录 C33 对拍覆盖。
- `docs/ownership.md:99` §3 工具名/命令名（37 行）、`:174` §5 协作链与 kickoff 三层（38 行）。
- `docs/capabilities.md:57` 声明「`pi-mailbox/bin/contract-check.mjs` 仅是契约字符串断言，G5 排除」；`:65` 声明 C34 对拍；`:85` §4 G5 机检口径把 `contract-check.mjs` 列入 `G5_EXCLUDE_FILES`；`:132` 延后项表引用 `contract-check` C34。
- `docs/plugin-review.md`（61 行）与 `scripts/plugin-review.mjs:710`：`if (path.basename(f).startsWith("contract-check")) continue;` —— 契约工具被专门排除在 import 扫描之外。

### 1.5 测试里的契约断言

- 含 `API_VERSION` / `CONTRACT_VERSION` 断言的测试文件 **12 个**、断言相关行 **59 处**。
- 契约专属用例文件 = 2 个、**635 行**（占测试 LOC 2.09%）：`pi-mailbox/test/contract.test.mjs`（363 行，`:96`/`:97` 锁 `MAILBOX_API_VERSION`/`CONTRACT_VERSION`，`:154` 注释「先改 contract.md 再改 fixture」）与 `pi-auto/test/contract-liveness.test.mjs`（272 行，`:57` 锁 `AUTO_API_VERSION=2`）。
- 其余契约锚点用例：`pi-session-integrity/test/reload-cache.test.mjs:129`（正则读 `export const CORE_API_VERSION` 字面量）、`:140` 改写 core.mjs 注入版本失配；`pi-wechat-gateway/test/unit-render.test.mjs:37`/`:38`（C19 锚点 `renderUnit`/`parseExecStart`）；`pi-source-gate/test/source-gate.test.mjs:29`；`pi-hub-client/test/hub-client.test.mjs:48`；`pi-session-registry/test/registry.test.mjs:44`/`:45`；`pi-session-integrity/test/core.test.mjs:88`；`pi-agent-handoff/test/provider.test.mjs:41`；`pi-mailbox/test/presence.test.mjs:358`（契约自检节）。

### 1.6 门禁脚本（仓级，不在产品包内）

- `tools/verify.sh:91` 一腿 `run "contract（跨仓契约 C1-C32）" node pi-mailbox/bin/contract-check.mjs`；`:21` 注释仍写「contract-check 27 条」（**已过期**，实际 32 个 C-id / SUMMARY pass=34）。
- `scripts/gate-lib.sh:109`–`:118` `contract()` 腿，硬编码路径 `pi-mailbox/bin/contract-check.mjs`（`:112`、`:116`）。
- 根 `package.json:36` `"contract": "node pi-mailbox/bin/contract-check.mjs"`。
- `scripts/check-release-face.sh:16` 注释声明 npm 段三种形态与 **contract-check C25 同源**；`:46` 12 个 workspace 清单由契约门 C26 对齐。
- `scripts/check-registration-matrix.mjs:29` 把「跨包 API 面」划归 `contract-check.mjs`。
- `scripts/check-catalog.mjs`（148 行）、`scripts/prepublish-scan.mjs`（338 行）、`scripts/check-portability.mjs` 为独立门；`pi-mailbox/README.md:248`、`:266`、`:275`、`README.md:19`、`build.py:539` 记录运行口径。

## 2. 量化：契约散在产品代码里的体量

| 分项 | 行数 | 占产品 LOC（35261） |
|---|---|---|
| 契约工具 `contract-check.mjs` + `contract-c29.mjs` | 1945 行 | 5.52% |
| 快照数据 `core-exports.snapshot.txt` | 60 行 | 0.17% |
| 契约出口实现 `pi-mailbox/src/contract.mjs` + `.d.mts` | 240 行 | 0.68% |
| 判活契约出口 `pi-auto/src/contract.mjs` + `.ts` + `.d.mts` | 311 行 | 0.88% |
| 弃用表 `pi-mailbox/src/deprecations.mjs` | 132 行 | 0.37% |
| **契约产品代码小计** | **2688 行** | **7.62%** |
| 纯工具+出口实现（不含快照/弃用） | 2496 行 | 7.08% |
| 契约文档 `pi-mailbox/contract.md`（随包发布） | 395 行 | 当量 1.12% |
| 契约专属用例 2 个（`contract.test.mjs`、`contract-liveness.test.mjs`） | 635 行（测试） | 测试 LOC 2.09% |
| 对外面登记文档 `docs/ownership.md` + `docs/capabilities.md` | 346 行（docs） | 占 docs 407 行的 85.01% |

- 随 npm tarball 一起发布的契约行数（工具 1909 + c29 36 + 快照 60 + contract.mjs 166 + d.mts 74 + contract.md 395）= **2640 行**；加上 `pi-auto` 311 行 = **2951 行**会进入发布产物。
- `pi-mailbox` 包内 `bin/` 4 个文件里 3 个是契约工具（`contract-check.mjs`、`contract-c29.mjs`、`core-exports.snapshot.txt`），只有 `mailbox-send` 是产品 CLI。

### 2.1 contract-check 的边界（验证什么 / 谁调它）

- **验证什么**：32 个 C-id 检查函数（C1–C29、C32–C34；C30/C31 随 pi-orchestrator 退役删除，见 `:44` 注释与 `pi-mailbox/CHANGELOG.md:49`），分 10 段：`:194` C1–C4 信箱根单一真源、`:346` C5–C8 pi-auto 状态根/单元分层、`:486` C9–C12 wechat/handoff、`:584` C13 write-guard、`:614` C14–C17 跨包衔接、`:918` C18 MCP 协议版本、`:959` C19 systemd 模板、`:1007` C20–C24 文档⊇代码/快照/schema、`:1283` C25–C26 发布面与 CI 对齐、之后 C27–C29、C32–C34（`pi-mailbox/bin/contract-check.mjs:1182`、`:1239`、`:1296`、`:1463`、`:1496`、`:1662`）。
- **实测结果**：本次只读运行 `node pi-mailbox/bin/contract-check.mjs` → `SUMMARY pass=34 fail=0`，rc=0（`:1908` 打印 SUMMARY；`:1866` 是跑段起点）。唯一写盘路径是 `:93` 的 `--update-snapshot`。
- **谁调它**：`tools/verify.sh:91`（默认 12 腿之一）、`scripts/gate-lib.sh:110`（plan gate 的 `contract` 腿）、根 `package.json:36`（`npm run contract`）、`pi-mailbox/README.md:248`（宣称 0 PASS / 1 FAIL / 77 SKIP）；被 `scripts/plugin-review.mjs:710` 与 G5 白名单（`docs/capabilities.md:85`）显式排除。**没有任何 `npm test` 或产品运行路径调用它** —— 它是纯跨仓 gate。

## 3. 迁移设计

### 3.1 目标形态（三选一）

**建议：仓库级独立目录 `tests/contracts/`（不是独立 npm 包）**。理由：

1. 契约门判据本身**跨 21 个 workspace**（C28 扫描 21 个 workspace，`:1239`），它不属于任何一个产品包；放到独立目录后 `pi-mailbox/package.json` 的 `files`（`:39`–`:46`）可以去掉 `bin` 里的契约工具与 `contract.md`，发布 tarball 立即少 **2640 行**契约内容。
2. 不选「独立包」（workspace package）：独立包要进 `package.json` workspaces、`registry.tsv`、`scripts/ci-matrix.json`、catalog、release-face 与注册面，会新增一次发布与版本同步负担；而 C25/C26 正是校验这些台账的门，契约工具进注册面会形成循环。`docs/capabilities.md:57` 已把这类验证器定性为「不是第二份实现」，可见它本就该是**仓级工具**。
3. 不选「留在 `pi-mailbox` 内独立目录」：仍随 tarball 发布，产品包 LOC 与发布面不下降，只解决了目录组织。
4. 落地形态：`tests/contracts/check.mjs`（迁 `contract-check.mjs`）、`tests/contracts/c29.mjs`、`tests/contracts/snapshots/core-exports.txt`、`tests/contracts/fixtures/`；`tests/` 不进任何包 `files`，且现有 G5/plugin-review 的排除规则可改为目录级排除（`scripts/plugin-review.mjs:710` 的 basename 特判可删）。

### 3.2 契约文档与 ABI 常量怎么处理

- **`contract.md` 归 `docs/`**：移到 `docs/contract-mailbox.md`（或 `docs/contracts/mailbox.md`），并从 `pi-mailbox/package.json` 的 `files` 去掉 `contract.md`；`README.md` / 包内注释的 `contract.md §x` 锚点改路径。C2（`:264`，读 `pi-mailbox/contract.md`）与 C20（`:1023`）的读取路径同步改。代价：约 395 行移动 + 约 8 处锚点更新。
- **API_VERSION 常量**：**保留最小 ABI 常量**（推荐），不提取 JSON 清单。原因：常量被运行期跨进程/跨包版本校验读取（`pi-session-integrity/src/core-loader.mjs:119` 的 `CORE_API_VERSION_EXPECTED` 失配报错、`pi-session-integrity/test/reload-cache.test.mjs:129` 正则），提出 JSON 反而新增 IO 依赖与失败面；但可加一个**仓级契约清单 `tests/contracts/versions.json`** 作为只读镜像（门禁校验「清单 ↔ 包内常量」一致），常量本体仍留包内。弃用表 `pi-mailbox/src/deprecations.mjs`（132 行）留在包内（运行期可读的弃用登记），仅在租约满 1.0.0 时清理。

### 3.3 分步迁移路线（每步可独立回滚）

| 步 | 改什么 | 等价验证 | 回滚/风险 |
|---|---|---|---|
| S1（P0） | 新建 `tests/contracts/`，原样搬迁 `contract-check.mjs`（1909 行）、`contract-c29.mjs`（36 行）、`core-exports.snapshot.txt`（60 行）；把 `:96` 的 `target` 路径与 `:1040` 的 `snapshotRel` 改为相对 `ROOT` 的新路径；同步改 `tools/verify.sh:91`、`scripts/gate-lib.sh:112`/`:116`、根 `package.json:36`、`pi-mailbox/README.md:248`/`:266`/`:275`、`README.md:19`、`build.py:539` | 迁移前后各跑一次，`SUMMARY pass=34 fail=0` 完全一致；`git diff --stat` 确认纯 rename+路径替换 | 回滚 = 反向 rename + 3 处入口路径还原；风险低（~10 处引用） |
| S2（P1） | 改 `pi-mailbox/package.json`：`files` 去掉 `bin`（保留 `bin/mailbox-send` 单文件列入）与 `contract.md`；把 `contract.md` 移到 `docs/contract-mailbox.md`；同步 C2/C20 读取路径与注释锚点 | `bash scripts/check-release-face.sh --offline`、`node scripts/check-portability.mjs`、`npm pack --dry-run` 看文件清单；contract-check 仍 `pass=34 fail=0` | 回滚 = 还原 `files` 与 `git mv`；风险：外部仓库若按 `node_modules/pi-mailbox/contract.md` 读文档（`docs/ownership.md:145` 登记外部 14 文件消费 `pi-mailbox/contract` 出口，但消费的是 **mjs 出口**不是 md），需先 grep 确认无外部引用 md 路径 |
| S3（P2） | 把 `.d.mts` 声明与契约专属用例边界整理：`pi-mailbox/src/contract.mjs`/`pi-auto/src/contract.mjs` 保留（产品出口，不可外迁）；新增 `tests/contracts/versions.json` 镜像并由新门校验「清单 ↔ 包内 14 处常量」 | `npm test`（全包用例数不变）、contract-check 新增 1 条版本清单校验 | 回滚 = 删清单与校验；风险低 |
| S4（P2，可选） | `publish` 侧把 `scripts/prepublish-scan.mjs`（338 行）的契约路径引用改到新目录；`pi-mailbox/CHANGELOG.md`、`docs/capabilities.md:85`、`docs/ownership.md:146`/`:168`/`:197`/`:203` 文字口径同步 | 全量 `bash tools/verify.sh` 12 腿 PASS | 纯文档/门禁路径，风险极低 |

**代价估算**：搬迁 **2005 行代码**（1909+36+60）+ **395 行文档** + 约 **10 处入口引用** + **8 处文档锚点**，共约 **2900 行** 触及；预计 3 个工作批（S1 一批、S2 一批、S3+S4 一批），每批 <1 小时工作量，无产品行为变更。

## 4. 边界：哪些断言留包内，哪些外部化

**必须留在包内 `test/`（运行行为类）**：
- 版本常量锁定与导出面：`pi-mailbox/test/contract.test.mjs:96`/`:97`、`pi-auto/test/contract-liveness.test.mjs:57`、`pi-session-registry/test/registry.test.mjs:44`/`:45`、`pi-session-integrity/test/core.test.mjs:88`、`pi-source-gate/test/source-gate.test.mjs:29`、`pi-hub-client/test/hub-client.test.mjs:48`、`pi-agent-handoff/test/provider.test.mjs:41`（`INJECT_API_VERSION` 见 `pi-session-inject/test/inject.test.mjs:29`）——它们验证包自身导出，隔离发布后必须仍随包跑。
- 行为/形状夹具：`contract.test.mjs` 的 payload 形状、`presence.test.mjs:358` 的契约自检、`reload-cache.test.mjs:129`/`:140` 的版本失配行为、`unit-render.test.mjs:37`/`:38` 的 `renderUnit`/`parseExecStart`。
- **理由**：npm 单包 CI checkout 时没有 monorepo 根，外部化会让包内失去回归保护。

**应外部化到 `tests/contracts/`（跨仓契约 gate / 发布面清单）**：
- 跨包对拍类：C1（wechat↔mailbox 根解析）、C3、C27、C33、C34 等「两份实现行为同式」断言。
- 文档↔代码一致性：C2（contract.md 版本）、C20（presence 必填集 doc⊇code）。
- 发布面/元数据门：C25（registry npm 段↔package.json）、C26（CI matrix↔workspaces）、C32（无 `export *`）。
- 快照冻结面：C21（导出名快照）、C23（AutoState schema）及其 `.snapshot` 数据。
- 仓库结构类：C7 写方清单、C8 单元分层、C17 无 tmux/守护进程残留、C28 读方入口唯一。
- **理由**：这些断言读写**跨包文件与仓级台账**，本质是 repo 级 gate；放进任何产品包的 `test/` 都会形成对同仓其他包的发布期依赖（当前正是借 `pi-mailbox` 这个发布包当宿主）。

## 5. 优先级与首批建议

- **P0（首批，必做）**：S1 —— 把 1909 行 `contract-check.mjs` + 36 行 `contract-c29.mjs` + 60 行快照迁到 `tests/contracts/`，入口改 3 处脚本。收益：产品包发布面立即去掉 2005 行契约工具，`pi-mailbox` 的 `bin` 只剩 1 个 CLI；等价判据是 `SUMMARY pass=34 fail=0` 逐字一致。
- **P1（第二批）**：S2 —— `contract.md`（395 行）移出包 `files` 归 `docs/`，C2/C20 读取路径与 8 处锚点同步；发布 tarball 少 2640 行契约内容。
- **P2（第三批，可选）**：S3/S4 —— `tests/contracts/versions.json` 镜像校验 14 处 `*_API_VERSION` 常量、门禁路径与文档口径收尾（`docs/ownership.md:136`–`:173`、`docs/capabilities.md:85`、`tools/verify.sh:21` 的过期「27 条」文案）。

**不建议做**：把版本常量或 `contract.mjs`/`contract.mjs`（pi-auto）出口实现迁出产品包（它们是被运行期 import 的 ABI 面），也不建议新起独立 npm 包（会与 C25/C26 的台账形成循环依赖，并多一份发布负担）。

## 6. 未决分歧 / 风险

1. **`contract.md` 位置**：归 `docs/` 与 `docs/plugin-review.md`/`docs/capabilities.md` 并列，或归 `docs/contracts/`；取决于是否预期文档站按目录组织（现状 `docs/` 只有 3 个文件，迁移后 4 个）。本次建议平铺 `docs/contract-mailbox.md`。
2. **`core-exports.snapshot.txt` 与 AutoState schema 快照**（C21/C23）是否算「数据」进 `tests/contracts/snapshots/` 还是保留在门禁内联常量；本次建议独立文件便于 `--update-snapshot` 明确重生（`:93`–`:96`）。
3. **外部仓是否引用发布包内 `contract.md` 路径**：仅 grep 本仓确认无代码引用；`pi-hub` 等外部仓不在本机可查范围，S2 前需确认（`docs/ownership.md:145` 只登记外部消费 `pi-mailbox/contract` 出口，未登记 md）。
4. **`tools/verify.sh:21` 的「contract-check 27 条」为过期描述**，实际 32 个 C-id / SUMMARY pass=34；不属本次只读迁移范围，需在 S4 顺手改。
