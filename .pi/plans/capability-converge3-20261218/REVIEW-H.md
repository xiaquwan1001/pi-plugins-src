# REVIEW-H —— capability-converge3 lane H 独立复核（只读）

- 复核对象：`/home/xuqianhui/pi-plugins` 工作树未提交改动（18 个文件，0 staged，0 untracked）
- 复核依据：`.pi/plans/capability-converge3-20261218/HUB-HTTP.md`、`PLAN.md` lane H 行、`expected-paths.txt`、`/home/xuqianhui/pi-hub/.pi/plans/hub-protocol-discuss-20261218/REPORT.md`
- 复核方式：只读 review + 临时目录对照（临时 root 复制仓、还原 HEAD 旧实现做阳性/差分控制）；**未改任何源码、未修 finding**
- 结论（verdict）：**PASS**（P0=0、P1=0、P2=8）

## 实测命令与数字

| 命令 | 实测结果 |
|---|---|
| `git status --porcelain` / `git diff --stat` | 18 files modified（+740/−125）；staged 0；untracked 0；无临时件 |
| `node tools/boundary-gates.mjs g5` | `G5 capabilities=13 violations=0` |
| 阳性控制：临时 root 还原 HEAD 三消费方后 `g5 --root` | `violations=3`（`pi-agent-handoff/src/providers/hub.ts`←P1、`pi-peer-agent/src/transports/hub.mjs`←P1+P2、`pi-taskboard/src/boot.mjs`←P3+P4） |
| 误伤合成控制（临时 root，web-search 放与 hub 无关的 `res.text()+JSON.parse(text)` / `...authHeaders()+fetchImpl()`） | 2/2 均 `FAIL G5:hub-http`（当前仓内 0 误伤；前瞻风险记 P2-3） |
| `node pi-mailbox/bin/contract-check.mjs` | `SUMMARY pass=34 fail=0`（C34 PASS） |
| `bash .pi/plans/capability-converge3-20261218/gate.sh --lane H` | `pass=1 fail=0 skip=0`，rc=0 |
| `bash .pi/plans/capability-converge3-20261218/gate.sh --lane E` | `pass=1 fail=0`（写面条目全在盘上） |
| `bash tools/verify.sh --tests` | `SUMMARY pass=14 skip=0 fail=0 mode=full`，rc=0（含 release-face --tests pass=20） |
| `npm test -w pi-hub-client` | tests 21 / pass 21 / fail 0 |
| `npm test -w pi-agent-handoff` | tests 140 / pass 134 / fail 0 / skipped 6 |
| `npm test -w pi-peer-agent` | tests 62 / pass 62 / fail 0 |
| `npm test -w pi-taskboard` | tests 107 / pass 107 / fail 0 |
| HEAD×当前 三消费方差分矩阵（临时树，9 场景 ×2 endpoint ×41 响应例） | `total=738 diffs=20`；其中 18 例为假响应自相矛盾（`text()` 与 `json()` 互斥，真 `Response` 不可达），**2 类真实边界差异见 P2-2** |
| `grep -n '\.pi/plans/' docs/capabilities.md` | 0 命中（rc=1） |
| 台账核对 | registry 用例数 21/140(+6skip)/62/107 与实测一致；`release-face --tests` pass=20 fail=0；`pi-hub-client` version 仍 0.1.3（CHANGELOG「未发布…版本/依赖未 bump」+ registry「本地工作树未 bump」口径一致） |

## Correct（做得对、有证据）

- **写面**：全部 18 个改动文件都在 `expected-paths.txt` 的条目下（`pi-hub-client/**`、三消费方 src、`pi-taskboard/test/**`、`contract-check.mjs`、`tools/boundary-gates.mjs`、`docs/capabilities.md`、`registry.tsv`、`catalog.json`、`.pi/plans/.../`）；无无关改动、无临时件、无 staged/untracked。唯一疑点是 `expected-paths.txt:4,6` 被施工方自行加了两条（见 P2-1）。
- **pi-hub-client 传输面确实零业务语义**（`pi-hub-client/index.mjs:198-277`）：
  - `HUB_PATHS` 仅 5 个路径字面量并 `Object.freeze`（198-204）；query 由调用方拼。
  - `hubFetchJson`（222-261）：URL=`endpoint.url+apiPath`；头复用 `authHeaders`（`index.mjs:171-174`，小写 `authorization`，空 token 不加）；`content-type` 仅 `body !== undefined`（226）；**只在显式 `timeoutMs` 时挂 `AbortSignal.timeout`**（230，无默认值）；无重试；无 401/404/429 词表；`fetchImpl` 可注入（223、231）；一次 `res.text()` 后 `JSON.parse`（235-250），`json()` 仅作无 `text()` 的兜底（251-259）；空串/非法 JSON 交 `parsed:false`+`body:null`+`rawText`（242-260）。
  - `hubErrorOf`（271-277）：嵌套/扁平都认，缺字段 `""`/`hub returned <status>`，不改写/不分类。
  - `index.d.mts:46-96` 与运行时导出逐一对应；`HUB_CLIENT_API_VERSION` 仍 1（纯新增，向后兼容）。
- **三消费方行为保持**（对照 HEAD 源码 + 738 例差分矩阵 + C34/包内新测试）：
  - handoff（`pi-agent-handoff/src/providers/hub.ts`）：`hubSubmit` 仍**无超时**（C34 与 `hub-provider.test.mjs:305` 断言 `init.signal === undefined`）；URL/头/body 与旧实现逐字节一致；成功非 JSON→`hub-bad-response`；`401`→`unauthorized`、`409 old_busy`→`old-busy`+retryable、400 词表、500 retryable 全同；`hubCapability` 非 JSON/非 2xx 仍 `undefined`；导出名/签名/返回形状不变。（注：HUB-HTTP.md 表里写的「handoff 有 from_not_found/old_busy 掉 from 重试」在 HEAD 就不存在，本次未增未减——见 P2-7。）
  - peer（`pi-peer-agent/src/transports/hub.mjs`）：`HUB_TIMEOUT_MS` 仍在每次 attempt 新建 `AbortSignal.timeout`（190-196）；掉 `from` 重试循环、`droppedFrom`/`lineage` 完全保留（179-252）；401→`hub_unreachable`(retryable)、404/405 非 JSON→`hub_too_old`、429/409/400 词表与 `kindForSource` 未动；`hubProbe` 404/405 语义不变；导出名与返回形状不变（删掉的 `readBody`/`errorOf` 原本就是模块私有）。
  - taskboard（`pi-taskboard/src/boot.mjs:728-744`）：`hubRequest` 仍由调用方传 `timeoutMs`（默认 5000、health 1500、POST sessions `BOOT_OPEN_TIMEOUT_MS=60_000`，`boot.mjs:54/926/944/956/999/1065`，与 `docs/capabilities.md:60` 的「5s/1.5s/60s」一致）；返回形状 `{ok,status,data}` 不变；非 JSON 非空→`{raw:text}`、空→`null`（740）；未解析 endpoint 走 `"<unresolved>"` 并抛 `code:"hub_unreachable"`+`cause`（736-742，C34/boot 新测试断言）。
- **C34 对拍是真断言**：`pi-mailbox/bin/contract-check.mjs:1661-1865` 用注入 `fetchImpl` 覆盖 `hubFetchJson`（URL/头/body/signal/parsed/rawText/空/401/`hubErrorOf` 兜底）、handoff（无 signal、URL、非 JSON、401）、peer（掉 `from` 重试 2 次请求体、超时 signal、401、坏 JSON）、taskboard（形状/头/signal/`{raw}`/空/未解析守卫），无联网、无空壳。包内新增测试同样断言 `signal` 有无、头、URL、body、重试次数（`hub-provider.test.mjs:289-315`、`hub-spawn.test.mjs:306-340`、`boot.test.mjs:1025-1073`、`hub-client.test.mjs:284-388`）。
- **G5 hub-http**：`tools/boundary-gates.mjs:577-593`；`legacy: []`、`owners: ["pi-hub-client/index.mjs"]`；无默认超时/无重试/无词表；阳性控制三旧实现全红（见上表）。
- **文档/台账**：`docs/capabilities.md:60/116` 口径与实现一致且无 `.pi/plans/` 字面量；`registry.tsv` 三包 + hub-client 用例数与实测一致且标「本地工作树未 bump」；`catalog.json` summary 与 `package.json` description 同步；`pi-hub-client/README.md`/`CHANGELOG.md` 与导出面一致；未 bump 版本（0.1.3）在 CHANGELOG 与 registry 都写明了理由，合理。

## Findings

### P0（阻断合并）
无。

### P1（发布前应修）
无。

### P2（记录 / 可选改进）

1. **写面清单被施工方自行扩了两条**
   - 位置：`.pi/plans/capability-converge3-20261218/expected-paths.txt:4,6`（`+pi-agent-handoff/test/**`、`+pi-peer-agent/test/**`）
   - 证据：`git diff expected-paths.txt` 显示这两条是本次工作树里新加的；`PLAN.md:25` 的 lane H 写面行也没列这两个 test 目录。
   - 影响：改动内容本身只是三个包的新增测试（合理且 HUB-HTTP.md 验收要求「三包测试」+「阴控」），未越界到实现文件；E1 仍 PASS。属流程瑕疵而非行为问题。
   - 最小修：无需改代码；后续 lane 启动时把三包 `test/**` 预声明进写面（本轮收口记录即可）。

2. **文档写「行为零变化」，实测有 2 处未登记的边界差异（均为加固）**
   - 位置：`pi-agent-handoff/src/providers/hub.ts:145-146`、`:161-162`；`docs/capabilities.md:60`、`pi-hub-client/CHANGELOG.md:4-9`
   - 证据（差分矩阵复现，临时树还原 HEAD 对比）：
     - `hubSubmit` 收到 `200/201` 且体为合法 JSON `null`：HEAD 抛未捕获 `TypeError: Cannot read properties of null (reading 'id')`；现在返回 `{ok:false, reason:"hub-bad-response", message:"no session id in response", retryable:false}`（因新代码加了 `res.body && typeof res.body === "object"` 守卫）。
     - 错误体 `{code:"", message:"..."}`：HEAD `reason:""`；现在 `reason:"http-400"`（`rawCode || \`http-${res.status}\``，旧代码用的是 `typeof code === "string"`）。
   - 影响：两处都是把「抛错/空 reason」变「明确失败」，无回归方向风险；但与「行为零变化」的措辞不符，且现测试未覆盖这两例。
   - 最小修：把 `docs/capabilities.md:60` / `CHANGELOG` 的「行为零变化」改成「行为保持（2 处边界加固：成功态 `null` JSON 体由抛 TypeError 改为 `hub-bad-response`；空 `code` 空串由空 reason 改为 `http-<status>`）」，或在 `hub-provider.test.mjs` 补 2 条断言锁定。

3. **G5 `hub-http` 两条 pattern 偏通用，未来合法 fetch 会被误伤**
   - 位置：`tools/boundary-gates.mjs:582`（`/\.\.\.authHeaders\s*\([\s\S]{0,1200}?fetchImpl\s*\(/`）与 `:586`（`/res\.text\s*\(\)[\s\S]{0,300}?JSON\.parse\s*\(\s*text\s*\)/`）
   - 证据：临时 root 合成控制：在 `web-search/` 放一段与 hub 无关的 `const text = await res.text(); JSON.parse(text)` → `FAIL G5:hub-http`；放 `const headers = { ...authHeaders(endpoint) }; fetchImpl(\`${endpoint.url}/v1/health\`, { headers })` → 同样 `FAIL G5:hub-http`。当前仓库 0 误伤（`g5 violations=0`），只是前瞻风险；`:579-580` 注释「web-search 等其它合法 fetch 不命中」对当前仓成立、对一般写法不成立。
   - 最小修：把第 4 条收紧成与 hub 上下文同函数体（如要求同函数体内出现 `authHeaders|/v1/`），或把注释改为「当前仓库内其它 fetch 调用均不命中（通用文本解析写法会命中，属有意从严）」。

4. **`hubFetchJson` 吞 `res.text()` 读流异常，与「不吞错/如实交出」措辞略有出入**
   - 位置：`pi-hub-client/index.mjs:239-241`；对照 `index.d.mts:77` 与 `index.mjs:217-219` 注释
   - 证据：`try { rawText = await res.text() } catch { rawText = "" }` → 读流失败与「空响应」不可区分（返回 `parsed:false, rawText:""`）。旧 taskboard 就是 `.catch(() => "")`（行为保持），peer/handoff 旧实现走 `res.json()` 抛错也收敛成非 JSON（结果一致）。仅影响排障可观测性与文档承诺。
   - 最小修：注释/d.mts 写明「读流异常按空串处理」，或返回可选 `textError` 字段（不强制）。

5. **peer `hubProbe` 现在会读响应体**
   - 位置：`pi-peer-agent/src/transports/hub.mjs:121-126`（经 `hubFetchJson` → `index.mjs:235-250`）
   - 证据：HEAD 的 `hubProbe` 只判 `res.ok`/`res.status`、不读 body；现在 `hubFetchJson` 无条件读 `text()`。返回字段与 `reason` 完全不变（差分矩阵 `peer.hubProbe` 0 diff），且仍在同一个 `AbortSignal.timeout(60s)` 下；影响仅是对非 2xx 响应多一次 body 读取（连接复用/极慢流体会多等，但受同 signal 约束）。
   - 最小修：无必须动作；记录即可。

6. **taskboard `hubRequest` 显式 `timeoutMs: null` 语义变化**
   - 位置：`pi-taskboard/src/boot.mjs:734,739`
   - 证据：旧实现无条件 `AbortSignal.timeout(timeoutMs)`（`timeoutMs = null` ⇒ 按 0 立即超时）；新实现经 `hubFetchJson`（`index.mjs:230`）对 `null` 视为「不设超时」。当前调用点不传 `null`，默认 5000 保持，属契约边角。
   - 最小修：无必须动作；若要完全对齐旧口径可在 `hubRequest` 里 `timeoutMs ?? 5000` 或保持现状并在注释注明。

7. **计划文档状态未回填 + HUB-HTTP.md 对 handoff 重试的旧描述偏差**
   - 位置：`.pi/plans/capability-converge3-20261218/HUB-HTTP.md:3-4,12`（仍写 deferred/未启动；表里写 handoff「`from_not_found`/`old_busy` 时掉 `from` 重试」），`PLAN.md:25`（仍写「触发门未满足前不启动」）
   - 证据：HEAD 的 `pi-agent-handoff/src/providers/hub.ts` 从来没有掉 `from` 重试（只有 `retryable: code === "old_busy" || status >= 500`）；本次实现与测试（C34、README）正确写成「handoff 无超时/401/非 JSON」，未照抄该错误描述。属既有工单口径偏差 + 收口回填项，非本次 diff 引入。
   - 最小修：收口时同步 HUB-HTTP.md 状态（已实施）与 PLAN lane H 状态，并把 handoff 那一格的重试描述改成与实际一致。

## 残余风险 / 后续项

- 需由 supervisor 在合并前复跑（本次已在工作树实测通过，数字见上表）：
  `node tools/boundary-gates.mjs g5`、`node pi-mailbox/bin/contract-check.mjs`、`bash .pi/plans/capability-converge3-20261218/gate.sh --lane H`、`bash tools/verify.sh --tests`、四包 `npm test -w <pkg>`。
- 发布面：`pi-hub-client` 新增 3 个导出但版本维持 0.1.3（`本地工作树未 bump` 约定）；真正 publish 前必须 bump（minor）并重跑 `release-face --tests` / `verify.sh --content`。
- `pi-hub-client/index.d.mts` 的 `HubFetchJsonResult.status: number` 在极端假响应（缺 `status`）下运行时会得到 `undefined`；真 `Response` 不会出现，如要严格可改成 `number | undefined` 或兜底 `Number(res?.status) || 0`。
- 假响应若 `ok` 为 truthy 非布尔（`1`/对象），`hubFetchJson` 用 `res?.ok === true` 会判 `ok:false`（旧三消费方用真值判断）；真实 `Response.ok` 是布尔，现有测试全用布尔。若外部测试夹具用 `ok: 1` 需注意。
- G5 `hub-http` 目前依据「实现体」而非「调用点」，如后续出现合法的 hub 周边 fetch 封装，需按 P2-3 收紧 pattern 而非加 legacy 白名单。
