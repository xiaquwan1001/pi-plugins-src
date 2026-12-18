# types lane — 根 typecheck + 每包 tsconfig + CI 步骤（§2.11b）

## 边界

改了：根 `tsconfig.json`（新）、8 包 `tsconfig.json`、根与 8 包 `package.json` 的 `typecheck` 行、
`.github/workflows/ci.yml`（packages job 加一步）、以及为消除 30 处类型错误所需的最小类型修复。
**没改运行时逻辑**（唯一"形状"变化：工具失败返回值补 `details: {}`，pi 的 `AgentToolResult` 本就必填）。
未碰：`package-lock.json`（cmp 前后一致）、`registry.tsv`、各包 `CHANGELOG.md`、测试文件。
越界一次（**已获 supervisor 批准，选 A**）：`build.py:42` 一行 + 重新生成 `README.md`（净 +1 行），
因为根 `tsconfig.json` 是 `build.py` 眼里的"根目录未登记条目"，不登记就 `pi-plugins check` 报 `drift README.md`
（实测：移走 tsconfig → 无漂移，放回 → drift；漂移 100% 由本 lane 引入）。

## 改动

- `tsconfig.json:1`（新，33 行）：nodenext / es2023 / strict / skipLibCheck / allowImportingTsExtensions / noEmit /
  `types:["node"]` + **`allowJs:true`**（pi-session-lock 的扩展 import `core.mjs` 与 `pi-session-follow/lib/*.js`；
  否则 4 处 TS7016。checkJs 关着，不检查那些 JS 实现）。include 覆盖 handoff/context-meter/mailbox/auto/web-search/
  wechat/session-lock 的 `.ts`（mailbox 的 `src/**/*.mts` 拿手写 `.d.mts`）；**不含** write-guard（它更严）与 follow 的 `lib/*.js`。
- 每包 `tsconfig.json`（`pi-agent-handoff:1` `context-meter:1` `pi-mailbox:1` `pi-auto:1` `web-search:1`
  `pi-wechat-gateway:1` `pi-session-lock:1`）：`extends` 根，只写自己的 `include`。
  `pi-file-write-guard/tsconfig.json:1`：改成 `extends` 根 + 保留它更严的 `noUncheckedIndexedAccess` /
  `noImplicitOverride` / `verbatimModuleSyntax`（其余选项下沉到根）。8 个 `-p` 全过。
- `package.json:22` `typecheck: tsc --noEmit -p tsconfig.json`；同名 script 加到 8 个包
  （`pi-agent-handoff:49` `context-meter:40` `pi-mailbox:47` `pi-auto:48` `web-search:58`
  `pi-wechat-gateway:37` `pi-session-lock:20`；write-guard 原本就有 `:50`）。`validate`/`check` 链没动。
- `.github/workflows/ci.yml:58-60`：packages job 的 `npm install` 之后加 `npm run typecheck`。
- 类型修复（11 处根因，覆盖 30 条报错）：
  - `pi-auto/src/units/bg/index.ts:11,120,121,125` — 工具 execute 的 ctx 标成 pi 的 `ExtensionToolContext`（原 `ExtensionContext` 与 `registerTool` 契约不兼容）；`fail()` 补 `details:{}`。
  - `pi-auto/src/units/session/switch.ts:57`、`pi-auto/src/units/timer/index.ts:163` — 同一个 `fail()` 补 `details:{}`（3 条 TS2322 的根因）。
  - `pi-auto/src/units/session/runtime.ts:90` — `getContextUsage?.()` 的返回值本身可空 ⇒ `?.()?.percent`。
  - `web-search/index.ts:89,106,123` — `parameters` 是 `Type.Unsafe(...)`，pi 侧只有 `unknown`；`as unknown as Web*Params` + 注释（运行时形状由 tools.ts schema 把关）。
  - `pi-session-lock/extensions/session-lock.ts:151` — `claim()` 的 JSDoc 没写 conflict 分支的 `warning` ⇒ `as unknown as {warning?:string}` + 注释。
  - `pi-session-lock/extensions/session-lock.ts:850` — overlay 的 `onSubmit(text, owner|null)`：调用前已挡掉 `owner?.pid == null`（`pi-session-follow/lib/overlay.js:140`）⇒ `as unknown as {pid:number}`，运行时语义不变。
  - `pi-agent-handoff/extensions/pi-agent-handoff.ts:305` — `notifySwitchBridge` 的 `kind: string` 改成 pi 的联合类型 `"warning"|"info"|"error"`（否则真 `ExtensionContext` 不可赋值）。
  - `pi-wechat-gateway/src/vendor-shims.d.ts:1`（新，41 行）— 上游只发 dist JS：`@tencent-weixin/.../api|messaging/send|auth/login-qr.js` 与 `qrcode-terminal` 的 6 处 TS7016，用 ambient `declare module` 收口（`as unknown as` 压不住 import 语句本身的 TS7016）。参数用 `never`/最小形状，返回体仍由 `assertSendResult()` 校验。
- `build.py:42` + `README.md`（重新生成）：见"边界"。

## 验收读数

- `npm run typecheck` → **rc=0**（30 条 error → 0；无 `as any`、未放宽 strict）。
- `bash .pi/plans/plugin-audit-20261207/gate.sh --lane types` → `pass=4 fail=0`，RC=0（T1/T2/T3 + 共享 S9）。
- `bash .pi/plans/plugin-audit-20261207/gate.sh --lane all` → **`SUMMARY pass=87 fail=0 skip=0`，RC=0**（跑前 G1/G7 因上面的 README 漂移红，修完复跑全绿）。
- 8 个 `tsc -p <pkg>/tsconfig.json` 逐个 OK；pi-file-write-guard 的 `check`（typecheck + 71 用例）PASS。
- 运行时没被碰：`pi-auto check`、`wechat check+smoke`、`context-meter check`、`web-search/session-lock/mailbox` 的 `import ok` 全过；各包测试读数与前序 lane 一致（auto 43、wechat 90/91、web-search 44、mailbox 49、lock/follow OK）。
- `package-lock.json` 前后 `cmp` 一致；`git diff --cached` 为空（没 add/commit/stash）。

## 未做与风险

- **tsc 靠 hoist**：根 `package.json` 没有 `typescript`/`@types/node` 的 devDependency，`npm run typecheck` 用的是
  `pi-file-write-guard` devDeps 提升上来的 `typescript@5.9.3` + `@types/node@24`。CI 里 `npm install` 同样会提升，能跑；
  但若哪天 write-guard 去掉 tsc 或 npm 改 hoisting 策略，根 typecheck 会 "tsc: not found"。**建议 gates lane/后续轮
  在根 package.json 加 `"devDependencies": {"typescript":"^5.7.0","@types/node":"^24.0.0"}`**（那要动 lock，不在本 lane）。
- `allowJs:true` 是全局折衷：它让 follow 的 `lib/*.js` 参与"被推断"（不进 `include`、不做 checkJs），代价是这些 JS 的形状是推断而非声明。
  真要更严，得给 follow 写 `.d.ts`（不在本轮范围）。
- `pi-wechat-gateway/src/vendor-shims.d.ts` 是对上游 `dist/**` 深引的手工声明：上游改导出名时**不会**被类型抓到，
  仍靠运行时的 `assertSendResult()`。升级 `@tencent-weixin/openclaw-weixin` 时要回来对齐。
- 每包 `typecheck` script 只是本地便利入口，CI 只跑根的（9 个 matrix 单元各跑一次全仓 typecheck，有冗余但符合任务要求）。
- 未做：write-guard 的 `vitest.config.ts` 已删（small lane），与类型面无关；TS 面未加 lint/`noUnusedLocals`（不在任务内）。
