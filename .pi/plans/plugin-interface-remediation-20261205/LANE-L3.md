# LANE L3：loud-failure（4 处「静默退化」→「响亮失败」）

- lane lead：worker（独立 session）
- 文件边界：`pi-agent-handoff/**`；`pi-wechat-gateway/{package.json,package-lock.json,src/main.ts,src/gateway.ts,src/vendor-probe.ts,test/}`；`pi-file-write-guard/{extensions/write-guard.ts,src/,test/}`；`web-search/{config.ts,test/}`（**未碰** `pi-wechat-gateway/src/config.ts`、未碰任何 README、未升版本、未 publish、未 commit）
- 依据：`PLAN.md` D5 / D7 / D8 + `AUDIT §1.4 §1.5 §2.3 §2.6`；gate：`bash .pi/plans/plugin-interface-remediation-20261205/gate.sh --lane L3`
- 版本/发布：0.1.1 / 0.3.0 / 0.3.1 / 0.2.0 **均不动**；四仓 `CHANGELOG.md` 各记一段 `## Unreleased`（其余三仓由 L0 放开边界后补齐）。

## 结论

| 子件 | 交付 | 状态 |
|---|---|---|
| 1 pi-agent-handoff (D5) | `handoffAutoReadiness(patchState)` + auto 模式硬前置（tool/命令都退回 remind 并写明原因）+ `validate` 接 `--check`（rc=2 允许 / rc=1 必须挂）+ `--revert` 校验 bundle 文件集合 | **完成** |
| 2 pi-wechat-gateway (§1.5) | 依赖精确锁 `2.4.10`（package.json + lock）+ `src/vendor-probe.ts`（4 符号 typeof）+ `main.ts` 启动前置（缺即 exit 4）+ `validate` 加 import 冒烟 | **完成** |
| 3 pi-file-write-guard (§2.3 + D7) | 新增零依赖 `src/readkind.ts`（`readKindOf` + `truncationReported`）；`src/replay.ts` 与 `extensions/write-guard.ts` 去掉各自副本改为 import；vitest 用例覆盖「无 details ⇒ 按截断」 | **完成** |
| 4 web-search (§2.6) | `keyringCache` 只缓存命中值（负结果不写缓存）+ 注入式 `lookup` 单测 | **完成** |

四仓门禁全绿：

```
npm --prefix pi-agent-handoff run validate                                                 # rc=0（24/24，子代理态/干净态都绿）
npm --prefix pi-wechat-gateway run validate                                                 # rc=0（50/50 + import smoke）
npm --prefix pi-file-write-guard run check                                                 # rc=0（tsc + 55/55）
npm --prefix web-search test                                                               # rc=0（18/18）
```

`contract-check.mjs --lane L3`：**C9–C13 五条全 PASS**（基线 3 条 FAIL 已清零）。

lane gate（复核后重跑，S 段为双态判据）：

```
PASS bounds(L3) own=24 shared(其它 lane)=2 无主=0
PASS contract(L3) 5 条 · log=/tmp/gate-contract-L3.log
PASS tests(L3) 子代理态 + 干净态 双绿 · log=/tmp/gate-tests-L3.log
SUMMARY pass=3 fail=0 skip=0        # exit 0
```

> 复核 P1 修完前，`pi-agent-handoff` 的 24 条里有 13 条只在「干净态」绿：本 lane 是在 pi 子代理里跑的，
> 环境带 `PI_SUBAGENT_CHILD=1`，插件据此**故意不注册 tool/command**（产品语义正确），而测试没有隔离宿主 env
> ⇒ 同一条 gate 换宿主就改判定。现已在**测试侧**隔离（见下「复核后修复」），产品代码一行未动。

## 逐子件细节

### 1. pi-agent-handoff（D5「补丁不在位」是硬前置，不再只 warn 一次）

- `extensions/pi-agent-handoff.ts`
  - 新增导出纯函数 `handoffAutoReadiness(patchState)`（D8 签名）：`"patched" → {ok:true}`；
    `"unpatched" | "absent" → {ok:false, reason}`，reason 给的是**可操作事实**（未装 ⇒ 装什么；
    未打补丁 ⇒ 跑 `pi-agent-handoff-patch`，`--check`/`--revert` 干什么），不是「去开 issue」。
  - `inAutoMode()` = `PI_AUTO_HANDOFF=auto`（与 pi-auto `handoffMode()` 同口径），`autoReadiness()` 在 remind/off 下恒 ok。
  - **tool `session_handoff`**：auto 且不 ok ⇒ `isError` + 原因 + 「回退 remind」；关键点是**不消耗**
    `usedThisRun` 额度（测过：同一 run 内先被拦、修好后还能正常交接）。
  - **命令 `/handoff-new`**：auto 且不 ok ⇒ `ui.notify(..., "error")` 写明原因，**不调 `ctx.newSession()`**。
  - `session_start` 的 warn 保留但复用同一份 reason（auto 模式文案改成「auto is blocked until…」）。
- `package.json`：`validate` → `npm run test && npm run check && (./bin/pi-agent-handoff-patch --check || [ $? -eq 2 ]) && npm run pack:dry`。
- `bin/pi-agent-handoff-patch`：`apply_patch` 成功时把该 bundle 目录的 `*.js` 集合记进
  `state/agent-handoff/pi-subagents-backup/bundle-files.json`；`--revert` 还原后比对当前集合，多/少都算失败并
  **exit 4**（点名要删的文件）。没有 manifest 的老备份只打印「跳过校验」，行为同旧版。

### 2. pi-wechat-gateway（深引第三方 dist/ 的启动冒烟）

- `package.json` / `package-lock.json`：`@tencent-weixin/openclaw-weixin` 由 `^2.4.10` 改为 `2.4.10`（两处）。
- `src/vendor-probe.ts`（新增）：`VENDOR_SURFACE` 列出 2 个深引路径 + 4 个符号
  （`getUpdates` / `notifyStart` / `notifyStop` / `sendMessageWeixin`），`probeVendor(importer)` 逐个 `typeof === "function"`；
  失败结果 = `problems[]`（带缺的符号名与路径，import 解析失败也归入）+ `hint`（先回 `npm install …@2.4.10`，
  否则按清单改 `VENDOR_SURFACE`/深引路径）。`reportVendorProbe()` 负责把清单逐行打到 stderr。`importer` 可注入（单测用）。
- `src/main.ts`：`run`（systemd ExecStart）与 `drain-once`（唯一另一起发送路径）开头调 `reportVendorProbe()`，
  失败 **exit 4**（2=用法、3=缺凭据之外的新退出码），并且发生在 `ensureDirs` 之前 ⇒ 不写心跳、不进轮询。
- `scripts.validate` → `npm run test && npm run check && npm run smoke`；`smoke` 是 import 冒烟
  （`vendor-probe.ts` 导出 `probeVendor` + `gateway.ts` + `main.ts` 可 import），不联网、不需要真凭据。

### 3. pi-file-write-guard（§2.3 fail-open → fail-closed，D7 单一真源）

**现状（`readKindOf(arguments_, details)` 五条真值表，复核逐条对）**

| # | `details` 情形 | 入参 `offset`/`limit` | 返回 | 依据 |
|---|---|---|---|---|
| 1 | 缺失（`undefined` / 非对象） | 任意 | `"truncated"` | 契约未承诺 `details`；无证据即保守（**不许松**） |
| 2 | `truncation.truncated` 不是布尔（`{}`、`null`、`"false"`、`0`） | 任意 | `"truncated"` | 同上：等于没有判决（= contract-check C13 第 1 例） |
| 3 | `truncation.truncated === true` | 任意 | `"truncated"` | 宿主明说截断（C13 第 2 例） |
| 4 | `truncation.truncated === false` | 无 | `"full"` | 唯一的「可信任全文读」，允许记 contentHash（C13 第 3 例） |
| 5 | `truncation.truncated === false` | 有 | `"ranged"` | 「这次返回没被截」≠「看过全文」；切片不记 hash（L0 已裁定接受） |

> 第 5 行不是字面规则的妥协：把它写成 `full` 会存全文 hash（重新打开纯 touch 逃生口），并让 `"ranged"` 没有任何产生点。
> 优先级从上到下判定，1–3 是不可放宽的那组。

- `src/readkind.ts`（新增，**零运行时依赖**：只 `import type { ReadKind }`，不碰带 `constructor(private …)` 的
  `readstate.ts`，所以 `node -e "import('./src/readkind.ts')"` 可直接跑，符合 D8）：
  - `readKindOf(arguments_, details)`：`truncation.truncated === true → "truncated"`；
    `=== false → "full"`（若入参带 `offset`/`limit` 则为 `"ranged"`，见「待裁定分歧 1」）；
    **其它一切情况（details 缺失/形状不对/`truncated` 不是布尔）→ `"truncated"`**。
  - `truncationReported(details)`：宿主到底有没有给出判决（用来只报一次 debug 日志）。
- `src/replay.ts`：删掉本地 `readKindOf` 副本，改 import。
- `extensions/write-guard.ts`：删掉内联逻辑，改 `readKindOf` + `truncationReported`；`details.truncation` 缺失时
  进程内**报一次** `[write-guard] read result carries no details.truncation; treating it as a truncated read (fail-closed…)`。
  副作用（预期方向）：未报 `truncated:false` 的 read 不再记 contentHash ⇒ 纯 touch 逃生口只对「宿主明确说没截断」的读开放。

### 4. web-search（keyring 负结果不再毒化进程）

- `config.ts`：`keyringCache` 改为 `Map<string,string>`，**只 `set` 命中值**；`secret-tool lookup` 抽成
  `secretToolLookup`，`keyringLookup(providerId, kind, lookup = secretToolLookup)` 支持注入；`WEBSEARCH_KEYRING=0` 仍完全不查。
- 选「不缓存 undefined」而不是「60s TTL」：审计给的是二选一，前者不需要引入时钟/过期语义，命中值仍然整个进程只查一次。

## 「响亮失败」的触发方式（阴性控制：每条都真的构造过失败样本）

| # | 断言 | 怎么构造失败样本 | 实测 |
|---|---|---|---|
| 1 | auto 模式 tool 硬前置 | 合成 bundle `chunk-test.js` 只有 `function createSessionSwitchGuard(deps) {}`（无 MARK）+ `PI_AUTO_HANDOFF=auto` | `test/handoff.test.mjs`：`isError:true`、文案含 `PI_AUTO_HANDOFF=auto` / `unpatched` / `remind`，`host.sent.length===0`、`newSession` 未调；清掉 env 后同一 host 立刻能交接 |
| 2 | auto 模式命令硬前置 | 同上，调 `/handoff-new` | `test/handoff.test.mjs`：`notes.at(-1).kind==="error"`、含 `pi-agent-handoff-patch`、`calls.newSession.length===0` |
| 3 | `validate` 的 rc 语义 | ①`PI_CODING_AGENT_DIR=<tmp>` 放一个未打补丁的 bundle；②空 agent dir | ① `--check` → `FAIL: patch missing`、`rc=1`，`./bin/… --check \|\| [ $? -eq 2 ]` 得 `rc=1`（**validate 会挂**，实测）；② `pi-subagents was not found`、`rc=2`，同一表达式 `rc=0`，`npm run validate` 整体 rc=0 |
| 4 | `--revert` 文件集合校验 | 打补丁后往 bundle 目录塞 `chunk-next-version.js`（模拟升级留下的旧/新 chunk） | `test/patch.test.mjs`：`--revert` → `rc=4`、stdout 含 `does not match the backup set` 与 `chunk-next-version.js`，目标文件仍字节还原；正常情形仍是 `PASS: bundle file set matches the backup set` + rc 0 |
| 5 | wechat 启动前置 | `test/fixtures/vendor-stub-hook.mjs`（`registerHooks` 把两个深引 specifier 换成一个只有 `getUpdates` 的桩模块），`node --import <hook> src/main.ts run` | `test/vendor-probe.test.mjs`：**exit 4**，stderr 含 `不匹配`、`缺符号：notifyStart, notifyStop`、`sendMessageWeixin`、回锁定版本命令；`heartbeat.json` 不存在 ⇒ 确认没进主循环 |
| 6 | write-guard 缺 details 不 fail-open | 合成 `tool_result`（`details: undefined`）+ 读后把 mtime 前移 5s + 写回 | `test/guard.test.ts`「fails closed when the read result carries no truncation details」：`modified_since_read` 拦下（旧代码会放行）；同文件「still blocks not_read …」证明 `not_read` 门仍在。`test/readkind.test.ts` 直接钉 4 条契约样例 + 形状边界 |
| 7 | web-search 负结果不缓存 | 注入 `lookup`：第 1 次 `undefined`、第 2 次返回 `"sk-second-try"` | `test/keyring.test.mjs`：第 2 次仍会**再查**并拿到值（旧代码会永远返回 undefined），第 3 次命中缓存不再查 |

## 改动文件

| 仓 | 文件 | 变更 |
|---|---|---|
| pi-agent-handoff | `extensions/pi-agent-handoff.ts` | `handoffAutoReadiness`、`inAutoMode`/`autoReadiness`、tool+命令硬前置、session_start 文案 |
| | `package.json` | `validate` 追加 `--check || [ $? -eq 2 ]` |
| | `bin/pi-agent-handoff-patch` | manifest（`bundle-files.json`）、`--revert` 文件集合校验、rc=4、用法文案 |
| | `CHANGELOG.md` | `## Unreleased` 三条 |
| | `test/handoff.test.mjs` / `test/patch.test.mjs` / `test/harness.mjs` | +4 / +2 用例；`clearSwitchEnv` 加 `PI_AUTO_HANDOFF` |
| pi-wechat-gateway | `src/vendor-probe.ts`（新增） | 4 符号探针 + 可操作 hint + `reportVendorProbe` |
| | `src/main.ts` | `run` / `drain-once` 启动前置，失败 exit 4 |
| | `package.json` / `package-lock.json` | 精确版本 `2.4.10`；`smoke` 脚本 + `validate` 接线 |
| | `test/vendor-probe.test.mjs` / `test/fixtures/vendor-stub-hook.mjs`（新增） | 5 条用例（含 exit 4 的端到端） |
| pi-file-write-guard | `src/readkind.ts`（新增） | D8 纯函数 `readKindOf` + `truncationReported` |
| | `src/replay.ts` | 去副本、改 import |
| | `extensions/write-guard.ts` | 去内联副本、改 import、缺 details 报一次 |
| | `test/readkind.test.ts`（新增）、`test/guard.test.ts`、`test/replay.test.ts` | +6 用例、改 3 条旧期望（见下） |
| web-search | `config.ts` | 只缓存命中值 + 注入式 lookup |
| | `test/keyring.test.mjs`（新增） | 2 条用例 |

**旧测试期望的改动（都是本次语义变化的直接结果，非为过测试而改）**

1. `test/replay.test.ts`：`offset:2001` + 无 `details` 的 read 由 `"ranged"` → `"truncated"`；`d.txt`（无 details）由 `"full"` → `"truncated"`；另加一格「宿主报 `truncated:false` 的切片 ⇒ `"ranged"`」保住原覆盖面。
2. `test/guard.test.ts`：「allows a pure touch」的 read 改成带 `details.truncation.truncated:false`（该逃生口本来就只对「已证明的全文读」成立）；新增与之对照的 fail-closed 用例。

## 复核后修复（reviewer P1 + 两个 P2）

- **P1（环境敏感，已修）**：`test/harness.mjs` 在任何 extension import 之前剥离宿主子代理标记
  （`PI_SUBAGENT_CHILD` / `PI_SUBAGENT_DEPTH` / `PI_SUBAGENT_PARENT_SESSION` / `PI_SUBAGENT_RUN_ID` /
  `PI_SUBAGENT_INDEX` / `PI_ASYNC_NATIVE_RUNNER` / `PI_FABRIC_DEPTH` / `PI_FABRIC_AGENT_NAME`），
  模块加载时保存原值并在 `process.on("exit")` 恢复；`loadExtension()` 每次加载前再剥一次，
  `{ asChild: true }` 保留给「子代理里不注册」那条用例（它自己设 `PI_SUBAGENT_CHILD=1`）。
  `package.json` 的 `test` 脚本也加同一组 `env -u`（双保险：直跑 `npm test` 的人不被宿主影响）。
  **产品语义未改**：`inChildProcess()` 早退照旧。
- **P2-1（wechat 探针版本号，已修）**：版本与接口分开——符号缺失/解析失败才阻断（exit 4），
  hint 里「当前安装 X ≠ 锁定值」只在**真的不等**时出现；符号齐全但版本 ≠ 锁定值 ⇒ 只给一条 stderr warning，
  **照常启动**（理由：深引失败只由布局决定，拿版本号挡启动会让「升级后其实能跑」也起不来）。
  新增 `versionWarning()` 与 `probeVendor(importer, versionOf)` 注入口，测试钉了三态（相同/漂移/未知）。
- **P2-2（web-search CHANGELOG，已补）**：`## Unreleased` 记下负缓存去掉后的代价（每次未命中同步 fork
  `secret-tool`，本机 ≈8ms；7×key+zone ≈110ms；keyring 锁住每格最长 5s）与缓解（`WEBSEARCH_KEYRING=0` 整体关掉）。

## 待裁定分歧（1、2 已由 L0 裁定；3 已补齐）

1. **（已裁定：接受当前实现）`truncated === false` 且带 `offset`/`limit` 时返回 `"ranged"` 而非 `"full"`**：
   L0 的裁定理由是「`false` 只说明这次返回没被截，不等于看过全文」；若按字面改成 `full`，会把切片记成全文读
   （放开纯 touch 逃生口），并让 `"ranged"` 失去唯一产生点。已固化为：`src/readkind.ts` 顶部五分支表 + 两条钉点用例
   （`({offset:10},{truncation:{truncated:false}}) ⇒ "ranged"`、`({},{}) ⇒ "truncated"`）。
   不可放宽的仍是「无证据 ⇒ truncated」。
2. **（已裁定：L0 改 gate.sh，本 lane 不动）`bounds(L3)` 跨 lane 假红**：原 A 段按整仓 `git status` 比对，把 L1 的在飞改动
   `pi-wechat-gateway/src/config.ts`（D1 `mailboxRoot()`，L1 白名单项）算成 L3 越界；本 lane 自己的 22 个改动文件
   全部落在 L3 白名单内。L0 已把 A 段改成按文件归属（own / shared / 无主）判定，现为
   `PASS bounds(L3) own=22 shared(其它 lane)=1 无主=0`。
3. **（已裁定：要补，已补齐）三仓 CHANGELOG**：L0 把 `pi-wechat-gateway/CHANGELOG.md`、`pi-file-write-guard/CHANGELOG.md`、
   `web-search/CHANGELOG.md` 加进 L3 白名单；三仓各加一段 `## Unreleased`，只写「谁在什么条件下会看到新错误 / 退出码」，
   不复述实现。

## 复跑命令

```bash
# 四仓门禁（测试侧已自带 env 隔离，任何宿主都同一判定）
npm --prefix pi-agent-handoff run validate
npm --prefix pi-wechat-gateway run validate
npm --prefix pi-file-write-guard run check
npm --prefix web-search test

# 契约段（C9–C13）
node .pi/plans/plugin-interface-remediation-20261205/contract-check.mjs --lane L3

# lane gate
bash .pi/plans/plugin-interface-remediation-20261205/gate.sh --lane L3

# 阴性控制：verify --check 的 rc 语义（未装 ⇒ 允许；未打补丁 ⇒ 必挂）
tmp=$(mktemp -d); cd pi-agent-handoff
PI_CODING_AGENT_DIR=$tmp ./bin/pi-agent-handoff-patch --check || [ $? -eq 2 ]; echo "absent rc=$?"   # 0
mkdir -p $tmp/npm/node_modules/pi-subagents/bundle
echo 'function createSessionSwitchGuard(deps) {}' > $tmp/npm/node_modules/pi-subagents/bundle/chunk-x.js
PI_CODING_AGENT_DIR=$tmp ./bin/pi-agent-handoff-patch --check || [ $? -eq 2 ]; echo "unpatched rc=$?" # 1

# 阴性控制：wechat 深引接口变了 ⇒ 网关不启动
node --import pi-wechat-gateway/test/fixtures/vendor-stub-hook.mjs pi-wechat-gateway/src/main.ts run; echo "rc=$?"  # 4
```
