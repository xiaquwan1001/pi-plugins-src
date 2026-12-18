# L1-fix2（lane lead）— final-LANE 的 1 P2 + 2 P3 收口

结论：3 条全部落地、4 个验收命令全绿；只动 pi-auto 本批允许文件，未 commit/push、未 bump 版本。

1. P2 idle 绕过 daemon 键合并：`runtime.ts` 抽出唯一写盘口径 `Runtime.saveState(next?)`（先 `readState(process.pid)` 合并 `renewFallbackAt/renewNudgeAt/renewNudgeFailAt` + 补 `procStart`，再 `writeState`），`touch()` 与 `idle.ts` 五处（arm/clear/reset/fire×2）全部改走它；`grep -rn "writeState(" pi-auto/src pi-auto/extensions | grep -v contract/paths.ts` 只剩 `runtime.ts:491` helper 内一处。验证：新用例「idle 到点写盘不抹 daemon 标记」走真 fireIdle（20ms idle 定时器，非 touch），断言三键仍在；新用例「写盘只剩一个口径」用 node 逐文件数 `writeState(`，断言仅 runtime.ts=1。
2. P3 回灌时间闸误杀：`AutoState` 加 `procStart?`（owner=扩展），`paths.ts` 新增 `procStartTime()` 读 `/proc/self/stat`（最后一个 `)` 后字段 index 19；`rehydrate()` 改进程身份闸——两者都有则必须相等，`disk.procStart` 缺失才回落 `REHYDRATE_MAX_AGE_MS` 兜底，注释同步。验证：新用例三分支——同 procStart + 2h 前 updatedAt ⇒ 仍回灌（renewDone 保留、audit resumed:true）；procStart 不同 ⇒ 不回灌；无 procStart + 2h ⇒ 不回灌。旧「新鲜度闸」用例改为 pid 复用口径（procStart 不同）。
3. P3 lib.test.sh 分钟边界竞态：`prefix_hm="$(date +%H:%M)"` 只取一次，sched add 与「每天 HH:MM」断言共用；同类先取时间再断言处 `prefix_day="$(date +%F)"` 一次取值复用。验证：连跑 3 次 rc=0（3.14s / 2.59s / 2.52s，均 `lib.sh gate: OK`）。

gate：`--lane auto` rc=0 `PASS=8 FAIL=0 SKIP=0`；`--lane all` rc=0 `PASS=22 FAIL=0 SKIP=0`；contract-check `SUMMARY pass=17 fail=0`（C16 仍 PASS）。
`git status --porcelain` 无越界（本批只改 paths.ts/runtime.ts/idle.ts/pi-auto.test.mjs/lib.test.sh/CHANGELOG.md），`git diff -- '*/package.json'` 0 行。
未处置：无（仅按工单 3 条；idle 的 5 处写盘点全部收敛到 saveState，无遗留直接 writeState）。
