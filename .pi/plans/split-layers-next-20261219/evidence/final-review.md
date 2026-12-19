# 终复核报告：split-layers-next-20261219（L1 / L2 / L3 三 lane 落盘）

- **复核对象**：`.pi/plans/split-layers-next-20261219/evidence/audit.md`（348 行）与 `review.md`（190 行）定案后的三个 worker lane 改动（工作树未 commit）
- **复核角色**：独立终复核子代理（reviewer），不在产出方内；全部数字/门禁/语义对照**亲自重跑**，不采信 worker 自报
- **基线**：`git rev-parse --short HEAD` = `46533e3`
- **只读边界**：未改任何产品代码/配置/测试/契约/计划文件；只写了本 `final-review.md`；跑完全部门禁后 `git status --porcelain -uall` 仍为 **37 行**且全在预期写面内
- **复核日期**：2026-12-19

---

## Verdict

**REJECT**（1 条 P0：L2 引入的跨包回归，导致 `pi-session-integrity` 3 个用例红、扩展在真实 `pi` 里装不上）

- **L1 = PASS**、**L3 = PASS**、**L2 = FAIL（自身 lane 内门禁全绿，但把 `pi-session-integrity` 打红）**
- 修复点不在任何 lane 的声明写面内（`pi-session-integrity/src/core-loader.mjs:45`），需父会话决定：开一条 1 行的补丁 lane 或并入收口（见 §5 精确修复指令）。
- 除该 P0 外无 P1；另有 4 条 P2（见 §4）。

---

## 1. 写面核对（第 1 项要求）

`git status --porcelain -uall` = **37 行**（复核开始时与跑完全部门禁后完全一致）：

```
 M docs/capabilities.md          L2
 M docs/ownership.md             L2（仅 :146）
 M pi-plugin-kit/index.mjs       L2 barrel
 M pi-plugin-kit/package.json    L2（仅 files += "src"）
 M tools/boundary-gates.mjs      L2（15 条 owners + 2 条注释）
 M web-search/README.md          L3（仅布局行）
 M web-search/src/providers.ts   L3 barrel
 M web-search/tsconfig.json      L3（仅 include src/**/*.ts）
 M pi-taskboard/src/core/{format,lifecycle,notify,reap}.mjs   L1
 M pi-taskboard/src/pump.mjs                                  L1
?? .pi/plans/.../evidence/{audit.md,review.md}   计划 evidence（复核前既有）
?? pi-taskboard/src/core/{state,tx,tasks,board}.mjs           L1（4 新）
?? pi-plugin-kit/src/{paths,atomic,log,proc,time,identity,merge-tag,dispatch,helpers}.mjs  L2（9 新）
?? web-search/src/providers/{shared,firecrawl,brave,exa,tavily,brightdata,anysearch,browser,index}.ts  L3（9 新）
```

- **无** `CHANGELOG*`、**无** 任何 `package.json` 版本号（只有 kit 的 `files`）、**无** `tests/**`、**无** `tests/contracts/contract-check.mjs`、**无** `node_modules` 变化。
- 逐 lane 写面与 audit §2「写面文件清单」完全一致，无越界新增文件。

---

## 2. 门禁重跑（第 2 项要求，全部亲跑）

| 命令 | 结果 | 判定 |
|---|---|---|
| `npm --prefix pi-taskboard test` | `tests 120 / pass 120 / fail 0 / skipped 0` | ✅ |
| `npm --prefix pi-plugin-kit test` | `tests 72 / pass 72 / fail 0` | ✅ |
| `npm --prefix pi-plugin-kit run check` | `pi-plugin-kit: import ok, exports = 39` | ✅ |
| `npm --prefix web-search test` | `tests 50 / pass 50 / fail 0 / skipped 0` | ✅ |
| `npm --prefix web-search run typecheck` | rc=0（含 tsconfig `src/**/*.ts` 改动） | ✅ |
| `npm run typecheck` | rc=0（无输出） | ✅ |
| `node tools/boundary-gates.mjs g5` | `G5 capabilities=21 violations=0` rc=0 | ✅ |
| `node tests/contracts/contract-check.mjs \| tail -1` | `SUMMARY pass=34 fail=0` rc=0 | ✅ |
| `bash tools/verify.sh`（默认 12 腿） | `SUMMARY pass=12 skip=0 fail=0 mode=fast` rc=0 | ✅ |
| **追加** `bash tools/verify.sh --tests`（14 腿，L2 验收未覆盖） | **`SUMMARY pass=13 skip=0 fail=1 mode=full`**，红腿 = `release-face --tests`：`FAIL S:test:pi-session-integrity` | ❌ |
| **追加** `npm --prefix pi-session-integrity test` | `tests 72 / pass 69 / fail 3` | ❌ |
| **追加** G5 阴性/阳性控制（临时 root，未动仓） | 旧实现注入 `pi-plugin-kit/src/other.mjs` → `FAIL G5:audit-log ... owner=pi-plugin-kit/src/log.mjs legacy=0`（rc=1）；同一实现放进 `pi-plugin-kit/src/log.mjs` → `violations=0`（rc=0） | ✅ 棘轮有效 |
| **追加** `npm --prefix web-search run typecheck` / `bin/websearch.mjs providers` | rc=0；7 个 provider 按原序全部 `[ready]` | ✅ |

> 注：`scripts/plugin-review.mjs` **未跑**——它在 `scripts/plugin-review.mjs:1348-1352` 会向仓内写报告文件，会污染写面，且不在本次要求的门禁清单内。

**关键事实**：三 lane 的 `package.json` 验收命令里都没有 `--tests`，所以 L2 打红 `pi-session-integrity` 这件事在 lane 自验阶段不会暴露（见 §3 P0）。

---

## 3. Findings

### P0-1（L2 引入的跨包回归）`pi-plugin-kit/index.mjs` 不再自包含，`pi-session-integrity` 的单文件 vendoring 装不起来

- **现象**（实测）：
  - `npm --prefix pi-session-integrity test` → `tests 72 / pass 69 / fail 3`：
    1. `test/reload-cache.test.mjs:103`「core.mjs 改了以后，重新加载扩展必须读到新文件」→
       `Error [ERR_MODULE_NOT_FOUND]: Cannot find module '.../session-integrity/runtime/core-9c3d80873e79.mjs/node_modules/pi-plugin-kit/src/paths.mjs' imported from .../runtime/core-9c3d80873e79.mjs/node_modules/pi-plugin-kit/index.mjs`
    2. `test/e2e-rpc.test.mjs:84`「真 pi：登记 claim，但不建任何历史副本」→ `claim 心跳没写出来`（30s 超时）
    3. `test/e2e-rpc.test.mjs:106`「真 pi：已有活进程拿着同一会话 → 报警 + 分歧点快照」→ `没留分歧点快照`
  - `bash tools/verify.sh --tests` → `FAIL S:test:pi-session-integrity`（24 包中唯一红）。
  - 真实进程复现（不依赖测试框架）：
    ```
    pi --mode rpc --session-dir /tmp/e2eprobe/sessions --session .../s1.jsonl -ne \
       -e $PWD/pi-session-integrity/extensions/session-guard.ts
    Error: Failed to load extension ".../pi-session-integrity/extensions/session-guard.ts":
      Cannot find module '.../runtime/core-9c3d80873e79.mjs/node_modules/pi-plugin-kit/src/paths.mjs'
      imported from '.../runtime/core-9c3d80873e79.mjs/node_modules/pi-plugin-kit/index.mjs'
    ```
    即：**session-integrity 扩展在真实 pi 里直接装不上**（不只是测试问题）。
- **根因**：`pi-plugin-kit/index.mjs:14-41` 现在从 `./src/*.mjs` import；而 `pi-session-integrity/src/core-loader.mjs:39-50`（`ensureKitRuntime`，由 `:102` 调用）为了给 runtime 副本提供裸 import 解析，**只复制 `["index.mjs", "package.json"]` 两个文件**：
  ```js
  // pi-session-integrity/src/core-loader.mjs:45
  for (const name of ["index.mjs", "package.json"]) fs.copyFileSync(path.join(kitDir, name), path.join(dest, name));
  ```
- **因果实证**（临时目录对照，未改仓）：
  ```
  新 index.mjs + package.json（仅两文件，等价 ensureKitRuntime 的复制面）→ FAIL: ERR_MODULE_NOT_FOUND  src/paths.mjs
  HEAD index.mjs + package.json（同一个两文件复制面）              → HEAD OK exports 39
  ```
  即 HEAD 上该 vendoring 成立，L2 之后不成立 —— 回归由本 diff 直接造成。
- **全仓只有一个受影响点**：`grep -rn "index.mjs" … | grep -E "copyFile|cpSync|readFileSync"` 仅命中 `pi-session-integrity/src/core-loader.mjs:45`（其余 `index.mjs` 命中都在 `archive/`）。
- **最小修复**（改 `pi-session-integrity/src/core-loader.mjs`，不在任何 lane 的声明写面内，需父会话指派）：
  ```js
  // core-loader.mjs:45 —— 把 kit 的 src/ 一起搬进副本（已有 try/catch 兜底，失败仍走「让 import 报错」）
  for (const name of ["index.mjs", "package.json"]) fs.copyFileSync(path.join(kitDir, name), path.join(dest, name));
  fs.cpSync(path.join(kitDir, "src"), path.join(dest, "src"), { recursive: true });
  ```
  验收：`npm --prefix pi-session-integrity test` = `72/72/0`，`bash tools/verify.sh --tests` = `SUMMARY pass=14 skip=0 fail=0`。
  （不建议反向「把 kit index.mjs 再写回自包含」——那会撤销 L2 全部收益。）
- **附带（流程）P2**：三条 lane 的验收命令都只写了 `bash tools/verify.sh`（默认 12 腿，**不跑逐包用例**），所以跨包运行时耦合只有 `--tests` 能抓到。建议后续把 `bash tools/verify.sh --tests` 加进每个 lane 的验收清单。

### P2-1（文档与归档脚本口径漂移，L2）
- 位置：`docs/capabilities.md:105`（本轮把「settle-dispatch 的 owner」从 `pi-plugin-kit/index.mjs` 改成 `pi-plugin-kit/src/dispatch.mjs`）。
- 证据：该行引用的阴性控制脚本只存在于归档 `archive/plans/capability-ownership-20261218/legs/a2-g5-negative.sh:17`，脚本里硬编码
  `printf 'export function claimSettleDispatch(){}\n' > "$GOOD/pi-plugin-kit/index.mjs"`。按新 owners 重跑那份归档 leg，注入的 `index.mjs` 现在会 **FAIL**（不再是「必绿」）。
- 影响：只影响该行「必绿」的叙述准确性；`verify.sh` 不跑归档 leg。最小修正：在该句后补一句「（该 leg 为归档副本，硬编码旧 owner 路径，重跑前需按新 owners 更新）」或改回不带 owner 路径的叙述。**不阻塞**。

### P2-2（注释/文档落位，L3）
- `web-search/src/providers.ts:1-4` barrel 只有 2 行说明；原 `providers.ts:1-16` 的 12 行模块级说明（端点清单等）搬到了 `web-search/src/providers/shared.ts:1-16`（内容一字未丢，见 §4 语义对照）。同时 7 个 provider 与 `index.ts` 文件**没有文件头注释**（原 `/* ---- firecrawl ---- */` 分节注释被文件边界取代）。
- 影响：纯可读性；`shared.ts` 承载「registry 总说明」略有错位。建议（可选）把该说明移到 barrel 或在新 provider 文件各加一行 `// provider: <id>`。

### P2-3（注释/文档落位，L2）
- `pi-plugin-kit/src/{paths,atomic,log,proc,time,identity,merge-tag,dispatch,helpers}.mjs` 中 `paths/atomic/log/proc` 只有 import 无文件头注释（`time/identity/merge-tag/dispatch/helpers` 有）；barrel `index.mjs:11-14` 已用一句话列清 9 个分域，故仅属风格不齐。

### P2-4（说明）`docs/capabilities.md` 的 `path-json-io` 行有超出「纯路径替换」的小改动
- 位置：`docs/capabilities.md` 中 `path-json-io` 行：除把 owner 改成 `pi-plugin-kit/src/paths.mjs` 外，还把 `writeJsonAtomic` 归到 `src/atomic.mjs`、`localDate`/`shellQuote` 归到 `src/time.mjs`。
- 判断：**正确且必要**（这三个函数确实已不在 paths 里），属同一 lane 允许的文档同步范围，非顺手越界。

---

## 4. 语义保持抽核（第 3 项要求，逐条实测）

### 4.1 barrel 显式列名 / 无 `export *`
- `grep -rnE '^\s*export\s+\*\s+from' pi-taskboard/src pi-plugin-kit web-search/src` → **0 命中**（exit 1）。
- 三 barrel 均逐名 `export { … } from "…"`：`pi-taskboard/src/core/lifecycle.mjs`（3 个 export 块：19+1+16+5 名）、`pi-plugin-kit/index.mjs:14-41`（9 块）、`web-search/src/providers.ts:5-6`（类型 + 值各一块）。契约 C32 腿（`contract-check.mjs` 34/0）通过。

### 4.2 导出集合与数量
| 模块 | 要求 | 实测 |
|---|---|---|
| `pi-taskboard/src/core.mjs` | 47 | `core=47` ✅ |
| `pi-taskboard/src/core/lifecycle.mjs` | 41 | `lifecycle=41` ✅；且**名字集合与 HEAD 逐名相等**（missing: none / extra: none） |
| `pi-plugin-kit/index.mjs` | 39 | `kit=39` ✅；名字集合与 HEAD 逐名相等（missing: none / extra: none）；且 `src/*.mjs` 的 39 个 `export` 与 barrel 39 名 **1:1 完全对应**（无内部 helper 泄漏，`homeDir/fsyncDir/pruneRotatedLogs/startTimeOfStat/killProbe/safeRead/textOrNull/normalizeDeliverAs/mergeBatchHeader/TAG_PART_RE/BOOT_ENV/HUB_BOOT_SESSION/SETTLE_DISPATCH_KEY` 均**不导出**） |
| `web-search/src/providers.ts` | 2 + 类型 | `providers=2`（`getProvider, providers`）✅；顺序 `firecrawl,brave,exa,tavily,brightdata,anysearch,browser` ✅；5 个类型（`CurlSpec/SearchHit/ParsedSearch/ParsedFetch/Provider`）以 `export type` 重导出 ✅ |

### 4.3 L1 循环依赖是否消除 —— 已消除
脚本对 `pi-taskboard/src/**` 全图建边后 DFS：`cycles: (none)`。`core/` 子图：
```
state   -> errors, mailbox, paths            （不碰 tx/tasks/board/notify/reap ✅）
tx      -> db, pointer, core/notify, core/state
notify  -> db, mailbox, core/state
reap    -> db, core/state, core/tx
tasks   -> db, errors, mailbox, paths, core/reap, core/state, core/tx
board   -> db, errors, paths, core/state, core/tx
format  -> core/state
lifecycle -> state, tx, tasks, board（纯 barrel）
```
- 原 `lifecycle.mjs:14-15` ↔ `notify.mjs:4` / `reap.mjs:5` / `format.mjs:2` 的 3 组环全部拉直，且与 audit review P2-1（`tx.mjs` 需 import `state.hostName`）一致（`tx.mjs:5`）。
- 死引用检查：对 73 个 HEAD 顶层声明名做「未 import 未定义却被使用」扫描，`state.mjs`/`tasks.mjs` 各 1 处命中均为假阳性（`state.mjs:253` 解构局部 `brief`；`tasks.mjs:367` 注释）。

### 4.4 L1 代码等价性（逐行对照，非抽样）
把 HEAD 的 `lifecycle.mjs` 与 4 个新文件（state+tx+tasks+board）在「去掉 import/export 关键字与 import 名单行」后做行多重集比对：
```
orig 1244 行 / new 1244 行
--- only ORIGINAL --- (none)
--- only NEW --- (none)
```
即 **没有一行代码被改动、增删或重排**（顺序亦按原区间顺序），只是搬文件 + 加 `export`。
`pump.mjs` diff 只有 3 处：`:17` 静态 import 增 `reapForPump`、`:344` 由 `moduleHooks.reapInTxHook(...)` 直接改调 `reapForPump(db, {...})`、删 `:554-560` 的注释 + `moduleHooks` + 顶层 `await import("./core.mjs")`。无残留 `moduleHooks` 引用（全仓 grep 仅剩计划 evidence 文本）。
`core.mjs` **未改**（仍是 47 导出、`:41` 从 `./core/lifecycle.mjs` 取 38 名）。

### 4.5 L2 G5 owners 与实现文件一一对应 / 文档 / 打包
- `git diff tools/boundary-gates.mjs` = **15 条 `owners` 行 + 2 条注释（`:431`、`:563`）**，无一 pattern 被放宽（patterns 未出现在 diff 中）。
- 逐条核对「owner 文件里确有对应实现函数」：`appendAuditLine/rotateLog/rotateLogUnique → log.mjs`、`pidAlive/procStart → proc.mjs`、`parseAfter/parseDurationMs/once/every/guard → time.mjs`、`writeJsonAtomic/writeFileAtomic → atomic.mjs`、`agentDir/homeDir/expandHome/canonPath/readJson → paths.mjs`、`claimSettleDispatch → dispatch.mjs`、`globToRegExp/sha256Hex/canonicalJson/sessionIdOf/countSpawnsThisHour/tokenizeCommandArgs/clampText/parseEnvPositiveMs → helpers.mjs`、`mergeBatch/notifyTag/parseNotifyTag/tagMessage → merge-tag.mjs`、`inChildProcess/bootMarker/sessionIdentity/deliverAsOf → identity.mjs` —— **全部命中且各 1 处**（无第二份实现）。
- G5 阴性/阳性控制亲跑通过（见 §2 最后两行）：新 owner 路径真的被棘轮认；旧实现放进非 owner 文件必红。
- `docs/capabilities.md`：`pi-plugin-kit/src/` 命中 **19 行**（与 audit 的 19 行清单一致）；`:65` 说明句已同步「barrel 不含实现体」；`docs/ownership.md:146` 仅加一句括号说明，入口仍是 `index.mjs`（barrel 事实成立）。
- 残留 `pi-plugin-kit/index.mjs` 的命中只剩 3 处且都合理：`docs/capabilities.md:65`（说明句）、`docs/ownership.md:146`（入口行）、`.pi/responsibility/registration.tsv:100`（锚点 `index.mjs:1` 仍存在，`registration-matrix` 腿 pass=1）。
- `npm pack --dry-run`（kit）：**14 文件**，含 `index.mjs` + `src/*.mjs` 9 个 + README/CHANGELOG/LICENSE/package.json；**无 test/**。
- L2 代码等价性（同法行多重集）：`orig 955 行 / new 945 行`，差异只有原文件头 JSDoc 从 `index.mjs` 移走（该说明现在仍在 `index.mjs:1-13` 里，一字未丢）+ 新增文件头注释；**无任何代码行差异**；kit `src/` 9 个模块之间**零交叉 import**，无内部 helper 复制（`homeDir` 仍只在 `paths.mjs` 一处私有）。

### 4.6 L3 关键点
- `web-search/src/providers/browser.ts:7` `new URL("../../bin/browserfetch.mjs", import.meta.url)`（比原 `../bin/...` 多一层）✅；`web-search/bin/browserfetch.mjs` 存在（12580 B）；运行时 `browser.configured()` = **true**、`requirement()` = **undefined** —— 证明确实指到了真实文件。
- `label` 是 getter：`Object.getOwnPropertyDescriptor(browser,'label').get` 为函数、描述符无 `value` 字段；运行时 `label` = `Firefox (headed)`（随 `~/pi-firefox/headed` 实时变）✅。
- provider 字段未变：`id,label,docs,capabilities,requiresKey,fallback,configured,requirement,search,parseSearch,fetch,parseFetch`；`bin/websearch.mjs providers` 输出 7 行、顺序与原一致。
- L3 行级等价性：`orig 349 / new 342`，差异仅「7 条 `/* ---- <provider> ---- */` 分节注释被文件边界取代」+ 上述 1 行 `HELPER_PATH` 修正；**无其他语义改动**。
- 引用面未断：`src/index.ts:17`、`src/client.ts:7`、`src/tools.ts:8`、`bin/websearch.mjs:37`、`test/web-search.test.mjs:26`、`test/project-config-trust.test.mjs:34` 仍指 `providers.ts`；`web-search` `npm pack` 25 文件含 `src/providers/*.ts` 9 个。
- `tsconfig.json:5` → `"src/**/*.ts"`；`npm --prefix web-search run typecheck` rc=0；根 typecheck rc=0。

### 4.7 其他交叉确认
- 三个包的新模块都进 tarball：`pi-taskboard` pack 36 文件含 `src/core/{state,tx,tasks,board}.mjs`，**不含 test**。
- 无 `console.log` / `TODO` / `FIXME` / `debugger` 残留在任何新文件。
- 新文件**无未使用 import**（对 19 个新增/改写文件做 import-名 与 body 的引用扫描，0 命中）。
- 无残留旧行号引用：`grep -rn "lifecycle\.mjs:"` 0 命中；`grep -rn "index\.mjs" pi-plugin-kit/src` 0 命中。

---

## 5. 精确修复指令（唯一阻塞项）

**指派对象**：新开 1 条补丁 lane（或父会话直接改），写面仅 1 文件、1 行。

1. 文件：`pi-session-integrity/src/core-loader.mjs`
2. 位置：`ensureKitRuntime()` 内 `:45`（`for (const name of ["index.mjs", "package.json"]) …` 之后）
3. 改动：
   ```js
   // 旧
   for (const name of ["index.mjs", "package.json"]) fs.copyFileSync(path.join(kitDir, name), path.join(dest, name));
   // 新（增一行；kit 的 index.mjs 现在是 barrel，实现分在 src/）
   for (const name of ["index.mjs", "package.json"]) fs.copyFileSync(path.join(kitDir, name), path.join(dest, name));
   fs.cpSync(path.join(kitDir, "src"), path.join(dest, "src"), { recursive: true });
   ```
   （可选同时把 `:42` 的注释从「复制成副本旁边的 node_modules/pi-plugin-kit」补上「含 `src/` 整张图」。）
4. 验收（期望）：
   ```bash
   npm --prefix pi-session-integrity test          # tests 72 pass 72 fail 0
   bash tools/verify.sh --tests                    # SUMMARY pass=14 skip=0 fail=0 mode=full
   bash tools/verify.sh                            # SUMMARY pass=12 skip=0 fail=0 mode=fast
   node tests/contracts/contract-check.mjs | tail -1   # SUMMARY pass=34 fail=0
   node tools/boundary-gates.mjs g5                # G5 capabilities=21 violations=0
   ```
5. 写面核对：`git status --porcelain -uall` 在现有 37 行基础上只多 `M pi-session-integrity/src/core-loader.mjs`。

---

## 6. 逐 lane 结论

| lane | 结论 | 依据 |
|---|---|---|
| **L1**（taskboard lifecycle 拆 state/tx/tasks/board + pump 静态化） | **PASS** | 47/41 导出逐名等价；全图无环；代码行级 0 差异；`pi-taskboard` 120/120 绿；`core.mjs`/测试/契约零改动；新模块进 tarball |
| **L2**（pi-plugin-kit 分 9 模块 + barrel） | **FAIL** | 自身门禁全绿（39 导出逐名等价、G5 21/0、pack 含 src 无 test、docs 19 行准确、G5 阴性/阳性控制有效、代码行级 0 差异），**但**使 `pi-plugin-kit/index.mjs` 不再自包含，打红 `pi-session-integrity` 3 个用例并导致该扩展在真实 `pi` 里装不上（P0-1） |
| **L3**（web-search providers 拆 9 文件 + barrel） | **PASS** | 2 导出 + 5 类型、顺序不变；`HELPER_PATH` 指到真实 `bin/browserfetch.mjs`（`configured()` true）；`label` 仍是 getter；行级差异只有分节注释与那 1 行相对路径修正；50/50 绿、根/包 typecheck 均 0、pack 含新文件 |
