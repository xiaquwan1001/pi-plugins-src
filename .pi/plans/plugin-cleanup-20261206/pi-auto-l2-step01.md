# pi-auto L2 step 0-1：state.ts 切到 src/contract/ + parity 门

日期 2026-12-06 · 仓库 `~/pi-plugins/pi-auto` · 基线 `3e58eec`（v0.11.5）· 零契约变更（纯移动 + 重导出）

## 新文件（1392 行）+ barrel 26 行 = 1418（原 1302；+116 全是新头部注释/import/barrel）

paths 142（根/slug/session-<pid>.json/audit/进程身份，叶子不 import 兄弟）· config 154（config.json 首装、initialKeepAlive、service 探针+首访提醒、NUDGE 策略）· plan 376（plan.json v2 读写/锁/version>2 拒写、parseWhen/localIso、scheduleSlackMin/describeSchedule、todayHash/checkTodayWrite）· retired 84（retiredFile/jobFingerprint/retiredToday/retire/unretire）· timers 155（timers*/read+writeTimers/pruneDeadTimerFiles/supersede/parseAfter/TIMER_STALE_MS）· bg 59 · mailbox 128（mailboxRoot/enqueue/purge）· handoff-text 294（交接线/idle/交棒 判据与文案、renewBrief/mechanicalBrief/shellQuote）；`src/state.ts` = 8 条 `export *` 的 barrel，85 个运行时导出逐个同名同值。
依赖单向：paths ← {config, plan, timers, bg, mailbox}；plan ← retired；timers ← handoff-text，无环。

## 两个 commit

- `7694a64` refactor(src): state.ts 按语义切成 src/contract/ 8 个文件，barrel 导出面逐字不变（该 commit 单独 `npm test` 也绿：64 tests / 63 pass / 1 skip=既有的 pi-mailbox 读脚本缺失 skip）
- `bd576ba` test(parity): 对拍改从 src/contract/* 直接 import，并加一条入口 re-export 门

## Gate（HEAD `bd576ba` 实跑）

- `npm run validate` **rc=0**：`tests 65 / pass 65 / fail 0`；`lib.sh gate: OK`；`schedule gate: OK`；`import ok, default = function`；`pack --dry-run` 33 files / 155.0 kB（8 个 contract 文件已在包内）
- `node --test test/parity.test.mjs` **rc=0**，8/8 绿（原 7 + 新门 1）
- 新门：state.ts 导出集合必须 == 8 个契约文件的并集（多/漏/ESM 重名静默丢弃都红）+ 扩展入口是同一引用 + default 仍是插件工厂。反向验过两种破坏：删 `bg.ts` 的 `export function writeJobs` → 红；给 state.ts 加 `STRAY_SYMBOL` → 红
- `git diff 3e58eec..bd576ba`：`extensions/pi-auto.ts` / `lib.sh` / `pi-auto` **零改动**，改动仅 9 个 src 文件 + test/parity.test.mjs

## 遗留

- 原 state.ts 的 `import { execFileSync, spawn }` 里 `spawn` 是未使用死 import，随切分消失（无行为影响）。
- step 2-6 未做：`createRuntime` 闭包、工具体外移 `src/session/*`、L3 宿主拆包、删 shim、归档 reports。
- 既有不一致仍在（本次未碰）：bash `pi_plan_apply` 无 version>2 拒写门；`SCOPE.md` 行号锚点过期、写「4 个钩子」实为 5。
- 未 push / 未 publish / 未改 plan.json schema；回滚 `git revert bd576ba 7694a64`（纯移动，无迁移）。
