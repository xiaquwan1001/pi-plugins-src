# 独立复核 —— capability-extract-20261218（lane A/B/C/D 未提交改动）

**复核人**：reviewer 子代理｜**日期**：2026-12-18｜**BASE**：`9e216f0`（工作区未提交，未 commit/push/publish）
**只读复核**：未改任何源文件；本文件是唯一写入。

## 结论

**verdict: FAIL**（P0=2 / P1=2 / P2=8）

本计划自身的验收门（`gate.sh` 11 腿、g5、g4、contract、typecheck、catalog、registration、9 个包测试）**全绿且读数与 REPORT 一致**；但复核发现 2 个 P0（Plan 自身硬约束/可装性被破坏）与 2 个 P1（新包引起的机器门回归 + 未守卫的 undefined 崩溃路径），**建议修完 P0/P1 再收口 commit**。

---

## P0（阻塞）

### P0-1 `pi-taskboard` 仍 pin `pi-plugin-kit@0.6.1`，但本次 diff 让它 import 只存在于工作区 kit 的新导出 ⇒ 干净安装/CI 必坏

- **证据**：
  - `pi-taskboard/package.json:65` → `"pi-plugin-kit": "0.6.1"`（本次只加了 `pi-hub-client`/`pi-source-gate`，未同步 kit pin；lane A 同期已把 `pi-wechat-gateway/package.json:48` 从 0.6.1 抬到 0.6.3，lane D 漏了 taskboard）。
  - `pi-taskboard/src/boot.mjs:19` `import { agentDir, parseDurationMs, readJson } from "pi-plugin-kit"`、`pi-taskboard/src/pointer.mjs:12` `import { writeFileAtomic } from "pi-plugin-kit"`；这两个导出是**本次未提交 diff** 才加进 `pi-plugin-kit/index.mjs`（0.6.3 已发布版也没有；registry.tsv kit 行只记 0.6.3 的 6 个基元，不含它们）。
  - `package-lock.json:9656-9660` 仍保留 `pi-taskboard/node_modules/pi-plugin-kit: 0.6.1`（npm tarball）。即 `npm ci`/全新安装会在 `pi-taskboard/node_modules/pi-plugin-kit` 落 0.6.1；ESM 具名导入缺失导出会在加载期直接抛 `does not provide an export named ...`。
  - `npm ls pi-plugin-kit --all` 实测：`pi-taskboard@0.3.0 -> pi-plugin-kit@0.6.3 deduped invalid: "0.6.1" from ... pi-taskboard`（`npm error code ELSPROBLEMS`）。
  - 现在单测/门禁能绿，是因为 REPORT 说的「删除 4 处未跟踪的 nested node_modules/pi-plugin-kit@0.6.1 实体副本」——这是**未受跟踪的环境清理**，不随提交走，`npm ci` 会重建。
- **最小修**：`pi-taskboard/package.json` 改 `"pi-plugin-kit": "0.6.3"` 并刷新 `package-lock.json`（删掉 `pi-taskboard/node_modules/pi-plugin-kit` 那段 0.6.1，根 workspace 0.6.3 生效）；发版时先 bump/publish kit（0.6.4，含 `parseDurationMs`/`writeFileAtomic`）再发 taskboard。

### P0-2 `registry.tsv` 用例数未同步（wechat 93 → 实测 94），违反 PLAN 硬约束且 `release-face --tests` 实测 FAIL

- **证据**：
  - lane A 在 `pi-wechat-gateway/test/gateway.test.mjs:321-350` 新增 1 条 `realDeps.log → appendAuditLine` 用例；实测 `cd pi-wechat-gateway && node --test 'test/*.test.mjs'` → `tests 94 pass 94 fail 0`。
  - `registry.tsv:54`（pi-wechat-gateway 行）两处仍写 `用例 93`（活跃列「0.10.1 = ... 用例 93 未变」与说明列「用例 93（+1 条 live 联调用例...」）；本次 `git diff -- registry.tsv` 只动了 kit 行与新增 2 行，wechat 行未改。
  - `bash scripts/check-release-face.sh --tests` 实测：
    `FAIL S:test:pi-wechat-gateway registry 写的是 用例 93，实测 ℹ tests=94（pass=94 skip=0）` → `SUMMARY pass=19 fail=1`。
  - PLAN 硬约束明写「`registry.tsv` 用例数变化必须同步」。
- **最小修**：`registry.tsv:54` 两处 `用例 93` → `用例 94`（其余列可不动）。

---

## P1（发版前应修）

### P1-1 G2 状态根唯一写方回归：新包 `pi-source-gate/index.mjs:104` 构造 `<agentDir>/state/auto` 但不在白名单

- **证据**：
  - `node tools/boundary-gates.mjs g2` 实测：
    `FAIL G2:root:state/auto 出现白名单外的包：pi-source-gate/index.mjs:104（写方=pi-auto 读者=pi-peer-agent,pi-taskboard）` → `G2 roots=8 violations=1`（`bash tools/verify.sh` 因此 `pass=11 fail=1`，唯一红腿就是 G2，其余 11 腿含 G4/G5 均 PASS）。
  - 成因：`pi-source-gate/index.mjs:104` `const autoRoot = env?.PI_AUTO_AGENT_STATE?.trim() || path.join(agentDir(env), "state", "auto");` 命中了 `tools/boundary-gates.mjs:101` 的 marker `/["']state["']\s*,\s*["']auto["']/`；该路径解析逻辑从 `pi-peer-agent`/`pi-taskboard`（都在 readers 里）搬到新包，但 `tools/boundary-gates.mjs:104` 的 `readers: ["pi-peer-agent", "pi-taskboard"]` 没加 `pi-source-gate`；`docs/ownership.md:64` 读者列同样没提（该文件也不在 `expected-paths.txt` 写面内）。
  - 它只读 `takeover/allow.json`，不写状态根；属「新读者包需登记」，不是设计错误。
- **最小修**：`tools/boundary-gates.mjs:104` → `readers: ["pi-peer-agent", "pi-taskboard", "pi-source-gate"]`（注释写「只构造 takeover/allow.json 路径，不写」）；`docs/ownership.md:64` 读者列同步加 `pi-source-gate`（需把 `docs/ownership.md` 加进 `expected-paths.txt` 或本次显式豁免）。

### P1-2 `pi-taskboard/src/boot.mjs:949` 对 `endpoint.port` 无守卫解引用：非法 `listen.json` 端口 + `--wait-ready` 从优雅回退变 `internal-error`（exit 4）

- **证据**：
  - 已知行为边界「taskboard 非法 listen.json 端口且无 port 覆盖：旧回退 6768 → 现按统一口径 `undefined`」只在 `pi-hub-client/README.md:42`、`pi-hub-client/CHANGELOG.md:13` 与 `.pi/plans/.../REPORT.md` 记录，**taskboard 侧调用方没做 undefined 守卫**。
  - `pi-taskboard/src/boot.mjs:922` `const endpoint = resolveHubEndpoint({ env, port });`；`boot.mjs:949` `appendErr(\`...（端口 ${endpoint.port}）\`)` —— 这里不在 try/catch 内（同文件 `:737/:744` 的 `${endpoint.url}` 在 `hubRequest` 的 try 内会被转成 `hub_unreachable`，但 `:949` 直接 TypeError）。`pi-taskboard/src/cli.mjs:623-626` 兜底成 `envError("internal-error")` / 退出码 4。
  - 复现条件：`listen.json` 的 `port` 为 `0`/`-1`/`"abc"` 且未传 `--port`，且传 `--wait-ready N`（到 deadline 必走 `:949`）。旧实现在该畸形配置下回退 6768 继续跑，不会崩。
- **判断**：`undefined` 统一口径本身**可接受**（与 handoff/peer 一致、fail-closed 更诚实），但调用方必须守；否则是 diff 引入的崩溃路径。
- **最小修**：`boot.mjs:922` 之后加一对明确守卫（如 `if (!endpoint) { appendErr("taskboard boot: hub 端点非法（listen.json 端口无效且无 --port）"); return finish(BOOT_EXIT_CONFIG); }`），或在 `:949` 用 `endpoint?.port ?? "?"` 并降级为 `hub_unreachable` 跳过；可顺带在 `pi-taskboard/test/boot.test.mjs` 补一条非法端口夹具。

---

## P2（记录/建议）

1. **`expected-paths.txt` 与实际写面不一致**：diff 实际改了 `pi-plugins-ecosystem/test/catalog.test.mjs:24`、`pi-plugins-ecosystem/test/status.test.mjs:42`（新 lib 进 catalog 后这两条 `libs.sort()` 断言必须改，否则 ecosystem 21 用例会红），但 `expected-paths.txt:20` 只声明 `pi-plugins-ecosystem/catalog.json`。`legs/e1-surface.sh` 只检查「声明→盘上」单向，漏了这类越界。建议补 `pi-plugins-ecosystem/test/**`。
2. **`pi-hub-client/index.mjs:43` 注释不实**：「传 env 的语义与三个旧实现一致：`HOME` 只认传入的 env」——旧 `pi-agent-handoff/src/providers/hub.ts` 的 `configDir` 只用 `os.homedir()`，**不读 env.HOME**（peer/taskboard 才读）。迁移后 handoff 也读 `env.HOME`：正常进程 `HOME === os.homedir()` 无影响，但自定义 env/测试属未声明行为变化（REPORT 的 3 条已知边界未列此项，C33 用 `PI_HUB_CONFIG_DIR` 隔离所以没照到）。建议改注释为「peer/taskboard 旧口径」并按需在 handoff 记录；判断：可接受（统一口径）但注释须改准。
3. **`registry.tsv:75` kit 行依赖口径过期**：仍写「pi-wechat-gateway ... 仍 pin 0.6.1」（lane A 已改 0.6.3），且消费方清单没列 `pi-taskboard`（它仍 pin 0.6.1、本次起消费 kit 新导出）。与 P0-1 一起修。
4. **`pi-source-gate` 实际 6 导出 vs 锁定 5**：`node --input-type=module -e 'import("pi-source-gate")...'` → `SOURCE_GATE_API_VERSION,UNATTENDED_SOURCES,allowWorkspace,parseAllowDocument,resolveAllowFile,sourceAllowed`。PLAN/`docs/capabilities.md:24`/`registry.tsv` 写的导出面是 4 函数 + `UNATTENDED_SOURCES`（5 个），`SOURCE_GATE_API_VERSION` 是第 6 个（additive，但不在一一对应文档里）。建议 docs/capabilities.md:24 与 README/PLAN 口径补上该常量说明（hub-client 8 导出：`HUB_CLIENT_API_VERSION`+`DEFAULT_HUB_PORT`+6 函数，与文档一致）。
5. **G5 `source-gate` 新 pattern 弱化了「另一种写法的第二份实现」覆盖**：实测（内存正则，非写盘）——
   - 薄转出/薄适配不误伤：`pi-peer-agent/src/policy.mjs`、`pi-taskboard/src/pump.mjs` 对 4 条新 pattern 全部不命中 ✅；owner `pi-source-gate/index.mjs` 命中 3 条（parseAllowDocument/sourceAllowed/allowWorkspace）✅；旧 `HEAD:pi-peer-agent/src/policy.mjs` 命中 3 条、旧 `HEAD:pi-taskboard/src/pump.mjs` 命中 `workspaceAllowed`（整文件仍会红，阴性控制实测：临时 root 注入旧 pump → `FAIL G5:source-gate pi-undo/oldpump.mjs ... violations=1`）✅。
   - 但把旧 pump 那种**不带 `allow-version` 字样**的 fail-closed `parseAllowDocument` 单独放第二处，新 pattern `/function\s+parseAllowDocument\s*\([^)]*\)[^{]*\{[\s\S]{0,400}?allow-version/` 不命中（实测 `false`）；旧 pattern `/function\s+parseAllowDocument\s*\(/` 会命中。属棘轮收紧的已知取舍，建议后续补一条「parseAllowDocument 体内出现 `workspaces` 逐条校验」或恢复按名匹配的兜底。
6. **`resolveAllowFile` 第三份未纳入 G5**：`pi-source-gate/index.mjs:97-108` 与 `pi-peer-agent/src/spawn-api.mjs:73-81` 现为两份同口径实现（peer 未迁），G5 `source-gate` 不覆盖该符号；`docs/capabilities.md:57` 已如实记待办。本轮可接受。
7. **公开面内部引用**：`pi-hub-client/README.md:58` 引用仓内 `pi-mailbox/bin/contract-check.mjs` 的 C33，`pi-hub-client/index.mjs:11` 注释写「见 ASSESSMENT §4」。无 `.pi/plans/` 字面量、无本机绝对路径（新包内唯一绝对路径是 `pi-source-gate/test/source-gate.test.mjs:210-265` 的合成夹具 `/home/tester`，非本机路径），符合硬口径；如在意 npm 公开面可改成中性表述。
8. **`registration.tsv` 掺入无关刷新**：diff 里 `pi-agent-handoff`/`pi-mailbox`/`pi-auto`/`pi-undo`/`pi-reload-queue` 的行号整体 +1/重排（与本次 lane 无关）；`node scripts/check-registration-matrix.mjs --check` 实测 PASS（`rows=99 packages=20 no-surface=5(...,pi-hub-client,pi-source-gate)`），不影响正确性，收口 commit message 里注明即可。
9. **taskboard 显式 `PI_HUB_URL` 无 port 覆盖时不再经 URL 重写**（旧 taskboard 会丢默认端口/query、小写 host；现保留「去尾斜杠原串」）。REPORT 已记，hub-client README 只写「PI_HUB_URL（去尾斜杠）」、CHANGELOG 未点明 taskboard 侧差异；判断：**可接受**（与 handoff/peer 统一，`hubRequest` 拼接路径要求 base URL 不带 query），建议 taskboard README 补一句已知边界。

---

## 逐项复跑记录（本机实测）

| 检查 | 命令 | 实测 |
|---|---|---|
| 计划门 | `bash .pi/plans/capability-extract-20261218/gate.sh` | `SUMMARY pass=11 fail=0 skip=0`（rc=0） |
| G5 | `node tools/boundary-gates.mjs g5` | `G5 capabilities=11 violations=0`（rc=0） |
| G4 | `node tools/boundary-gates.mjs g4` | `G4 dispatchers=2 listed=2 violations=0`（rc=0） |
| 契约 | `node pi-mailbox/bin/contract-check.mjs` | `SUMMARY pass=33 fail=0`（含 C33 12 组夹具一致；C25/C26 覆盖 npm 段与 ci-matrix 20 项） |
| typecheck | `npm run typecheck` | rc=0（含新包 `index.d.mts` include） |
| catalog | `node scripts/check-catalog.mjs` | `PASS catalog 与 20 个 workspace 包一致` |
| registration | `node scripts/check-registration-matrix.mjs --check` | `SUMMARY pass=1 fail=0 rows=99 packages=20` |
| hub-client 用例 | `cd pi-hub-client && node --test 'test/*.test.mjs'` | tests 17 / pass 17 / fail 0 |
| source-gate 用例 | `cd pi-source-gate && node --test 'test/*.test.mjs'` | tests 17 / pass 17 / fail 0 |
| wechat 用例 | `cd pi-wechat-gateway && node --test 'test/*.test.mjs'` | tests 94 / pass 94 / fail 0 |
| taskboard 用例 | `cd pi-taskboard && node --test 'test/*.test.mjs'` | tests 103 / pass 103 / fail 0 |
| kit 用例 | `cd pi-plugin-kit && node --test 'test/*.test.mjs'` | tests 59 / pass 59 / fail 0 |
| peer 用例 | `cd pi-peer-agent && node --test 'test/*.test.mjs'` | tests 61 / pass 61 / fail 0 |
| handoff 用例 | `cd pi-agent-handoff && node --test 'test/*.test.mjs'` | tests 139 / pass 133 / skip 6 / fail 0 |
| auto 用例 | `cd pi-auto && node --test 'test/*.test.mjs'` | tests 194 / pass 194 / fail 0 |
| ecosystem 用例 | `cd pi-plugins-ecosystem && node --test 'test/*.test.mjs'` | tests 21 / pass 21 / fail 0 |
| G5 阴性控制（旧脚本） | `bash .pi/plans/capability-ownership-20261218/legs/a2-g5-negative.sh` | `A2_OK 阴/阳两侧通过` |
| G5 阴性控制（source-gate） | 临时 root 注入 `HEAD:pi-taskboard/src/pump.mjs` → `g5 --root` | `FAIL G5:source-gate pi-undo/oldpump.mjs ... violations=1`（rc=1） |
| G2（旧门，顺手跑） | `node tools/boundary-gates.mjs g2` | **FAIL** `pi-source-gate/index.mjs:104`（见 P1-1） |
| verify.sh（旧门，顺手跑） | `bash tools/verify.sh` | `pass=11 skip=0 fail=1`（唯一红=G2；G1/G4/G5/contract/release-face(inline)/prepublish-scan/docs-gate/registration/catalog/portability/typecheck 全 PASS） |
| release-face --tests（旧门） | `bash scripts/check-release-face.sh --tests` | `pass=19 fail=1`（唯一红=wechat 93↔94，见 P0-2） |
| 导出面 | `node --input-type=module -e 'import(...)'` | hub-client 8；source-gate 6（见 P2-4） |
| npm 依赖一致性 | `npm ls pi-plugin-kit --all` | 缺 `pi-taskboard` pin 0.6.1，`ELSPROBLEMS invalid`（见 P0-1） |

## 复核要点逐条结论

1. **新包形态（PASS）**：`pi-hub-client@0.1.0`、`pi-source-gate@0.1.0` 均 `dependencies` 缺失（零 runtime 依赖）、无 `pi` 字段、无 `extensions/`、无 `registerTool/registerCommand/事件`、纯 `.mjs`+手写 `.d.mts`；7+8 文件齐全（README/CHANGELOG/LICENSE/tsconfig/package.json/index.mjs/index.d.mts/test）；`package.json` workspaces / `tsconfig.json` include / `scripts/ci-matrix.json` validate / `catalog.json`（lib+requires：handoff←hub-client；peer←hub-client+source-gate；taskboard←hub-client+source-gate）/ `registry.tsv` 新行 / `registration.tsv` no-surface 全接线；新包文档无 `.pi/plans/`、无本机绝对路径。source-gate 导出 6 vs 锁定 5 见 P2-4。
2. **行为保持**：
   - hub-client C33：contract-check C33 12 组夹具仍一致；handoff/peer 薄包装剥掉 `port`、返回形状 `{url,token,tokenSource}` 与旧接口一致；`hubConfigDir`/`normalizeHubHost`/`opts.port`/`opts.configDir`/tokenSource 覆盖均有单测（hub-client 17 例）且 taskboard boot 原 3 条断言（`boot.test.mjs:962-978`）原样绿；lease 严格门槛完全未变（`git diff --stat -- pi-auto` 为空，`pi-auto/src/units/lease/index.ts:66` 原样，G5 legacy 唯一保留 lease）。已知边界：taskboard 非法 listen 端口 6768→undefined（已记录，但缺调用方守卫 → P1-2）；显式 `PI_HUB_URL` 保留去尾斜杠原串（已记录，可接受，建议 taskboard README 补记）；authHeaders 小写 `authorization`（与三处旧调用点一致，非行为变化）；**额外发现** handoff 的 env.HOME 语义变化（P2-2，注释不实）。
   - source-gate 3 处差异保持：`parseAllowDocument` 成功精确无 `problem`/失败带码（`source-gate/index.mjs:57-88`）；`allowWorkspace` 不做 realpath、pump 薄适配内部 realpath 失败保留原串（`pump.mjs:59-68`）；`PI_SPAWN_ALLOW_FILE > PI_TASKBOARD_ALLOW_FILE`（`source-gate/index.mjs:103-105` + `{taskboardEnv:true}`）。peer 61 / taskboard 103 用例数不变且全绿，两个 `deepEqual` 断言未改。
   - wechat audit-log：`pi-wechat-gateway/src/gateway.ts:360-363` 改调 `appendAuditLine(logFile, { kind, ...fields }, { maxBytes: Number.MAX_SAFE_INTEGER })`；`appendAuditLine`（`pi-plugin-kit/index.mjs:255-266`）产出 `{ts, kind, ...fields}`、`rotateLogUnique` 对 `size <= MAX_SAFE_INTEGER` 提前 return（不轮转、不 prune）、异常吞掉返回 false ⇒ 字段序/不轮转/失败静默三项保持；`pi-wechat-gateway/package.json:48` pin 0.6.3，`package-lock.json` wechat 依赖 0.6.3 且原 nested 0.6.1 条目已删除（同步）。新用例覆盖字段序、2MiB+1 不轮转、父路径为文件静默吞错。
   - kit 新导出：`parseDurationMs`（`pi-plugin-kit/index.mjs:398-404`）与旧 `boot.mjs` 逐字等价（同 regex `/^(\d+)(s|m|h|d)$/i`、同 `String(text ?? "").trim()`、同单位表、同 `Number.isSafeInteger` 守卫；`0s→0`、`null/undefined→null`、大小写/trim/全角/`+5m`/`150min`/溢出均按旧口径，kit 新增 1 正例 + 1 阴性样本用例共 59）；`writeFileAtomic`（`:103-130`）文本原样、`mode`/`dirMode`、失败清 tmp、返回 boolean；`pointer.mjs:209-212` 薄包装 `false` 时 throw（旧实现直接抛 fs 错，改为通用 Error + 路径，调用方行为等价），`pointer check` 字节一致由 taskboard 103 绿佐证；kit 用例 53→59、`registry.tsv:75` 已同步（同一行依赖口径过期见 P2-3）。
3. **G5/G4/轻量门（PASS，但旧门 G2/registry 见 P0/P1）**：`g5 capabilities=11 violations=0`；legacy 实测收紧正确——`audit-log` 仅 `pi-mailbox/src/log.mjs`、`pid-alive` 仅 `pi-session-registry/src/registry.mjs`、`hub-endpoint` 仅 `pi-auto/src/units/lease/index.ts`、`source-gate` 空、`duration-parse` 空、`atomic-rename` 仅 `pi-mailbox/src/contract.mjs`（`writePresenceJsonAtomic`/`web-search` 未被偷加进 legacy，`docs/capabilities.md §5` 稳健性待办仍在且逐项列明）。`g4 dispatchers=2 listed=2 violations=0`。
4. **文件域/元数据**：`git status` 逐项比对 `expected-paths.txt`——除 P2-1 的 2 个 ecosystem test 文件外全部在声明面内；`.pi/plans/project-rules-20261218/` 按任务例外保留；既有包 `version` 未 bump（`git diff -- package.json pi-*/package.json | grep '"version"'` 无输出）；未 commit（`git log -1` 仍 `9e216f0`）/未 push/未 publish。
5. 实跑读数见上表，全部与 REPORT 一致（唯一差异是 REPORT 未提的 G2 与 release-face --tests 红）。
6. 旧门封存口径：`verify.sh`/`prepublish-scan`/`pre-push` 不作为本轮验收；`prepublish-scan` 实测 `block=0`、`docs-gate` PASS、`portability` PASS、`release-face`（offline）PASS，仅 G2（语义门回归，已列 P1-1）与 release-face --tests（registry 用例数未同步，已列 P0-2）红。

## 稳健性待办确认

`docs/capabilities.md §5` 仍保留 4 项：mailbox `atomicWriteJson`/`rotateLog`、registry `pidAlive`/`readProcStart`/`writePresenceJsonAtomic`、`web-search/config.ts` 内联原子写、G5 未覆盖的第三/第四份原子写（补 pattern 前不得偷加 legacy）。本轮 diff **未**把 `writePresenceJsonAtomic` 或 `web-search` 加入任何 `legacy`；`atomic-rename.legacy` 只剩 mailbox contract，`log-rotate/audit-log.legacy` 只剩 mailbox log.mjs；`registry`/mailbox 仍按「暂留 + 待办」记录，无「永久例外 / 对拍门」表述。

---

## 复查（修复后）—— 2026-12-18（本轮只读；仅追加本段）

**结论：verdict: PASS-WITH-NOTES**（P0=0 / P1=0；上轮 2 P0 + 2 P1 全部闭环；P2 仍开放项如下，不阻塞收口）

### 修复闭环证据

| 上轮项 | 修复 | 本轮实测 |
|---|---|---|
| P0-1 taskboard pin kit 0.6.1 + lock nested 0.6.1 | `pi-taskboard/package.json:64-68` `pi-plugin-kit: 0.6.1 → 0.6.3`（并加 `pi-hub-client`/`pi-source-gate` 0.1.0）；lock 同步 | `grep -c 'pi-taskboard/node_modules/pi-plugin-kit' package-lock.json` → `0`（rc=1）；`npm ls pi-plugin-kit -w pi-taskboard` → `pi-taskboard@0.3.0 -> ./pi-taskboard └── pi-plugin-kit@0.6.3 -> ./pi-plugin-kit`（rc=0，无 invalid）；`git diff package-lock.json` 精确包含：workspaces 加 2 包 + `node_modules/pi-hub-client`/`pi-source-gate` link + `pi-taskboard` 依赖改 0.6.3/加 2 包 + 删除 `pi-taskboard/node_modules/pi-plugin-kit` 0.6.1 段 + 删除 `pi-wechat-gateway/node_modules/pi-plugin-kit` 0.6.1 段（wechat 0.6.3 同步），无其他意外改动；`git diff pi-taskboard/package.json` 仅上述依赖块。**P0-1 闭环** |
| P0-2 registry wechat 用例数 93 → 94 | `registry.tsv:54` 两处 `用例 93 → 用例 94`（活跃列 + 说明列） | `bash scripts/check-release-face.sh --tests` → `SUMMARY pass=20 fail=0 skip=0 mode=tests`（rc=0；其中 `PASS S:test:pi-wechat-gateway 用例 94`），上轮唯一红腿消失。**P0-2 闭环** |
| P1-1 G2 未登记 `pi-source-gate` reader | `tools/boundary-gates.mjs:104-105` `readers: ["pi-peer-agent", "pi-taskboard", "pi-source-gate"]`（+ 注释「只读 takeover/allow.json，不写」）；`docs/ownership.md:64` 读者列同步加 `pi-source-gate`；`expected-paths.txt:3` 已声明 `docs/ownership.md` | `node tools/boundary-gates.mjs g2` → `G2 roots=8 violations=0`（rc=0）。`grep -n pi-source-gate docs/ownership.md` → 命中 `:64`；`expected-paths.txt:3` 为 `docs/ownership.md`。**P1-1 闭环** |
| P1-2 boot.mjs `endpoint.port` 无守卫 | `pi-taskboard/src/boot.mjs:949` → `端口 ${endpoint?.port ?? "?"}`（git diff 仅此 1 行改动） | 实测复现（临时目录 `/tmp/p1_2_repro`，`PI_HUB_CONFIG_DIR` 下 `listen.json={"port":-1}` 无 `PI_HUB_URL`/无 `--port`，`waitReady:"1s"`，fake sleep/now）：`boot.resolveHubEndpoint(...) === undefined`；`runBoot(...)` → `code=0`，`stderr="taskboard boot: hub 在 1s 内没有就绪（端口 ?）\nBOOT warn workspaces_unreachable（inactive 标记与最近活动按空集合处理）\n"`，无 TypeError、未走 `internal-error`/exit 4。**P1-2 闭环**（可接受的最小守卫） |

### 逐项复跑读数（本轮实测）

| 检查 | 命令 | 实测 |
|---|---|---|
| lock 无 nested kit | `grep -c 'pi-taskboard/node_modules/pi-plugin-kit' package-lock.json` | `0`（无输出第 0 行） |
| taskboard kit 解析 | `npm ls pi-plugin-kit -w pi-taskboard` | `0.6.3 -> ./pi-plugin-kit`，rc=0 |
| 全树 kit（报告用） | `npm ls pi-plugin-kit --all` | `pi-taskboard -> 0.6.3` ✅；`ELSPROBLEMS invalid` 仅来自 `pi-file-write-guard`/`pi-mailbox`/`pi-session-integrity` 仍 pin 0.6.1（与 BASE 同，未在写面内；见 P2-a）、`web-search` 有真 0.6.1 |
| release-face tests | `bash scripts/check-release-face.sh --tests` | `SUMMARY pass=20 fail=0 skip=0 mode=tests`（rc=0） |
| G2 | `node tools/boundary-gates.mjs g2` | `G2 roots=8 violations=0`（rc=0） |
| G4 | `node tools/boundary-gates.mjs g4` | `G4 dispatchers=2 listed=2 violations=0`（rc=0） |
| G5 | `node tools/boundary-gates.mjs g5` | `G5 capabilities=11 violations=0`（rc=0） |
| 计划门 | `bash .pi/plans/capability-extract-20261218/gate.sh` | `SUMMARY pass=11 fail=0 skip=0`（rc=0，E1/A1/A2/B1/B2/B3/C1/C2/C3/D1/D2 全 PASS） |
| taskboard 用例 | `cd pi-taskboard && node --test 'test/*.test.mjs'` | `tests 103 / pass 103 / fail 0`（rc=0） |
| boot.mjs 守卫 | `git diff pi-taskboard/src/boot.mjs` + 上面 P1-2 复现 | 仅 1 行：`${endpoint.port}` → `${endpoint?.port ?? "?"}` |
| 越界文件 | `git status --porcelain` ↔ `expected-paths.txt` | 全部已声明（含新增 `docs/ownership.md`）；仍越界的只有上轮 P2-1 的 `pi-plugins-ecosystem/test/catalog.test.mjs`、`status.test.mjs`（本轮未新增） |
| 版本/提交面 | `git diff -- package.json pi-*/package.json \| grep '"version"'`；`git log --oneline -1` | 无既有包 version bump；仍 BASE `9e216f0`，未 commit/push/publish |

### 仍开放的 P2（记录，不阻塞）

- **P2-1（开放）** `expected-paths.txt:20` 仍只声明 `pi-plugins-ecosystem/catalog.json`，实际仍改 `pi-plugins-ecosystem/test/{catalog,status}.test.mjs`；`legs/e1-surface.sh` 只查「声明→盘上」。本轮未新增越界，但该缺口仍在（P0/P1 无关）。
- **P2-2（开放）** `pi-hub-client/index.mjs:43` 注释「传 env 的语义与三个旧实现一致」仍不实（旧 handoff 只用 `os.homedir()`，不读 `env.HOME`）。判断维持可接受，注释待改准。
- **P2-3（开放，且略更陈旧）** `registry.tsv:75` kit 行仍写「pi-wechat-gateway ... 仍 pin 0.6.1」且消费方清单不含 `pi-taskboard`；本轮 P0-1 修完后 taskboard/wechat 均 0.6.3，该行应与 `pi-plugin-kit/package.json`/各包实读对齐（另 `pi-peer-agent` 也 pin 0.6.3 且消费 kit，清单未列）。
- **P2-4（部分修）** `pi-source-gate/README.md:27-29` 已写 `SOURCE_GATE_API_VERSION = 1`；`docs/capabilities.md:24` 仍只列 5 个导出（缺该常量）——文档口径仍不完全一一对应，additive 非阻塞。
- **P2-5（开放）** G5 `source-gate` 的 4 条 pattern 本轮未动（`tools/boundary-gates.mjs:552-557`），仍属棘轮收紧的已知取舍：不带 `allow-version` 字样的第二份 `parseAllowDocument` 不命中。
- **P2-6（开放，已记录）** `pi-peer-agent/src/spawn-api.mjs` 的 `resolveAllowFile` 第三份仍未纳入 G5；`docs/capabilities.md:57` 仍如实记「待办」。
- **P2-7（保持记录）** 公开面引用：`pi-hub-client`/`pi-source-gate` `grep -rn '\.pi/plans\|/home/xuqianhui'` 无命中（无 `.pi/plans` 字面量/无本机绝对路径）；`pi-hub-client/README.md` 对 `pi-mailbox/bin/contract-check.mjs` 的引用仍属仓内引用，非阻塞。
- **P2-8（保持记录）** `registration.tsv` 无关行号刷新仍在 diff 内，`check-registration-matrix` 绿，收口 commit message 注明即可。
- **P2-9（开放）** `pi-taskboard/README.md:120` 仍只写 `PI_HUB_URL` 优先，未补「无 `--port` 覆盖时不再经 URL 重写、保留去尾斜杠原串」的已知边界（REPORT 已记，可接受）。
- **P2-a（新增，报告用）** `pi-taskboard/src/boot.mjs:737/744` 的 `hubRequest` 在 `endpoint` 为 `undefined` 时：`endpoint.url` 会抛 TypeError（744 的 catch 里再抛一次，丢失原 `hub unreachable at ...` 文案），但所有调用点（`:942`、`:960`、`:972`、`:1007`、`:1060` 内 executeBoot）都在 try/catch 内，且 `:960` 先置 `skipAllReason="hub_unreachable"` ⇒ 行为安全（上表 P1-2 实测佐证）。若后续收口顺手，可把 `boot.mjs:725-750` 的 `endpoint?.url ?? "<unresolved>"` 一并守上，避免诊断文案被 TypeError 覆盖。
- **P2-b（新增，报告用）** `npm ls pi-plugin-kit --all` 的 `ELSPROBLEMS invalid` 来自 `pi-file-write-guard`/`pi-mailbox`/`pi-session-integrity` 仍 pin 0.6.1（BASE 已有，与本次 diff 无关；写面外）+ `web-search` 真装 0.6.1（lock 中本就有 nested 条目）。不属本轮回归，记录备查。

### 修订 verdict

**PASS-WITH-NOTES**：P0=0（上轮 2 项全闭环：kit pin/lock 0.6.3、registry wechat 94）；P1=0（上轮 2 项全闭环：G2 readers 登记 `pi-source-gate` + `docs/ownership.md` 同步、`boot.mjs:949` undefined 守卫实测生效）；计划门 `gate.sh` pass=11 fail=0、G2/G4/G5 全绿、`release-face --tests` pass=20 fail=0、taskboard 103 全绿。P2=11（上轮 8 条：1 条部分修、7 条仍开放；本轮新增 2 条报告级 P2-a/P2-b）均不阻塞收口，可随收口 commit 或后续批次处理。

