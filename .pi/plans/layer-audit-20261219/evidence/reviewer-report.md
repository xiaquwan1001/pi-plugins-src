# 独立复核报告 —— layer-audit-20261219（lane a 产出 + lane b 报告）

**复核人**：reviewer（只读，未改任何源码）｜**时间**：2026-12-19｜**工作树**：main，未 commit（BASE 04ab5e8 + 27 个改动文件 + 2 个未跟踪目录）

**结论**：**REJECT** —— 主交付（文档漂移修复 + 形态收敛）语义正确、gate/verify 全绿、报告抽核全对；但 catalog 版本 bump 打破了 `pi-plugins-ecosystem` 的 2 条用例（workspace 测试套件变红），且现有 gate 未覆盖该包 ⇒ 构成假绿与被 diff 引入的回归。

---

## 0. 复核动作与证据（全部自己重跑，不采信自报）

| 项 | 命令 | 结果 |
|---|---|---|
| 全 lane gate | `bash .pi/plans/layer-audit-20261219/gate.sh` | rc=0；`PASS A1 fix` / `PASS A2 contract` / `PASS B1 research` / `PASS E1 surface`；`SUMMARY pass=4 fail=0 skip=0`（注：不带 `--lane` 时 `LANE=all` 也会跑 e1） |
| 全仓验证 | `bash tools/verify.sh` | rc=0；G1/G2/G4/G5/contract(pass=34)/release-face(pass=25)/prepublish-scan(block=0)/docs-gate/registration-matrix(pass=1 rows=105 packages=21)/catalog/portability(pass=21)/typecheck 全 PASS；`SUMMARY pass=12 skip=0 fail=0 mode=fast` |
| 结构体检 | `node scripts/plugin-review.mjs --mode structure --json --no-write` | rc=0；`structure.findings` 共 5 条：**共管未登记 = 0**；其余 4 条 P2 均为未改动包的 README 主题缺项（pi-session-inject / pi-hub-client / pi-source-gate / pi-project-rules），1 条 P1 为 `pi-hub-client/index.mjs:resolveHubEndpoint` 未登记重复候选 —— 四包 README/源码本轮均不在 diff 内 ⇒ **均为既有，非本轮引入** |
| 写面核对 | `git status --porcelain` / `git diff --stat` | 27 改 + `web-search/src/` 新 + `.pi/plans/layer-audit-20261219/`；逐条对照 expected-paths.txt ⇒ **越界文件 0**（明细见 §1） |
| 测试用例数 | 独立跑 5 包 + 受影响包 | web-search 50/50、pi-project-rules 23/23、pi-agent-handoff 140（134 pass + 6 skip）、pi-file-write-guard 100/100、pi-mailbox 144/144 均与自报一致；**pi-plugins-ecosystem 23 tests → 21 pass / 2 FAIL（rc=1）** |
| 报告 LOC 对拍 | 同口径脚本重算 15 包 | 15/15 与报告数字**逐包一致**（含 TOTAL 30725），见 §4 |
| 历史锚点 | `git log -1` | 抽 2 条实锚 + 4 条旁证全部存在（见 §4） |

---

## 1. 写面与版本字段（任务 4）

**越界文件数 = 0**。对照 `expected-paths.txt` 的每一条：

- `docs/ownership.md`、`docs/capabilities.md` ✓
- `web-search/`（README/CHANGELOG/package.json/tsconfig/bin/websearch.mjs/mcp-server.mjs/test/*、删根 5 个 .ts、新增 `src/`）✓
- `pi-project-rules/`（package.json/CHANGELOG）✓
- `pi-agent-handoff` / `pi-file-write-guard` / `pi-mailbox` 的 `package.json` + `CHANGELOG.md` ✓
- `.pi/responsibility/registration.tsv`、`registry.tsv`、`pi-plugins-ecosystem/catalog.json` ✓
- `tsconfig.json`、`scripts/plugin-review.mjs`：**未改动**（无需）✓
- `.pi/plans/layer-audit-20261219/`（计划件 + `evidence/l2-volume-report.md`）：只有报告落在 expected-paths 声明的 evidence 文件，其余为计划骨架；无额外产品文件。

**版本面一致性**：5 包 `package.json` / `CHANGELOG.md` 顶条 / `catalog.json` version / `registry.tsv` install 列 `npm:@版本` 四处互相对上（handoff 0.13.10、file-write-guard 0.5.6、mailbox 0.12.8、web-search `pi-web-search-local` 0.5.5、project-rules 0.2.0）。catalog diff 只动这 5 个 `version` 字段，无其他字段改动。

**未同步项（不属 lane a 写面，但收口必须做）**：
- `package-lock.json` 五个 workspace 条目 version 仍是旧值：`9405`(handoff 0.13.9)、`9439`(file-write-guard 0.5.5)、`9480`(mailbox 0.12.7)、`9554`(project-rules 0.1.1)、`9704`(web-search 0.5.4)。前例 `04ab5e8` 在同批更新了 lock（`git show 04ab5e8 --stat` 含 package-lock.json 25 行）。→ E 收口需 `npm install --package-lock-only`。
- `registry.tsv` 的「活跃」列 5 行未更新（见 §2 的 Finding C）。
- 根 `README.md:72/78` 仍是旧 npm 版本/旧活跃叙述（E 的 README 回填）。

---

## 2. 发现

### Finding A（P0，阻断）—— catalog bump 打破 `pi-plugins-ecosystem` 用例，gate 未拦截

- **位置**：`pi-plugins-ecosystem/test/catalog.test.mjs:62`（断言 `installSpec(pi-mailbox) === "npm:pi-mailbox@0.12.7"`）；`pi-plugins-ecosystem/test/status.test.mjs:84`（正则 `/0\.9\.0.*!=.*0\.12\.7/`）。
- **证据**：`npm test -w pi-plugins-ecosystem` → `ℹ tests 23 / pass 21 / fail 2`，rc=1
  ```
  ✖ installSpec pins the catalog version; npmNameFromSource handles scopes and pins
  ✖ doctor fails a declared local path that does not exist and warns on version drift
  ```
  两处硬编码的 `pi-mailbox@0.12.7` 与 `pi-plugins-ecosystem/catalog.json:24` 新值 `0.12.8` 冲突。BASE 上 catalog 与断言同为 0.12.7 ⇒ **由本轮 diff 引入**。
- **最小修法**：`catalog.test.mjs:62` 改 `@0.12.8`；`status.test.mjs:84` 正则改 `0\.12\.8`；`status.test.mjs:33`/`:88` 的夹具串顺手同步为 0.12.8（当前能过但语义变味）。这三处不在 `expected-paths.txt` ⇒ 需把 `pi-plugins-ecosystem/test/**` 补进写面（或明确归 E 收口并在 E 前修）。
- **为何 gate 没抓到（假绿风险）**：`legs/a1-fix.sh:9-14` 只对 5 包跑 `npm test -w`，不含 `pi-plugins-ecosystem`；`tools/verify.sh` 的 12 道门也不跑任何 workspace 用例。⇒ bump catalog/版本类改动可静默破别包用例。建议 a1-fix.sh（或 verify.sh）追加 `npm test -w pi-plugins-ecosystem`（受影响面最小、成本 ~1s）。

### Finding B（P1，发布前必修）—— package-lock.json 五个 workspace 版本落后于 package.json

- **位置**：`package-lock.json:9405/9439/9480/9554/9704`（见 §1 列出的旧版本号）。
- **证据**：`node -e 'require("./package-lock.json").packages["web-search"].version'` → `0.5.4`（package.json 已 0.5.5），其余同理；`04ab5e8` 先例证明本仓惯例是同批刷新 lock。
- **最小修法**：E 收口跑 `npm install --package-lock-only` 并纳入提交（lane A 按 PLAN「不碰 package-lock.json」未做，属预期内的挂账，但必须在发布前关掉，否则 `npm ci`/发布面版本漂移）。

### Finding C（P2，报告项）—— registry.tsv「活跃」列 5 行未随 bump 更新，且 PLAN/LANE 文本与 expected-paths 矛盾

- `registry.tsv:53`（活跃 0.13.9 vs npm 0.13.10）、`:56`（0.5.5 vs 0.5.6）、`:60`（0.5.4 vs 0.5.5）、`:61`（0.12.7 vs 0.12.8）、`:96`（0.1.1 vs 0.2.0）。对照 `04ab5e8`：上一版发布提交同时改了 install 列与活跃列（新增当版叙述）⇒ 本轮只改了 install 列，活跃列与「本地工作树未 bump：…」旧述留着。归 E 的发布面回填，但需在大表刷新时一并写。
- 计划文本矛盾：`PLAN.md` lane 表与 `LANE.md:8` 写「不改 registry.tsv / catalog.json」，而 `expected-paths.txt`（mtime 11:54，晚于 LANE.md）把两者列入写面，lane A 也确实改了它们（且 `verify.sh` 的 release-face 门要求 catalog/package.json 版本一致）。建议订正 PLAN/LANE 文字或注明后者为准。

### Finding D（P2，阴性控制）—— `a2-contract.sh` 第 6 段「阴性控制」是空断言；`b1-research.sh` 的历史锚点计数被版本号灌水

- `legs/a2-contract.sh:46-49`：`grep -q "session_start" docs/ownership.md` 删掉 pi-project-rules 行照样 PASS，没有真的做「抹掉一行 ⇒ 判据变红」的对照。
  - 但**不是假绿**：同腿第 2 段走真实 `structure.findings`，正则 `/共管未登记/` 与 `scripts/plugin-review.mjs:920` 的 `(${owners.size} 包共管未登记)` 精确对应；JSON 解析失败会 exit 1 → `fail=1`；且缺行方向是 fail-safe（documented 为空 ⇒ owners 不可能全被覆盖 ⇒ 必报重叠）。当前 `共管未登记=0` 是真结果。
  - 建议（可选，不改门也可）：把第 6 段改成用 `sed` 生成一份抹掉 `pi-project-rules` 的临时 ownership 文本、喂给同一解析判据，断言能报出 4 个事件名之一。
- `legs/b1-research.sh:15`：`history anchors` 正则含 `0\.[0-9]+\.[0-9]+`，实测 26 个命中里大半是版本号；够弱的门槛（真正把关的是第 18 行 LOC 对拍，那一条是实数对拍且 15/15 命中）。

### Finding E（P2，报告微差）—— lane B 报告的两处口径小误差（不影响主结论）

- `evidence/l2-volume-report.md` §3 第 2 条：标题「跨仓契约 gate 独占 6.2%」，同句又写「1909 行（+ contract-c29.mjs 36 行）」；1909/30725=6.21%，1945/30725=6.33%。建议写「6.3%（含 c29）」或只报 1909 的 6.2%。
- §2.5 把 web-search 写成「包根 2124（Flatten 形态，供 lane A 迁 src/）」——复核时源码已在 `src/`，数字未变（2818 一致），但读者若在 lane A 之后读会以为仍在包根；该句已注明「供 lane A 迁 src/」，且报告标了 BASE=04ab5e8，可接受。建议加一句「（lane A 后路径为 src/，行数不变）」。

---

## 3. 语义审查（任务 5 抽样）

- **web-search 形态收敛**：`git show HEAD:web-search/X.ts` 与 `web-search/src/X.ts` 逐文件 diff —— 5 个文件内容一致，唯一差异是 `src/providers.ts:450` 的 helper 相对路径 `./bin/browserfetch.mjs` → `../bin/browserfetch.mjs`（正确，指向 web-search/bin）。无行为变更。
  - 入口与清单：`web-search/package.json` `pi.extensions`/`exports["."]` 均 `./src/index.ts`，`files` 用 `"src"` 替换 5 个根条目（仍含 `mcp-server.mjs`/`bin`/`docs`/README/CHANGELOG/LICENSE）✓。
  - 调用方：`bin/websearch.mjs:21` `SRC=join(HERE,"..","src")`，三处 `jiti.import(join(SRC, ...))` ✓；`mcp-server.mjs:41` `join(HERE,"src","tools.ts")` ✓（其余仍 import `./bin/exec.mjs`、`./bin/jiti.mjs`，仍有效）；`web-search/tsconfig.json` include 改 `src/*.ts`（根 `tsconfig.json:39` `web-search/**/*.ts` 覆盖，typecheck 门 PASS）✓。
  - 断链扫描：全仓（排除 node_modules/archive/历史 .pi/plans）无残留 `web-search/index.ts|config.ts|...` 引用；`docs/ownership.md:28/113/114/115/129` 与 `.pi/responsibility/registration.tsv:80-84` 已同步为 `web-search/src/index.ts:<line>`；`docs/capabilities.md:63/77/116/124` 已同步为 `web-search/src/config.ts`。唯一 `pi-mailbox/bin/contract-check.mjs:947` 引用的是 `web-search/mcp-server.mjs`（未移动）✓。
- **pi-project-rules exports**：`package.json` `exports["."]=./extensions/project-rules.ts`、`"./engine"=./src/engine.mjs`、`./package.json` 保留；`node -e 'import("pi-project-rules/engine")'` 复核可用（a2 段 5 PASS，我也在 a2 重跑里看到 PASS）。仓内无任何包根 `import "pi-project-rules"` 消费方（grep 全仓仅命中 registry/tsconfig/catalog/生态用例名字，以及本计划自己的 a2 腿）。CHANGELOG 标破坏性 0.2.0 ✓。
- **docs/ownership.md §1 三行**：`project-rules.ts` 实际行号 `session_start:13`（`guard.init`）、`session_tree:16`（`onSessionTree`）、`session_compact:19`（`onSessionCompact`）—— 三处登记与源码逐行对得上；`tool_call`/`tool_result` 行本就登记未动 ✓。§4 新增「项目规则引擎」行描述与 package.json/源码一致 ✓。
- **docs/capabilities.md**：补 `mcp-stdio-server`（L1 段，`index.mjs#serveStdio`、消费方 wechat/web-search —— 与 `mcp-server.mjs` 的 `import { serveStdio } from "mcp-stdio-server"` 对应）✓；L2 清单补 `pi-project-rules`/`pi-plugins-ecosystem`/`pi-hub-status`/`pi-session-registry writer 扩展` ✓。
- **3 包 files 补 docs**：`package.json` 均加 `"docs"`，`portability` 门 0 problem，plugin-review `filesMissing=[]` ✓（README 引用的 `docs/demo.png` 确实在包内——portability 门已核过 tarball 清单）。
- 未见行为破坏、断链或漏同步（除 Finding A/B/C）。

---

## 4. lane B 报告抽核（任务 6）

**LOC 对拍（脚本按报告 §1 口径现场重算，15 包全对）**：
pi-auto 5083｜pi-taskboard 5591｜pi-mailbox 3824｜pi-session-integrity 2885｜web-search 2818｜pi-agent-handoff 2504｜pi-peer-agent 2436｜pi-file-write-guard 1758｜pi-project-rules 1537｜pi-session-registry 723｜pi-plugins-ecosystem 578｜pi-reload-queue 368｜pi-undo 241｜context-meter 197｜pi-hub-status 182｜**TOTAL 30725** —— 与报告逐项一致，0 偏差。

**历史锚点抽核（2 条实锚 + 4 条旁证，全部为真）**：
- `e0d7015` = `2026-09-18 feat: multi-provider web search plugin…`（报告 2.5 记 2026-09-18 首发）✓
- `84e7e79` = `2026-11-27 feat: agent-initiated session handoff (session_handoff + /handoff-new)`（报告 2.6）✓
- 旁证：`ddfc5e4`（2026-12-19 project-rules P0 MVP）、`0a72675`（Add 'pi-auto/' from commit 006adcc）、`45dd50b`（Add 'pi-mailbox/' from commit 4622e30）、`04ab5e8`（BASE 描述）全部对得上。

**关键结论证据核验**：
- 「契约 gate 非产品逻辑」：`pi-mailbox/bin/contract-check.mjs` 实为 **1909 行**（+`contract-c29.mjs` 36 行），头部第 2 行自述「跨仓契约 gate（唯一机检真源，不含产品逻辑）」✓ —— 报告已把 6.2% 单列，并把「策略 40% / 防御 20% / 文案 30% / 搬运 10%」明确标为「判断（interpretation，非测量）」✓。
- 注释率抽核（我的独立口径）：pi-project-rules 4.4%、pi-taskboard 4.6%、pi-peer-agent 30.2%、pi-session-registry 29.8% —— 与报告 4.4% / 4.6% / 30.1% / 29.7% 一致（≤0.1pp 差为块注释尾行口径差）✓；总量空行 6.6%、注释 18.5% 自洽（2031/30725、5691/30725）✓。
- 报告 §4 诚实记了三处缺证（历史断点=子树 Add、四分类无机械判据、未做 clone 检测），并指出 `pi-session-integrity/README.md:7` 版本漂移（我复核 README 确写「本仓 0.6.0（未发布；npm latest=0.5.7）」而 package.json 0.10.6）✓。

---

## 5. 阴性控制视角（任务 7）

- **a2-contract.sh**：11 条阳性断言都是「缺了就红」的真断言（ownership 三事件 awk 精确匹配表格式、web-search 根无 .ts、三个 build 字段、3 包 files、exports["."] 精确串、engine 可 import、共管未登记=0）。**共管未登记那条方向 fail-safe**（见 Finding D）。空夹具/空报告情形：`REVIEW_JSON` 为空 → `JSON.parse` 抛 → exit≠0 → `fail=1`，不会误 PASS ✓。唯一弱点是第 6 段自称「阴性控制」实际只是非空护栏（Finding D）。
- **b1-research.sh**：`[ -s "$R" ]` 空报告直接 FAIL（exit 1）✓；行数≥60、15 包名 grep、LOC 实数对拍三条都是真判据；若包目录缺失 `readdirSync` 抛错 → node 非 0 → FAIL ✓。弱点只是 anchors≥8 阈值被版本号满足（Finding D）。
- **a1-fix.sh**：`bash tools/verify.sh` + 5 包 `npm test -w`，rc 传递正确（用 `PIPESTATUS[0]` 而不是 tail 的 rc）✓ —— 但覆盖面漏掉 `pi-plugins-ecosystem`，正是 Finding A 漏过的原因。
- **e1-surface.sh**：expected-paths 每条存在性检查；缺清单 exit 3（SKIP 而非 PASS），口径正确 ✓。

---

## 6. 复核用命令（供 re-check）

```bash
cd /home/xuqianhui/pi-plugins
bash .pi/plans/layer-audit-20261219/gate.sh; echo rc=$?
bash tools/verify.sh 2>&1 | tail -3; echo rc=${PIPESTATUS[0]}
node scripts/plugin-review.mjs --mode structure --json --no-write > /tmp/pr.json && \
  node -e 'const j=require("/tmp/pr.json");const f=j.structure.findings;console.log(f.length, f.filter(x=>/共管未登记/.test(x.msg)).length)'
npm test -w pi-plugins-ecosystem   # 当前 rc=1（Finding A）
```

## 7. Merge verdict

**REJECT**（修完 Finding A 后即可转 PASS-WITH-NOTES；Finding B 需在 E 发布收口关闭）。

- 必须修：`pi-plugins-ecosystem/test/catalog.test.mjs:62`、`pi-plugins-ecosystem/test/status.test.mjs:84`（→ `0.12.8`）；并把该测试目录加入 `expected-paths.txt`，或明确在 E 修。
- 发布前必修：`package-lock.json`（`npm install --package-lock-only` 刷新 5 个 workspace 版本）+ `registry.tsv` 活跃列 / 根 README 回填。

---

# 二轮复核（追记，2026-12-19）

**复核人**：reviewer（第二人，只读，未改任何源码/未改仓库）；**对象**：worker 声称已修完 P0/P1/P2 后的工作树（HEAD 仍 `04ab5e8`）。

**二轮结论**：**PASS-WITH-NOTES**（上轮 5 项 finding 全部真闭环；四条必跑命令全 rc=0；剩余 3 条均为 P2 说明性事项、不阻断发布收口）。

## 0. 四条命令重跑（全部本地自己跑，不采信自报）

| 命令 | 退出码 | 关键输出行 |
|---|---|---|
| `bash .pi/plans/layer-audit-20261219/gate.sh` | **rc=0** | `PASS A1 fix` / `PASS A2 contract` / `PASS B1 research` / `PASS E1 surface`；`SUMMARY pass=4 fail=0 skip=0` |
| `bash tools/verify.sh` | **rc=0** | `PASS registration-matrix … rows=105 packages=21`、`PASS catalog 与 21 个 workspace 包一致`、`PASS portability … pass=21 fail=0`、`PASS typecheck`；`SUMMARY pass=12 skip=0 fail=0 mode=fast` |
| `npm test -w pi-plugins-ecosystem` | **rc=0** | `ℹ tests 23 / pass 23 / fail 0`（与自报 23/23 一致） |
| `gateplan check .pi/plans/layer-audit-20261219` | **rc=0** | `SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0` |

## 1. 上轮 5 项 finding 逐条闭环核对

| # | 级别 | 状态 | 复核证据 |
|---|---|---|---|
| Finding A | P0 | **已闭环** | `catalog.test.mjs:62` → `npm:pi-mailbox@0.12.8`；`status.test.mjs:33/:84/:88` 夹具与正则同步 `0.12.8`（`git diff` 逐行核对，未动其他断言）；`npm test -w pi-plugins-ecosystem` 23/23、rc=0。假绿根因：`legs/a1-fix.sh:9` 循环已加入 `pi-plugins-ecosystem`（现 6 包），`a1-fix.sh:11-14` 用 `PIPESTATUS[0]` 取 npm rc、非 0 即 `exit 1`；`expected-paths.txt:15` 已声明 `pi-plugins-ecosystem/test/`。 |
| Finding B | P1 | **已闭环** | `git diff package-lock.json` 仅 5 处版本行（+5/-5，无其他字段）：handoff `0.13.9→0.13.10`、file-write-guard `0.5.5→0.5.6`、mailbox `0.12.7→0.12.8`、project-rules `0.1.1→0.2.0`、web-search `0.5.4→0.5.5`；独立脚本对拍 package.json / lock / catalog 三处 5 包版本逐一一致。 |
| Finding C | P2 | **已闭环** | (a) `registry.tsv` 5 行 install 列已是新版本（0.13.10/0.5.6/0.12.8/0.5.5/0.2.0），「活跃」列仍是旧值（0.13.9/0.5.5/0.5.4/0.12.7/0.1.1）——按 `PLAN.md:19` 与 `LANE.md:9` 的「经裁定 A」明确留归 lane E，口径自洽。(b) 文本矛盾已消：`PLAN.md:19` / `LANE.md:7` 写面均补入 `pi-plugins-ecosystem/{catalog.json,test/**}`、`package-lock.json`；`expected-paths.txt:14-16` 已列。(c) 越界改动 0：`git status --porcelain` 32 条逐条对 `expected-paths.txt`（目录前缀规则）全命中。 |
| Finding D | P2 | **已闭环** | `a2-contract.sh:46-48` 第 6 段已改文案并实测为「非空护栏（不是阴性控制）」，不再冒充阴性对照 ✓ 诚实；`b1-research.sh:13-17` 日期 `20XX-XX-XX` 与短哈希分别计数（实测 **dates=22、commit anchors=19**，均 ≥8；19 条全为仓内真实 commit，另 6 个跨仓/历史旁证 sha 也全部能 `git log -1` 解析）✓。 |
| Finding E | P2 | **已闭环** | `l2-volume-report.md:120` 已改「跨仓契约 gate 占 **6.3%（含 c29）**」并给出 1909(6.2%)+36=1945(6.3%)（1945/30725=6.33% 现算一致）；`:129` 单列 1909=6.2% 亦一致。残留：`:19`/`:61` 仍写「Web 源码在包根 … lane A 要迁 src/」，但报告头部锚定 `BASE 04ab5e8`，可接受（见 Finding 3）。 |

## 2. 本轮 delta diff 审查（有无新引入问题）

- `legs/a1-fix.sh`：新增 `pi-plugins-ecosystem` 到测试循环；`set -uo pipefail` + `PIPESTATUS[0]` 正确传递 npm rc；`timeout -k 10 300` 每包独立。**无假绿**（见 §3 阴性对照）。
- `legs/a2-contract.sh`：第 6 段改称「非空护栏」；第 2 段仍走真实 `plugin-review.mjs --mode structure --json` 并 `JSON.parse`（解析失败 exit≠0 → `fail=1`）。**无假绿**。
- `legs/b1-research.sh`：锚点计数已拆成日期/哈希两门；哈希正则 `\b[0-9a-f]{7,40}\b` 在本报告 19 命中全部是真实 sha（无版本号/英文单词灌水）；真正的强判据仍是 LOC 实数对拍（15 包，现场重算 0 偏差）。
- 测试与版本面：`catalog.test.mjs:63` 保留 `npmNameFromSource("npm:pi-mailbox@0.12.7")` 属纯解析单测、不读 catalog，**不构成失真**；`status.test.mjs` 三处 0.12.8 一致。
- 写面：未见 typo/误改；`docs/*`、`web-search/**`、`registry.tsv`、`package-lock.json`、`catalog.json`、`pi-plugins-ecosystem/test/*` 全部在 `expected-paths.txt` 内；`tsconfig.json`、`scripts/plugin-review.mjs` 未动（无需）；根 `README.md`/`sessions.md` 未动（归 lane E，与 PLAN 一致）。
- 注：`.pi/plans/layer-audit-20261219/evidence/reviewer-report.md` 与本报告 `.gitkeep` 未列入 `expected-paths.txt`（复核产物，非 lane A 写面；e1-surface 只查存在性、不查越界），仅记录不阻断。

## 3. 阴性控制视角（临时副本，未改仓库）

把 `pi-plugins-ecosystem` 整包复制到 `/tmp/eco-neg`（`node_modules` 软链指向仓根），仅把 `test/catalog.test.mjs:62` 断言回退成 `npm:pi-mailbox@0.12.7`，跑 `node --test 'test/*.test.mjs'` ⇒ **rc=1，`ℹ tests 23 / pass 22 / fail 1`，失败用例 = `installSpec pins the catalog version; npmNameFromSource handles scopes and pins`**。
⇒ 断言真的从 `catalog.json` 读版本、**不是同义反复**；配合 `a1-fix.sh:9-14`（该包在循环内且 rc 被检查），若再把 0.12.8 写回 0.12.7，**A1 腿必红、gate 必 FAIL**。2026-12-19 第一轮「bump catalog 静默破别包用例」的假绿路径已封死。

## 4. 二轮新增/残留问题（均 P2，不阻断）

1. **P2（文档口径）** — `LANE.md:10/16` 两 lane 状态仍写「待派」，而两 lane 产出均已落盘并已过两轮复核；建议 E 收口时顺手改「已交付/已复核」。证据：`LANE.md` 全文。
2. **P2（写面声明）** — `expected-paths.txt` 未列 `evidence/reviewer-report.md`（与 `.gitkeep`）；属复核产物、非 lane A 写的产品文件，可不改；若要 e1-surface 覆盖「复核产物」可补一行。
3. **P2（报告措辞）** — `l2-volume-report.md:19/:61` 「源码仍在包根（Flatten 形态，供 lane A 迁 src/）」现为过去时；报告已锚 `BASE 04ab5e8` 且 §0 有说明，可接受；若要绝对无歧义可加「（lane A 后为 `src/`，行数不变）」。

## 5. 二轮 Merge verdict

**PASS-WITH-NOTES**（允许进入父会话发布收口）。上轮 Finding A（P0）、B（P1）、C/D/E（P2）全部真闭环；四门 rc=0；a1 腿的假绿路径经临时副本阴性对照证实已封。发布收口（lane E）仍需由父会话完成：`registry.tsv` 活跃列回填、根 `README.md`/`sessions.md` 回填、commit/tag/publish + `verify --content`。
