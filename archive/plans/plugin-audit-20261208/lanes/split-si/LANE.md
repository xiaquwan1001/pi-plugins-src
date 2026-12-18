# split-si（D5.3）—— pi-session-integrity core 拆分

## ① 边界
只改 `pi-session-integrity/**`：`core.mjs`(92 行) + 新增 `src/{paths,proc,claim,owner,inspect,salvage}.mjs` + 扩展/CLI 的 import + `package.json.files` + 2 条用例 + README/CHANGELOG。未 `git add/commit/stash`、未 bump version、未发布；未跑仓级全量测试；未碰别人的 lane 文件。`exports["./core"]`、57 个导出名、`CORE_API_VERSION=3`、所有日志/文案/命令语义均未变。

## ② 改动清单
- `core.mjs:29` 只留 `export const CORE_API_VERSION = 3`（**不是**为了绕过拆分：contract-check C4 与 `test/reload-cache` 都按本文件文本读它，那是契约锚点），`:31-110` 六组显式 `export {…} from "./src/*.mjs"`（显式名单 ⇒ 导出面不多不少，内部工具 readJson/writeJson 不外泄）。
- `src/paths.mjs`(156) 路径/开关/常量/小文件工具；`src/proc.mjs`(94) `procStartTime/pidAlive/openWriters`；`src/claim.mjs`(124) claim 心跳+`claimIsWriter`；`src/owner.mjs`(228) 主人指针+`electOwner`+`detectConflicts/describeOthers`（检测与权威指针同面，且避免 claim↔owner 循环 import）；`src/inspect.mjs`(251) inspect/audit/list/legacy；`src/salvage.mjs`(193) 冲突快照(gzip)+`salvageLine`+`repairTail`。
- `extensions/session-guard.ts:48,84-118` `/reload` 运行时副本从「单个 core.mjs」改成「整张图」：core.mjs 只是 re-export 面，只搬它会在 runtime 目录解析不到 `./src/*.mjs`。副本仍按内容命名 `runtime/core-<sha1>.mjs/`（目录名沿用旧形状，为的是让 reload-cache 的判据/过滤口径一字不改），hash 覆盖全图 ⇒ 改 `src/` 也换路径；写入顺序先 `src/` 后 `core.mjs`（core.mjs 在场 = 树完整）；清理仍是唯一一处 `fs.rmSync(path.join(dir, row.name)`。
- `bin/pi-session-integrity.mjs:20-25` 改 import 职责模块（CLI 不再走 re-export 面），导出名逐条不变。
- `package.json:36` `files` 加 `"src"`（否则发布包缺实现）。
- 用例：`test/owner.test.mjs:40-47` 文本断言 → 命名空间断言（supervisor 裁定 A：`typeof mod[name]==="function"` + `mod.CORE_API_VERSION===3`；理由注释在 `:41`）；`test/reload-cache.test.mjs:103` 仅加一行夹具（临时包树 `cpSync src/`），**断言与过滤口径未改**。
- `README.md:108` 新增「liveness 只有一份」：`owners/` 是唯一真源，`claims/` 是 0.4→0.5 迁移期双轨并给退役条件（0.3.0/0.4 进程 `pidAlive` 全假后删读侧），`pi-mailbox` 的 `presence/` 属另一个包、不互相替代；`:167` 运行时副本；`:174` 冻结面写明 core 只 re-export。`CHANGELOG.md` Unreleased 记三条。

## ③ 验收读数
- `bash .pi/plans/plugin-audit-20261208/gate.sh --lane split-si` → **RC=0**：`PASS A:si core 变薄 / PASS A:si 导出面不变 / PASS test:pi-session-integrity ℹ tests 34 ℹ pass 34 ℹ fail 0`，`SUMMARY pass=3 fail=0 skip=0`。
- `npm test -w pi-session-integrity` → rc=0，34/34。`npm run check` → `import ok, default = function`；`npm run typecheck` → 无输出。`import('pi-session-integrity/core')` → 57 exports、`CORE_API_VERSION 3`；`node pi-session-integrity/bin/pi-session-integrity.mjs claims|status|scan` 输出形状与退出码不变。
- 导出面逐条对比 HEAD：脚本取 `git show HEAD:…/core.mjs` 的 `export (const|function)` 名集与新命名空间比对 → `HEAD exports 57 / now 57 / missing [] / added [] / identical: true`。
- **阴性控制**（均现场「改坏→红→还原→绿」）：
  1. 删 `core.mjs` 里 `releaseOwner` 的 re-export → `npm test` **rc=1**（红在 `test/owner.test.mjs:18` 静态 import 链接：`does not provide an export named 'releaseOwner'`）；还原 → rc=0、34/34。
  2. 把 `src/owner.mjs:97` 的 `releaseOwner` 改成非函数 → `npm test` **rc=1**（红在新判据 `test/owner.test.mjs:46`：`应导出可调用的 releaseOwner`）；还原 → rc=0、34/34。
  3. `core.mjs` 追加 120 行 → `gate --lane split-si --fast` **rc=1**（`FAIL A:si core 变薄`，212 行）；还原（92 行）→ **rc=0**。
  4. 取消运行时副本的内容寻址（`const hash = "constant"`）→ `npm test` **rc=1**（红在 `test/reload-cache.test.mjs:125`，reload 后仍读到旧 core）；还原 → rc=0、34/34；再跑 gate → **rc=0**。

## ④ 跨 lane / 风险
- 跨 lane：`node pi-mailbox/bin/contract-check.mjs` 现为 `pass=18 fail=1`，唯一红项 `C15 brief 32 KiB 上限同源`（`pi-agent-handoff` 未见 `MAX_BRIEF_BYTES`）—— 属 `split-handoff`/`kit` lane 在途，与本 lane 无关；C4（core.mjs 冻结面）仍 PASS。
- 风险：运行时副本从「一个文件」变成「一棵目录」（`runtime/core-<sha1>.mjs/{core.mjs,src/}`），已加载进程无影响，下次 `/reload` 时首次重建一次；旧 5 份内的单文件副本会被新清理逻辑当 `core-*` 条目一并清掉（只删自己的运行时缓存，不动用户数据）。
- 未做：不 bump version、未改 `claims`/`owners` 双轨本身、未改 `pi-mailbox/src/contract.mjs`。
