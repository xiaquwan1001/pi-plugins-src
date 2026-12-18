# LANE followups-guard（session-guard 拆分：800 行单文件 → 装配层 + 3 模块）

## ① 边界
只写 `pi-session-integrity/`：`extensions/session-guard.ts`、新增 `src/{core-loader,guard,commands}.mjs`、
`test/{reload-cache,salvage}.test.mjs`（改断言落点）、新增 `test/{guard,commands}.test.mjs`、`CHANGELOG.md`。
未碰 `pi-wechat-gateway`/`web-search`，未 `git add/commit/stash`，未 bump 版本、未发布。`files` 已含 `src`/`extensions`，无新子目录 ⇒ 无需改。

## ② 改动（file:line）
- `extensions/session-guard.ts:1-69`：只剩 header + `extensionDir()`（pi 编成 `data:` URL，只有扩展能定位自己）+
  装配：`loadCore({extensionDir})` → `importRuntimeModule(coreStatus,"src/{guard,commands}.mjs")` → 在 `default export` 里
  `createGuard(pi,{core})` + `registerCommands(pi,{core,guard})`。**不**静态 value import 相对路径、不挂钩子、不读 env。
- `src/core-loader.mjs:1-141`：原 `:31-149` 原样搬家（`createHash("sha1")` 全图哈希、`core-<hash>.mjs/` 副本目录、
  只留 5 份、`ensureKitRuntime`、`CORE_API_VERSION_EXPECTED=3` 闸）。新增 `importRuntimeModule()`（从副本目录载 .mjs）；
  `resolveStateDir()` 里的 `process.env` 在**调用时**读，模块顶层无 env。
- `src/guard.mjs:1-440`：原 `:152-202`（env/`fmtBytes`）+ `:203-587`（状态机 + 6 钩子）→ `createGuard(pi,{core})`，
  返回 `{scan, state, config}`；env 在工厂里读，`core` 由装配层注入（不自己 import core/宿主）。
- `src/commands.mjs:1-208`：原 `:588-800` → `registerCommands(pi,{core,guard})`；6 条命令 ×2 名逐条保留，
  `fmtBytes`/`notify` 从 `./guard.mjs` 取。

## ③ 验收读数（可复跑）
- `bash .pi/plans/archive-and-design-remediation-20261208/gate.sh --lane followups; echo rc=$?` → **rc=0**
  `SUMMARY pass=11 fail=0 skip=0`；两段 session-guard 均 PASS（`wc -l` = **69** < 400；5 个命令名在 `src/*.mjs` 命中）。
- `npm test -w pi-session-integrity` → **38/38**（基线 36 + 新增 2 例缝用例，父代理已批准 1–2 例）；`npm run check` import ok；
  根 `npm run typecheck` rc=0；真 pi e2e 两例（claim 登记 / 多写告警+快照）在新结构下仍绿。
- 阴性控制（各做一次后还原）：① loader `sha1`→`sha256` ⇒ reload-cache 例 1 **红**；② 扩展插
  `import {fmtBytes} from "../src/guard.mjs"` ⇒ 同例 **红**（「相对路径只允许 type import」）；③ 注释掉
  `names: ["session-integrity-legacy", …]` ⇒ commands 例 **红**（命令面 diff）。

## ④ 跨 lane / 风险
- 本次 run 第一次 `--lane followups` 时 wechat/web-search 两段红（另一 lane 在写）；复跑已全绿 —— 那两段不是本 lane 的读数。
- 风险：`src/*.mjs` 是纯 JS，`tsc` 不再逐句检查 core 调用点（原扩展把它们当 `typeof CoreModule` 用）；类型只剩
  装配层的 `import type * as CoreModule` + `as typeof CoreModule`。要恢复逐句类型需给 src 加 JSDoc/`checkJs`（未做，会牵动其它包）。
- 风险：装载器自身按源文件动态载入（jiti 按文件名缓存）⇒ 陈旧窗口只覆盖「哈希/副本布局」这类逻辑，改它需重启 pi 而非 `/reload`；
  已在 `extensions/session-guard.ts:52-56` 写明。
