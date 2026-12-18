# LANE small — context-meter / pi-file-write-guard / pi-auto（wave1）

## ① 边界

只改 `context-meter/**`、`pi-file-write-guard/**`、`pi-auto/**`；未 `git add/commit/stash`、未 `npm install`、未跑仓级全量测试、
未碰根 `package.json`/lock/`.github`/`README.md`/`registry.tsv`、未 bump version 未发布；未改 pi-mailbox/follow/lock 任何文件
（只读过 `pi-mailbox/index.ts:304-322` 的 `logLine` 作对照）。

## ② 改动清单

**§2.7 context-meter 文案中性化 + `PI_CONTEXT_READOUT_ADVICE`**
- `extensions/pi-context-readout.ts:23` 阈值注释去条款号、`:32` `MEANING` 三档中性（40 准备交接/60 优先收口/80 立即收口或交接）、`:123` `verdict` 去「按规则 23」。
- 同文件 `:39` `ADVICE_ENV`、`:44` `Advice`、`:50` `parseAdvice`（`off`/`0`/`false`/`no` 关；JSON 逐档覆盖；坏 JSON 退回默认）、`:183` `options.advice`、`:200` 读 env、`:259` off 时 `checkAndInject` 直接返回（工具/`/context`/状态条照旧）。
- `README.md:37,50-75,96` 写清三段语义 + 开关/覆盖表；`test/harness.mjs:8,56` 可传 options；`test/context-readout.test.mjs:26`（不含规则号）、`:242-286`（parseAdvice 四输入 / off 不注入 / JSON 覆盖 / options 优先）。测试 17→22。

**§3.4 write-guard legacy 键标注 + 一次性提示（行为不变）**
- `src/config.ts:17-30` 三键 `@deprecated since 0.3.4`、`:76` `DEPRECATED_CONFIG_KEYS`、`:85` `deprecatedConfigKeysIn`、`:230` `readRawConfig`（`:249` 被 `loadConfig` 复用）。
- `extensions/write-guard.ts:62` 进程级 flag、`:156-176` `warnDeprecatedConfig`（`ctx.ui.notify` 一次 + diag，无 UI 静默）、`:179` 在 `rebuild()` 调。
- `README.md:95-110`、`README.zh-CN.md:64-76` 标 deprecated 并给替代键；新用例在 `test/config.test.ts`、`test/guard.test.ts`。

**§2.11a write-guard vitest → node:test（8 文件 1:1，零删减）**
- `expect`→`assert`、`vi.spyOn`→`mock.method`、`vi.useFakeTimers/setSystemTime`→`mock.timers.enable/setTime`、`toMatchObject({block:true})`→`guard.test.ts:26` 的 `blocked()`。原 68 例全在（现 71）。
- `package.json`：删 `vitest` devDep、`test`=`node --test 'test/*.test.ts'`、`check`=`typecheck && test`；删 `vitest.config.ts`。
- 为适配 Node strip-only，去掉两处参数属性（行为不变）：`src/config.ts:203`、`src/readstate.ts:147`。

**§3.1 pi-auto 清孤儿 bg**：`src/units/bg/store.ts:65` `DEAD_JOB_DIR_AGE_MS`、`:81` `pruneDeadBgJobs`（`pid≤1` 或 pid 已死→删条目）、`:121` `pruneDeadBgDirs`（无任何索引引用且超 1 天才删 `bg/<id>/`）、`readJobs` 拆出 `readRawJobs`（`:31,:40`）；`units/bg/index.ts:15,23,228` `BgUnit.prune()`；`extensions/pi-auto.ts:84-87` `session_start` 调用并记 `bg-prune`。用例在 `test/pi-auto.test.mjs`。

**§3.3 pi-auto audit.log 轮转**：`src/kit/paths.ts:64-84` 超 2 MiB 先 `rename` 成 `audit.log.1`；注释写明与 mailbox `logLine` 同式但**不互相依赖**。用例含「没超阈值不轮转」阴性对照。测试 40→42。

**§2.8 元数据 + CHANGELOG Unreleased**：三个 `package.json` 的 `repository` 改 `git+https://github.com/xiaquwan1001/pi-plugins.git` + `directory`（context-meter 目录名，包名仍 `pi-context-readout`）、`homepage`/`bugs` 指向 monorepo、补 `exports`（`.`→扩展入口；pi-auto 另 `./contract`→`src/contract.ts`；均含 `./package.json`）；三个 `CHANGELOG.md` 各加 `## Unreleased`。

## ③ 验收读数

```
$ bash .pi/plans/plugin-audit-20261207/gate.sh --lane small        → rc=0
PASS C1-context无规则号 / C2-context可配置 / C3-guard-legacy已标注 / C4-auto清孤儿bg / C5-auto-audit轮转
PASS run:pi-file-write-guard:check  ℹ tests 71
PASS test:context-meter  ℹ tests 22 pass 22 fail 0
PASS test:pi-auto        ℹ tests 42 pass 42 fail 0
PASS pack:pi-auto        total files: 22
SUMMARY pass=9 fail=0 skip=0 lane=small
$ npm run check -w pi-file-write-guard → tsc --noEmit 绿 + 71/71 pass
$ npm pack --dry-run -w pi-auto → 22 files（context-meter 5 / write-guard 13 亦过）
$ node pi-mailbox/bin/contract-check.mjs → C8 pi-auto 分层 PASS、C13 write-guard PASS
$ bash .pi/plans/monorepo-20261206/gate.sh --fast → 26 pass / 4 fail（4 条均非本 lane，见④）
```

## ④ 未做 / 风险 / 跨 lane

- **lock 未同步（→ gates）**：删了 `vitest` devDep 但按纪律不跑 `npm install`，`package-lock.json` 仍记 vitest ⇒ `--lane gates` 的 G6 会红，需 gates lane 最后 `npm install --package-lock-only`。
- **`pi-file-write-guard/node_modules` 仍在（→ gates §3.5）**：G5 要求该目录不存在，属别人的清理项，本 lane 不动。
- **monorepo 门 4 条 FAIL 均非本 lane**：`A:blob:pi-mailbox`、`A:blob:pi-auto`、`A:files:pi-auto`（比的是 `git show HEAD:package.json` 与归档快照，只看已提交状态；pi-auto 的 `files` 差异是 2.0 重写遗留）、`D:clean`（本 wave 未提交，L0 提交后消失）。我改了 pi-auto/write-guard 的 `package.json` ⇒ L0 提交后需 gates lane 更新归档快照。
- **`exports` 影响面**：按包名深引 `pi-file-write-guard/src/*` 会被 Node 拒绝；唯一此类引用 `pi-mailbox/bin/contract-check.mjs:498` 走 `path.join(ROOT,…)` 直接文件路径，不受影响（C13 仍 PASS）。
- **未验证（无宿主）**：一次性 deprecated 提示、`PI_CONTEXT_READOUT_ADVICE` 在真实 pi 进程里的注入只过 fake host，本 lane 不起 pi 会话。
- 未做：`docs/` 截图里「44 条用例」等历史说明未改（非机读断言）。
