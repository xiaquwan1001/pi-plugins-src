# l12 — pi-agent-handoff 取消/失败也回滚 debounce 时钟（REVIEW p2-2）
**修了什么**：`extensions/pi-agent-handoff.ts` 的 `rollback()` 只恢复 `pending`/`usedThisRun`，漏了 `lastHandoffAt` ⇒ 取消后立即重试被 15 s debounce 拦成「Less than 15s since the last handoff」，与 notify「可重试」矛盾。现把基线挂在 attempt 上（`Pending.debounceBefore` 在 tool 记 brief 前快照），命令进 `newSession` 前取 `previousLastHandoffAt = attempt?.debounceBefore ?? lastHandoffAt`，取消/异常一并回滚；成功路径不 rollback，时间戳仍是交换时刻（debounce 语义不变）。两条 notify 文案同步写明「debounce clock 也恢复，可立即重试」。
**用例**（`test/handoff.test.mjs`）：① 新增「取消后 tool 立即重试被接受」；② 新增阴性对照「成功交换后重开 budget 仍在 15 s 内被拦」；原取消用例拆出「restored 快照含 goal，裸 /handoff-new 可重放」；“失败交换”用例改为断言重试直接成功。
**改坏实测**：a) 删 `lastHandoffAt = previousLastHandoffAt;` ⇒ ①与「失败交换」共 2 条红，阴性对照仍绿；b) debounce 判据改 `if (false && …)` 关掉 ⇒ ②与 2 条既有 debounce 用例红。两次均从 /tmp 备份还原后复跑全绿。
**gate**：`timeout -k 5 600 npm run validate` exit 0（29/29 tests + patch --check + pack 7 文件）；`gate.sh --lane l12` exit 0（pass=2 fail=0 skip=1，tests 无命令走 SKIP）；回归 `--lane l2` exit 0（pass=3）。测试尾巴 3 行：
```
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 322.419724
```
**commit**：`6ddb90b fix(l12): rollback 也恢复 lastHandoffAt，取消/失败后可立即重试`（2 文件，ahead=2，porcelain 空）
**未决项**：① 只回滚「取消/异常」；`withSession` 内 kickoff 发送失败但交换已成功的情形不变（另一议题）；② 未改版本号/CHANGELOG，未发版（PLAN 由 L0 收口）。
