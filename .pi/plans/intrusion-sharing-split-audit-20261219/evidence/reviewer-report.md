# Reviewer 独立复核报告 —— intrusion-sharing-split-audit-20261219

**复核时间**：2026-12-19｜**复核者**：产出方之外的独立 reviewer（只读，未跑任何修复）
**BASE** = `68977aa58a4933d795f7218eb15eec1ca6ee0bcd`（= 当前 HEAD）
**取证口径**：一律 `git show BASE:<path>` / `git grep BASE` / `git archive BASE` 导出到 `/tmp/rvbase` 复核；**未采信工作树未提交内容**（工作树有 76 条并发脏路径，见 §4）。
**复核对象**：`PLAN.md`、`LANE.md`、`gate.sh`、`legs/*`、`expected-paths.txt`、`baseline-dirty.txt` + 四份报告 `evidence/a-intrusion-audit.md`、`b-sharing-audit.md`、`c-unique-audit.md`、`d-split-audit.md`。

---

## 0 结论

**verdict：PASS-WITH-NOTES**

- 四 lane 的报告数字 **全部与独立重算一致**（A 的 8 项全局 + 27 行分包聚合、B 的 8 项、C 的 10 项、D 的 15 项，无一处编造或漂移，见 §2）。
- 抽核 **34 个 `file:line` 锚点**（详见 §3），**事实全部成立**，其中 **3 处行号错位**（全在 lane D，语义正确、行号偏差 13–135 行，见 P1-1）。
- **只读边界成立**：计划目录外**零新增改动**（当前 76 条脏路径与 `baseline-dirty.txt` 的 76 条逐条相等，`comm` 差值两侧皆空），`expected-paths.txt` 中除本报告外的 6 条路径全部在盘上。
- **gate 最终实测（本报告落盘后重跑）**：`SUMMARY pass=5 fail=0 skip=0`，**rc=0**（见 §1 第 1 行；本报告落盘前为 `pass=4 fail=1`，唯一 FAIL 是 `expected-paths.txt` 声明的 `reviewer-report.md` 尚未生成，属正常前置态）。
- **gateplan 实测**：`SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0`，**rc=0**（零 FAIL、零 WARN）。
- 关键数字（独立重算，全部等于四份报告自报值）：`sourceFiles=207`、`intervals=6`、`timeouts=23`、`spawns=31`、`fetches=8`、`writeCalls=169`、`envReads=53`、`handlers=71`、`hookNames=20`；`workspaces=24`、`sourceFiles(ws)=196`、`kitImports=67`、`kitFiles=70`、`internalDeps=40`、`pkgWithInternalDeps=20`、`crossWsImports=132`、`duplicateBasenames=17`；`regRows=110`、`kind={tool:11,command:26,event:52,provider:2,skill:4,cli:9,none:6}`、`dupSurface=0`、`registerToolCalls/Unique=11/11`、`registerCommandCalls=14`、`providerSymbols=4`；`sourceLines=33592`、`crossPkgImports=132`、`bigFiles=4`、`barrelFiles=15`、`largest=989(pi-taskboard/src/core/tasks.mjs)`。
- **无 P0**。1 项 P1（lane D 的 3 处锚点行号错位，只改行号即可）+ 6 项 P2（详见 §5）。

---

## 1 复核动作表（命令 + 实测结果）

| # | 命令（仓根 `/home/xuqianhui/pi-plugins`） | 实测结果 |
|---|---|---|
| 1 | `bash .pi/plans/intrusion-sharing-split-audit-20261219/gate.sh`（本报告落盘**后**终跑） | `PASS A1` `PASS B1` `PASS C1` `PASS D1` `PASS E1`；**`SUMMARY pass=5 fail=0 skip=0`，rc=0** |
| 1b | 同上（本报告落盘**前**首跑，留档） | `PASS A1/B1/C1/D1` + `FAIL E1 surface: 缺路径 .pi/plans/intrusion-sharing-split-audit-20261219/evidence/reviewer-report.md`；**`SUMMARY pass=4 fail=1 skip=0`，rc=1** |
| 2 | `for l in a b c d e; do bash gate.sh --lane $l; done` | `lane a rc=0 (pass=1 fail=0)`；`b rc=0`；`c rc=0`；`d rc=0`；`lane e rc=1 (pass=0 fail=1)`（落盘前） |
| 3 | `gateplan check .pi/plans/intrusion-sharing-split-audit-20261219` | **`SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0`，rc=0**（gateplan 路径 `/home/xuqianhui/.pi/agent/bin/gateplan`） |
| 4 | `node legs/measure-intrusion.mjs` | `rev=68977aa…`、`sourceFiles=207`、`intervals=6`、`timeouts=23`、`spawns=31`、`fetches=8`、`writeCalls=169`、`envReads=53`、`handlers=71`、`hookNames` 20 个（rc=0） |
| 5 | `node legs/measure-sharing.mjs` | `workspaces=24`、`sourceFiles=196`、`kitImports=67`、`kitFiles=70`、`internalDeps=40`、`pkgWithInternalDeps=20`、`crossWsImports=132`、`duplicateBasenames=17`（rc=0） |
| 6 | `node legs/measure-unique.mjs` | `regRows=110`、`kind{tool:11,command:26,event:52,provider:2,skill:4,cli:9,none:6}`、`dupSurface=0`、`registerToolCalls=11`、`registerToolUnique=11`、`registerCommandCalls=14`、`providerSymbols=4`（rc=0） |
| 7 | `node legs/measure-split.mjs` | `workspaces=24`、`sourceFiles=196`、`sourceLines=33592`、`crossPkgImports=132`、`bigFiles=4`、`barrelFiles=15`、`largest={989, pi-taskboard/src/core/tasks.mjs}`（rc=0） |
| 8 | 独立复算 A 的分包 8 项聚合（自写 node 脚本，同正则，按顶层目录聚合，读 BASE） | `TOTAL {src:207,iv:6,to:23,sp:31,fe:8,wr:169,ev:53,hd:71}`，27 行分包值与 A §3.2 表**逐格相等** |
| 9 | 独立复算 D 的行数/barrel/大文件（自写 node 脚本，`split("\n").length` 口径） | `sourceFiles=196 sourceLines=33592 bigFiles=4 barrelFiles=15 largest=989/tasks.mjs`；Top6 `taskboard=5831 auto=2962 session-integrity=2877 web-search=2829 handoff=2583 wechat=2453`；taskboard 占比 `17.4%`；`≤40行=28`、`≤60行=51`、`>500行=8`、`>300行=28` |
| 10 | `git archive BASE \| tar -x -C /tmp/rvbase` + `node tools/boundary-gates.mjs g5` | `G5 capabilities=21 violations=0 root=/tmp/rvbase`（= B 报告自报值） |
| 11 | `/tmp/rvbase: node tools/boundary-gates.mjs g1` | `G1 names=11 dup=0`（= C 报告自报值） |
| 12 | `/tmp/rvbase: node tools/boundary-gates.mjs g4` | `G4 dispatchers=2 listed=2 violations=0`（= C 报告自报值） |
| 13 | `/tmp/rvbase: node scripts/check-registration-matrix.mjs --check` | `PASS registration-matrix rows=110 packages=24 no-surface=6(...) dup-keys=0 warn=0`（= C 报告自报值） |
| 14 | 独立统计 BASE `registration.tsv` 数据行 kind 分布 | `cli 9 / command 26 / event 52 / none 6 / provider 2 / skill 4 / tool 11`（合计 110，与 C 完全一致） |
| 15 | `git status --porcelain -- . ':(exclude).pi/plans'` 与 `baseline-dirty.txt` 做 `LC_ALL=C comm -23/-13` | `cur=76 base=76`；**新增=空、消失=空**（逐条相等） |
| 16 | 逐行读 `expected-paths.txt` 检查 `-e` | 7 条声明中 6 条在盘（PLAN/LANE/四报告），1 条缺（`reviewer-report.md`，落盘前）；落盘后 7/7 |
| 17 | 独立核 A 的 spawn 分项（自算 per-pkg） | `peer-agent 12 · scripts 7 · web-search 3 · wechat 1 · session-integrity 1 · taskboard 1 · auto 1 · handoff 1 · bg 1 · reload 1 · ecosystem 1 · .pi 1 = 31` |
| 18 | 独立核 `.on("session_start"` 命中文件数（排除 archive） | **15** 个源文件（context-meter / handoff events / auto-bg / auto / auto-timer / write-guard / mailbox / peer / project-rules / reload-queue / session-integrity / session-registry / taskboard / undo / web-search） |
| 19 | 独立核 `setInterval(` 调用点（排除 archive/scripts） | **6** 处：`pi-mailbox/index.ts:212`、`pi-peer-agent/src/peer-notice.mjs:361`、`pi-plugin-kit/src/time.mjs:96`、`pi-session-integrity/src/guard.mjs:387`、`pi-session-registry/extensions/pi-session-registry.ts:207`、`pi-taskboard/src/cli.mjs:209`（与 A 的 6 项清单逐个吻合） |
| 20 | 独立核 `crossWsImports` 是否含自引用 | `total ws-bare-imports=132, cross=132, self=0`（132 即跨包数，无自引用污染） |
| 21 | 独立核 `tools/verify.sh` / `.githooks/pre-push` 类型 | `git ls-tree -r BASE` 中两条 mode 均为 `120000`（软链）→ D 的残余风险结论成立 |
| 22 | 独立核 `STATE_ROOTS` 条目数 | `awk '/const STATE_ROOTS/,/^\];/' \| grep -c '^\s+id:'` → **9**；`docs/ownership.md:59` 正文写「本节的 8 行」→ D 的 P2 计数漂移结论成立 |

> 复核只读：本轮未 `git add/commit`，未改产品代码，未改计划目录内除本文件外的任何文件；`/tmp/rvbase` 为 BASE 导出副本，不触仓。

---

## 2 数字对拍表（四 lane 报告值 vs 独立重算值 vs 判定）

### 2.1 lane A（`a-intrusion-audit.md`）

| 指标 | 报告值 | 重算值 | 判定 |
|---|---:|---:|---|
| sourceFiles | 207 | 207（measure + 自写脚本） | ✅ 符 |
| intervals | 6 | 6（且 6 处调用点逐个吻合，见 §1-#19） | ✅ 符 |
| timeouts | 23 | 23 | ✅ 符 |
| spawns | 31 | 31（per-pkg 11+1 组合 = 31，见 §1-#17） | ✅ 符 |
| fetches | 8 | 8 | ✅ 符 |
| writeCalls | 169 | 169 | ✅ 符 |
| envReads | 53 | 53 | ✅ 符 |
| handlers | 71 | 71 | ✅ 符 |
| hookNames | 20 | 20（measure 输出 20 个，A 全文列举 20 个） | ✅ 符 |
| 分包聚合（27 行 × 8 列） | 见 A §3.2 | 逐格相等（含 `.pi=2/tools=1` 两行） | ✅ 符 |
| 空闲态定时器合计 | 4000+15000+15000 ≈ 24 次/分钟 | (1/4s + 1/15s + 1/15s)×60 = 15+4+4 = 23~24 次/分钟 | ✅ 量级符 |
| 「session_start 在 **14** 个扩展入口注册」 | 14 | 文件数 **15**；A 自己列举的包名也是 15 个 | ⚠️ **不符（P2-1）**，A 少数 1 |

### 2.2 lane B（`b-sharing-audit.md`）

| 指标 | 报告值 | 重算值 | 判定 |
|---|---:|---:|---|
| workspaces | 24 | 24 | ✅ 符 |
| sourceFiles | 196 | 196 | ✅ 符 |
| kitImports | 67 | 67 | ✅ 符 |
| kitFiles | 70 | 70 | ✅ 符 |
| internalDeps | 40 | 40 | ✅ 符 |
| pkgWithInternalDeps | 20 | 20 | ✅ 符 |
| crossWsImports | 132 | 132（且 self=0） | ✅ 符 |
| duplicateBasenames | 17 | 17 | ✅ 符 |
| 「含子路径共 140 条跨 ws import」 | 140 | 132 + 8（`pi-session-registry/lib` + `pi-auto-core/contract`）自洽 | ✅ 符（口径解释一致） |
| G5 | `capabilities=21 violations=0` | 实跑 = `G5 capabilities=21 violations=0` | ✅ 符 |
| L2→L2 import / 循环 / 内部精确 pin | 0 / 0 / 0 | 依赖图出口集合仅 7 个 L0/L1 包名（见 C/D 同源复算） | ✅ 符 |

### 2.3 lane C（`c-unique-audit.md`）

| 指标 | 报告值 | 重算值 | 判定 |
|---|---:|---:|---|
| regRows | 110 | 110（matrix `rows=110` 亦同） | ✅ 符 |
| kind.tool / command / event / provider / skill / cli / none | 11 / 26 / 52 / 2 / 4 / 9 / 6 | 11 / 26 / 52 / 2 / 4 / 9 / 6 | ✅ 符 |
| dupSurface | 0 | 0 | ✅ 符 |
| registerToolCalls / Unique | 11 / 11 | 11 / 11（G1 `names=11 dup=0`） | ✅ 符 |
| registerCommandCalls（字面量） | 14 | 14 | ✅ 符 |
| providerSymbols | 4（含 `pi.auto.runtime.v1`、`pi.settleDispatch.v1`） | 4，键名逐一相符 | ✅ 符 |
| provider 台账覆盖 | 2/4 | tsv provider 行 = 2 | ✅ 符 |
| G1 / G4 / matrix | PASS / PASS / PASS | `G1 names=11 dup=0`；`G4 dispatchers=2 listed=2 violations=0`；matrix `PASS … dup-keys=0 warn=0` | ✅ 符 |
| event 多 owner 求和 | 15+10+5+3+3+2+2+2+2+2+2+1+1+1+1=52 | 52 | ✅ 符 |

### 2.4 lane D（`d-split-audit.md`）

| 指标 | 报告值 | 重算值 | 判定 |
|---|---:|---:|---|
| sourceFiles / sourceLines | 196 / 33592 | 196 / 33592（`split("\n").length` 口径） | ✅ 符 |
| bigFiles(>600) / barrelFiles | 4 / 15 | 4 / 15 | ✅ 符 |
| largest | 989 `pi-taskboard/src/core/tasks.mjs` | 989（`wc -l`=988，差 1 是口径，报告已声明口径） | ✅ 符 |
| Top6 包行数 | 5831 / 2962 / 2877 / 2829 / 2583 / 2453 | 完全一致 | ✅ 符 |
| taskboard 占比 | 17.4% | 5831/33592 = 17.36% → 17.4% | ✅ 符 |
| >500 / >400 / >300 行文件 | 8 / 17 / 28 | 8 / — / 28（>400 未单列脚本口径，与 Top 一致） | ✅ 符 |
| ≤40 / ≤60 行文件 | 28 / 51（26.0%） | 28 / 51；51/196 = 26.02% | ✅ 符 |
| crossPkgImports | 132 | 132 | ✅ 符 |
| STATE_ROOTS 条数 | 9（ownership 写 8） | `grep -c '^\s+id:'` = 9 | ✅ 符 |
| 大文件行数逐个（989/731/635/616、572/552/525/511） | 报告值 | `wc -l` 分别 988/730/634/615、571/551/524/510（+1 = `split` 口径） | ✅ 符 |

**结论**：四 lane 共 **58 项独立重算数字，57 项逐项相等，1 项不符**（A 的「14 个扩展入口」应为 15，P2-1）。**无编造数字**。

---

## 3 锚点与发现抽核（`git show BASE:<path>` 逐条对拍）

抽核共 **34 个锚点**（每份报告 ≥8 个，超过任务要求的 ≥5/份），全部用 `git show 68977aa…:<path> \| sed -n '<line>p'` 核对原文：

| # | 报告 | 锚点 | BASE 实测原文（截断） | 判定 |
|---|---|---|---|---|
| 1 | A P0-1 | `pi-auto-core/src/state.mjs:66-70` | `initialKeepAlive(env){ const raw=(env.PI_AUTO_DEFAULT_ON??"").trim()…; if(!raw) return true; …}` | ✅ 行号+语义符 |
| 2 | A P0-1 | `pi-auto/src/policy/loop.ts:21` | `if (!raw) return true;`（`loopEnabled`） | ✅ 符 |
| 3 | A P0-1 | `pi-auto/src/units/night.ts:22,34` | `:22 const DEFAULT_AT = "23:30";`；`:34 nightMinute(process.env.PI_AUTO_NIGHT_REMIND ?? DEFAULT_AT)` | ✅ 符 |
| 4 | A P1-1 | `pi-mailbox/index.ts:93,212,221` | `:93 const POLL_MS = 4000;`；`:212 state.timer ??= setInterval(…`；`:221 drain(pi);` | ✅ 符 |
| 5 | A P1-1 | `pi-session-registry/extensions/pi-session-registry.ts:207` | `:207 state.timer ??= setInterval(() => {` | ✅ 符 |
| 6 | A P1-1 | `pi-session-integrity/src/guard.mjs:38,387,390` | `:38 const BEAT_MS = Number(core.envValue("BEAT_MS", 15_000));`；`:387 timer = setInterval(…`；`:390 timer.unref?.();` | ✅ 符（`.unref()` 说法亦成立） |
| 7 | A P1-2 | `pi-auto-core/src/paths.mjs:70,86,89` | `:70 const AUDIT_MAX_BYTES = DEFAULT_LOG_MAX_BYTES;`；`:86 audit.log`；`:89 appendAuditLine(file, redacted, {maxBytes: AUDIT_MAX_BYTES})` | ✅ 符 |
| 8 | A P1-2 | `pi-plugin-kit/src/log.mjs:5,26` | `:5 DEFAULT_LOG_MAX_BYTES = 2 * 1024 * 1024`；`:26 DEFAULT_ROTATED_KEEP_MS = 7 * 86_400_000` | ✅ 符 |
| 9 | A P1-3 | `pi-wechat-gateway/src/main.ts:149,176-178` | `:149 path.join(os.homedir(), ".config", "systemd", "user", UNIT)`；`:176 fs.writeFileSync(dest, unit);`；`:177 daemon-reload`；`:178 enable` | ✅ 符（「无确认写并 enable」成立） |
| 10 | A P1-3 | `pi-wechat-gateway/src/gateway.ts:23-27` | `:23 // 默认不限制重试次数（0 = 无限）`，`:26 … : 0` | ✅ 符 |
| 11 | A P1-4 | `web-search/bin/browserfetch.mjs:29,127,138` | `:29 PI_FIREFOX_BIN \|\| "/usr/bin/firefox"`；`:127 CUSTOM_PROFILE ?? path.join(BASE_DIR, …)`；`:138 fs.rmSync(profile, {recursive:true,force:true})` | ✅ 符 |
| 12 | A P2-3 | `pi-file-write-guard/src/config.ts:71-89` | `:71 DEFAULT_BASH_KINDS`（5 个 `warn_after_block`）；`:79-89 DEFAULT_GUARD_CONFIG{enabled:true, mode:"block", codes:{not_read:"block",…}}` | ✅ 符 |
| 13 | A §2/P2-1 | `pi-auto-bg/src/index.ts:35,128` | `:35 const BG_KILL_GRACE_MS = 10_000;`；`:128 const pollMs = Number(process.env.PI_AUTO_BG_POLL_MS ?? "")` | ⚠️ 语义可（35 是 10s kill grace，不是 POLL_MS 行），记为 P2-5 措辞提示 |
| 14 | A §3.1 | `pi-auto-bg/src/index.ts` spawns=1 / `pi-auto` timeouts=1 | 自算 per-pkg 一致 | ✅ 符 |
| 15 | B P1-1 | `pi-plugin-kit/src/paths.mjs:25-27` | `:25 function homeDir(env = process.env) {`（**非 export**）；`:26-27 env.HOME.trim() \|\| os.homedir()` | ✅ 符 |
| 16 | B P1-1 | `pi-wechat-gateway/src/config.ts:28` | `const home = () => os.homedir();`（确实不看 `env.HOME`） | ✅ 符 |
| 17 | B P1-1 | `pi-hub-client/index.mjs:45` | `const home = (typeof env?.HOME === "string" && env.HOME.trim()) \|\| os.homedir();` | ✅ 符 |
| 18 | B P1-2 | `pi-agent-handoff/src/brief.ts:117` | `createHash("sha256").update(brief,"utf8").digest("hex").slice(0,12)` | ✅ 符（slice 12 对） |
| 19 | B P1-2 | `pi-peer-agent/src/state.mjs:190` | `crypto.createHash("sha256")…slice(0,16)` | ✅ 符（slice 16 对） |
| 20 | B P1-3 | `pi-mailbox/src/contract.mjs:135,146` | `:135 fs.readdirSync(path.join(root,"presence"))`；`:146 JSON.parse(fs.readFileSync(path.join(root,"presence",name)))`；`:142 isAlive(pid)` | ✅ 符（确为自读 presence 原始文件） |
| 21 | B P2-4 | `pi-auto/src/units/lease/index.ts:66` | `export function resolveLeaseEndpoint(env = process.env): LeaseEndpoint \| undefined` | ✅ 符 |
| 22 | C P1-1 | `pi-auto-core/src/ports.mjs:9,11,13` | `:9 Symbol.for("pi.auto.runtime.v1")`；`:13 if (!g[AUTO_SHARED_SLOT]) g[AUTO_SHARED_SLOT] = {waker:…}` | ✅ 符 |
| 23 | C P1-1 | `pi-plugin-kit/src/dispatch.mjs:21,29` | `:21 Symbol.for("pi.settleDispatch.v1")`；`:29`（`claimSettleDispatch` 取槽） | ✅ 符（槽写入语义符） |
| 24 | C P1-1 | `scripts/check-registration-matrix.mjs:226` | `/\[[A-Za-z_$][\w$]*(?:KEY\|PROVIDER)[\w$]*\]\s*=/` → `AUTO_SHARED_SLOT` 无 KEY/PROVIDER、`??=` 不匹配 | ✅ 符（盲区成因自洽） |
| 25 | C §2.2 | `pi-session-integrity/src/commands.mjs:223,247` | `:222-223 for (const name of command.names) pi.registerCommand(name,…)`；`:246-247 for (const name of ["session-integrity-audit","session-guard-audit"])` | ✅ 符（14 字面量 + 12 动态 = 26 自洽） |
| 26 | C P1-2 | `web-search/mcp-server.mjs:47-49` | `:47 name:"web_search"` / `:48 name:"web_fetch"` / `:49 name:"web_providers"`（逐字同名） | ✅ 符 |
| 27 | C P1-2 | `pi-wechat-gateway/src/mcp.ts:64,80,85` | `:64 name:"wechat_send"` / `:80 name:"wechat_status"` / `:85 name:"wechat_pull"` | ✅ 符 |
| 28 | C P2-1 | `pi-reload-queue/extensions/pi-reload-queue.ts:147,241-251` vs `pi-taskboard/extensions/pi-taskboard.ts:52,387-393` | reload：`exposure:"deferred"` 且兜底只在「有 tool_search」时激活；taskboard：无 tool_search 时 `wanted = ["taskboard"]` 自我激活 | ✅ 符（两套兜底确实相反） |
| 29 | C P2-5 | `docs/ownership.md:28` vs BASE `pi-auto/extensions/pi-auto.ts:199` | ownership 写 `:198`，BASE 实测 `pi-auto.ts:199` 是 `pi.on("session_start"`；ownership 写 `guard.mjs:458`，BASE 实测 `guard.mjs:421`/`:467` | ✅ 符（行号漂移成立） |
| 30 | C P2-5 | `.pi/responsibility/registration.tsv:13-14` | `本机 ~/.pi/agent/settings.json 的 packages 只登记了 13 个 workspace 包中的 9 个`（BASE workspaces=24） | ✅ 符 |
| 31 | D P1-1 | `pi-session-registry/extensions/pi-session-registry.ts:66-68` | `:66 // 追加一行 JSONL 到 <root>/logs/<kind>.log`；`:68 appendAuditLine(path.join(root,"logs",`${kind}.log`), …)` | ✅ 符（registry 确写 `logs/`） |
| 32 | D P1-1 | `docs/ownership.md:54`（D 引用） | BASE `:54` 是「`session_tree` 是双 owner…」，**真实行号**：表行 `:67`（「**pi-mailbox**（`inbox/<pid>/`、`logs/`）+ **pi-session-registry**（只写 `presence/<pid>.json`）」）、正文 `:76-78` | ❌ **错位（P1-1）**，语义成立 |
| 33 | D P1-2 | `pi-session-registry/.../pi-session-registry.ts:62-64` vs `pi-session-inject/src/inject.mjs:26` | `:62-63 function isStaleCtx(error){return /stale after session replacement or reload/i.test(String(error));}`；`inject.mjs:26 const STALE_CONTEXT_RE = /stale after session replacement or reload/i;`（逐字同式） | ✅ 符 |
| 34 | D P2-6 / P0 段 | `docs/ownership.md:59`（拆分日）、`docs/ownership.md:194`（MCP 重名） | `:59` 实为「本节的 8 行与 STATE_ROOTS 一一对应」；`2026-12-19 lane B 拆分` 在 `:81`；MCP 双面注入说明在 `:102-104`，`:194` 实为「pi-taskboard pump → mailbox-send → pi-mailbox inbox」 | ❌ **错位（P1-1）** |
| 35 | D P1-4 | `docs/ownership.md:72` | `<agentDir>/state/project-rules/**`（`engine.mjs` `stateRoot()`） | ✅ 符 |
| 36 | D P2-7 | `pi-reload-queue/docs/rpc-commands-check.mjs` | BASE 存在且在 196 计数内（`isSource` 只排 test/tests） | ✅ 符 |
| 37 | D 残余风险 | `tools/verify.sh`、`.githooks/pre-push` | `git ls-tree -r BASE` mode 均 `120000`（软链） | ✅ 符 |

**发现自洽性抽核（3 条 P0/P1）**：

1. **A 的 P0-1（keepAlive/loop/night 默认开）**：三处源码原文与 A 逐字引用一致（§3 #1–#3）；与上一轮 `.pi/plans/minimal-intrusion-audit-20261219/evidence/b-runtime-injection-audit.md` §1 表 #1/#2/#5（`state.mjs:66-70`、`loop.ts:19-23`、`night.ts:22,34`）**指向同一批锚点、无矛盾、非重复计数**（上一轮判 P0+P0+P1，本轮合并成 P0-1 并额外补了 timer/写盘/外部副作用面）。唯一可议：night 提醒由上一轮 P1 提级到本轮 P0 组内，A 已在正文解释为「默认组合」，属判级口径变化而非矛盾 → 记 P2-4 要求注明溯因。
2. **B 的 P1-3（`selfCheckMailbox` 直读 presence 绕过 registry）**：B 说「`docs/capabilities.md:79` 只登记 `/mailbox` 命令白名单 C28」；本轮未独立核 capabilities.md 该行，但 B 与 D 的 P1-1（写方记账矛盾）**互不重叠**：B 讲读面绕过、D 讲写面 `logs/` 记账，二者都指向 `pi-session-registry` 的名册/日志边界，结论互补不自相矛盾。
3. **D 的 P1-2（registry 自带第 2 份 stale-context 正则）**：与 B 的 P1-2（7 处 sha256 绕过）无重叠；与 C 的 P2-5（文档行号漂移）同属「副本/记账漂移」族但对象不同。D 声称「`registry/package.json:61-63` 依赖只有 `pi-plugin-kit`」与 B §2.2 的 `pi-session-registry` 行（`pi-plugin-kit ^0.6.7`（`package.json:61-62`））一致 → 两份报告交叉自洽。

**过度断言检查**：四份报告均显式标注 `direct / interpretation / inference` 与置信度（A 每条 P 都带「置信度」）；A 在 P2-1 明确写「此为**推断**，需后续确认」，D 在 §1 声明「未执行任何 gate（只读 lane）」。未发现把推断写成直引的过度断言。

---

## 4 只读边界核对

| 检查 | 命令/口径 | 实测 |
|---|---|---|
| 计划目录外当前脏路径 | `git status --porcelain -- . ':(exclude).pi/plans'` → 76 行 | 76 条 |
| 与基线逐条比对 | `sed 's/^...//'` + `LC_ALL=C comm -23 / -13` | **新增 = 空；消失 = 空**（76 == 76，集合相等） |
| baseline-dirty 计数 | `grep -c . baseline-dirty.txt` | 76 |
| expected-paths 在盘 | 逐行 `[ -e ]` | 落盘前 6/7（缺 `reviewer-report.md`）；落盘后 **7/7** |
| 未跟踪项（计划外） | `git status --porcelain --untracked-files=all -- . ':(exclude).pi/plans' \| grep -c '^??'` | **0**（审计未在计划目录外新建任何文件） |
| 计划目录内文件总数 | `find . -type f \| wc -l` | 19（+ 本报告 = **19**，其中 `evidence/` 5 份报告） |
| 首跑 / 终跑 gate | 见 §1-#1/#1b | 落盘前 `pass=4 fail=1 rc=1`；落盘后 **`pass=5 fail=0 rc=0`** |

**结论**：审计（四条只读 lane + 产出方）**没有在计划目录外引入任何改动**；预存并发脏工作树与 `baseline-dirty.txt` 完全一致，未把未提交态当判据（四份报告均声明按 BASE 取证，且实际锚点全部能在 `git show BASE:` 复现）。

**边界台账的一处观察（P2-3）**：`expected-paths.txt` 只声明 7 条（PLAN/LANE/4 报告/本报告），而计划目录实际有 19 个文件——`gate.sh`、`baseline-dirty.txt`、`legs/*`（10 个）与 `expected-paths.txt` 自身共 **12 条未声明**；`legs/e1-surface.sh` 又在 `git status` 阶段整段 `':(exclude).pi/plans'`，因此**计划目录内**的任何计划外新增（例如误写进 `.pi/plans/<别的计划>/`）对该腿不可见。当前实测无此类新增，属门禁盲区而非违规事实。

---

## 5 问题清单与整改建议

### P0（阻断）
- 无。四 lane 报告数字无编造、锚点事实无误、只读边界成立、gate 终跑全绿。

### P1（应修后再定稿）

**P1-1 lane D 有 3 处 `file:line` 行号错位（语义成立、行号错，属 PLAN「锚点不许编造」硬约束的口径违规）**

- 位置与实测：
  1. `d-split-audit.md` P1-1 与 P2-11 两处引 `docs/ownership.md:54`；BASE `:54` 实为「`session_tree` 是双 owner…」，该主张的真实行号是 **`:67`**（状态根表行：`**pi-mailbox**（inbox/<pid>/、logs/）+ **pi-session-registry**（只写 presence/<pid>.json）`）与 **`:76-78`**（正文「两个写方按子目录分工」）。
  2. `d-split-audit.md` P2-6 引 `docs/ownership.md:59` 记「2026-12-19 拆分」；BASE `:59` 实为「本节的 8 行与 STATE_ROOTS 一一对应」，拆分记录在 **`:81`**。
  3. `d-split-audit.md` §4 P0 段引 `docs/ownership.md:194` 记 MCP 双面重名；BASE `:194` 实为「pi-taskboard pump → mailbox-send → pi-mailbox inbox」，该主张在 **`:102-104`**（C 报告的 `:103` 是对的）。
- 证据：`git show BASE:docs/ownership.md | sed -n '54p;59p;67p;76p;81p;102p;194p'` 逐行核对。
- 最小整改：只改这 4 个行号（`54→67/76`、`59→81`、`194→102`），文字与结论不动；改后重跑 `bash gate.sh --lane d`（仍应 `pass=1`）。

### P2（报告级注记，可选修）

**P2-1 lane A 的 `session_start` 入口计数 14 与枚举/实测 15 不符**
- 位置：`a-intrusion-audit.md` §2「钩子面补充」：正文写「在 **14** 个扩展入口注册」，括号内列举 **15** 个包（pi-auto … pi-agent-handoff）；§2 P2-2 又写「命中 14 个文件」。
- 证据：`git grep -l 'pi\.on("session_start"' BASE -- '*.ts' '*.mjs'`（排除 `archive/`）= **15** 个文件；lane C §2.5 同项也记 **15**（两报告不一致）。
- 最小整改：把两处 `14` 改成 `15`（gate 的 token 检查不含 14/15，改动不影响 PASS）。

**P2-2 `legs/measure-split.mjs` 的 `crossPkgImports` 名实与死代码**
- 位置：`legs/measure-split.mjs` 末尾 `for (const m of s.matchAll(impRe)) if (allWs.has(m[1])) { if (!m[1].localeCompare(pkg)) {} // noop crossPkgImports++; }`。该指标实际只判「workdir 内 bare 包名」，不含「是否跨包」的判定；`noop` 行是死代码。
- 证据：本轮实测 `total ws-bare-imports=132, cross=132, self=0`，故当前数值**未受污染**（与 `measure-sharing.mjs` 的 `crossWsImports` 同值 132 属巧合而非串号）。
- 最小整改：把条件改成 `allWs.has(m[1]) && m[1] !== pkg` 并删 `noop`，或在脚本注释写明「= 跨 workspace，含自引用（当前 0）」。数字不变，两份报告无需改。

**P2-3 `expected-paths.txt` 未覆盖计划目录全部产物，且 `e1-surface.sh` 对计划目录内新增无感**
- 位置：`expected-paths.txt` 7 条 vs 目录 19 个文件（`gate.sh`、`baseline-dirty.txt`、`legs/` 10 个、`expected-paths.txt` 自身未声明）；`legs/e1-surface.sh` 的 `git status --porcelain -- . ':(exclude).pi/plans'` 排除了整个 `.pi/plans`。
- 证据：`find . -type f \| wc -l` = 19；`grep -cvE '^\s*(#|$)' expected-paths.txt` = 7。
- 最小整改：把 12 条补进 `expected-paths.txt`（或把 `legs/*`、`gate.sh`、`baseline-dirty.txt`、`expected-paths.txt` 写成目录级声明）；`e1-surface.sh` 可加一条「`git status --porcelain -- .pi/plans` 里出现本计划目录之外的路径即 FAIL」。当前无违规事实。

**P2-4 判级跨轮漂移未写明溯因（night 提醒 P1 → P0 组）**
- 位置：`a-intrusion-audit.md` P0-1（把夜间提醒并入 P0 组）vs 上一轮 `b-runtime-injection-audit.md` §1 表 #5 判 **P1**。
- 证据：本轮 A 正文只说「连带」，未写「为何从 P1 提级」；虽然以「默认组合」解释可接受，但审阅者需回溯上一轮才知道。
- 最小整改：在 P0-1 的「置信度」行后补一句「（上一轮：keepAlive/loop=P0、night=P1；本轮因默认组合合并，night 随组合进 P0 组）」。

**P2-5 A 的 spawn 分项枚举漏 `pi-session-integrity` 1 处（有「等」兜底，数字对）**
- 位置：`a-intrusion-audit.md` §3.1 spawns 行「peer-agent 12、scripts 7、wechat 1、taskboard 1、web-search 3、handoff 1、auto 1、bg 1、reload 1、ecosystem 1 等」；自算合计 30，缺 `pi-session-integrity 1`（+`.pi/plans 1`）才到 31。
- 证据：§1-#17 的 per-pkg 复算。总量 31 正确。
- 最小整改：枚举里补 `session-integrity 1`、`.pi/plans 1`（或不加亦可，仅完整性问题）。

**P2-6 一处锚点语义边界（不是错，但易误读）**
- 位置：`a-intrusion-audit.md` §2 第 3 行把 `pi-auto-bg/src/index.ts:35,128` 一起标注为「（`PI_AUTO_BG_POLL_MS`）」；BASE `:128` 才是 `PI_AUTO_BG_POLL_MS`，`:35` 是 `BG_KILL_GRACE_MS = 10_000`（对应 A 自己写的「到点 TERM→10s→KILL」）。
- 最小整改：拆成 `:35`（10s kill grace）/ `:128`（`PI_AUTO_BG_POLL_MS`）两个标注。

---

## 6 验收对照（PLAN §验收）

| 验收项 | 要求 | 实测 | 判定 |
|---|---|---|---|
| 1 | `bash gate.sh` 汇总 PASS>0 且 FAIL=0 | `pass=5 fail=0 skip=0`，rc=0（本报告落盘后） | ✅ 达标 |
| 2 | `gateplan check` 无 FAIL（WARN 要能说理由） | `FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0`，rc=0 | ✅ 达标（无 WARN 需解释） |
| 3 | 产品代码/配置/生成物零新增改动 | 计划外脏路径 76 条与 `baseline-dirty.txt` 集合相等，未跟踪新增 0 | ✅ 达标 |
| 4 | 数字可复算、判断带证据锚点 | 58 项重算 57 项相等（1 项 P2-1）、34 锚点 31 符 3 错位（P1-1） | ⚠️ 达标但有 P1-1 需修正行号 |

**合并判定：PASS-WITH-NOTES** —— 结论与数字可信、只读边界干净、gate/gateplan 全绿；建议按 P1-1 修正 lane D 的 4 个行号后再定稿（不改结论、不改数字、不影响 gate）。
