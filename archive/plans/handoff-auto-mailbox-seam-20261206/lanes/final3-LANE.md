# final3-L1：第二/三批之间一批（wave-5 非产出方窄口径复核）

**VERDICT: APPROVE-WITH-NITS** — A–E 全 CLOSED；四道闸自跑全绿；阴性控制真红过。仅 4 条 P3（report-only，不阻塞）。

| 闸 | 逐字结果 |
|---|---|
| `gate.sh --lane all` | rc=0 · `== lane=all  PASS=22 FAIL=0 SKIP=0 ==`（A1a dirty=24 / A2 no-version-bump / S-auto-unit+shell+pack / S-handoff 3 项 / S-mailbox 3 项 全 PASS） |
| `node pi-mailbox/bin/contract-check.mjs` | rc=0 · `SUMMARY pass=17 fail=0`（C17 `stall-live=hit dead-dead=hit cross=clean`） |
| `bash pi-auto/test/lib.test.sh` ×5 | rc=0/0/0/0/0，末行均 `lib.sh gate: OK` |
| `node --test pi-auto/test/parity.test.mjs` | rc=0（9/9）；`REGISTERED.events` 的 `tool_execution_start` 紧随两行注释说明「2026-12-06 有意新增（stall 判据用活动写盘）」 |

| 条 | verdict | 证据 |
|---|---|---|
| A 跨午夜 | CLOSED | 5 处全部改成「先取一次再复用」：`lib.test.sh:170`(prefix_day)、`:181`(prefix_hm)、`:224/:231/:245`(改用 `:33` 的 `$today`)、`:285`(night_marker)、`:440`(trim_day)；全文 `grep date` 复查无「同一断言两次 `date +%F/%H:%M`」 |
| B 循环粗筛 | CLOSED | `lib.sh:214/226` 新增 `pi_ere_quote`+`pi_renew_candidates`（`grep -lzE` 同时要求 `"cwd":"<dir>"` 与 `"phase": *"renew"`，两种键序，超集过滤）；`pi_renew_pending:248` / `pi_renew_mark:264` / `pi_renew_stall_nudge:281` 三处都改成「粗筛 + 逐候选 jq」。判据逐字不变：`pi_renew_match:169` 的 shared jq 只是把 `renewFallbackAt` 子句原封移进 `dead` 支。回归：C17 + lib.test.sh（stall/dead/fail-at/pid 死）连跑 5 次绿。粗筛 superset 实测（临时目录 7 个状态文件：缩进/紧凑/键序反转/同文件含别的目录字符串/前缀同名目录/phase=idle）只漏 phase≠renew 的 |
| C 跨 swap 去抖 | CLOSED | 写盘 `stampLastHandoff:115` 只在「这次交接真的开始」处调用（`:349` tool 过闸后、`:420` command 过闸后），早退的拒绝路径一律不打点；`session_start:475` 读回；tool `:348` 与 command `:397` 都比 `lastHandoffClock():133`（内存与磁盘取 max）；回滚 `:432` 也回写磁盘。两个新用例经 `setupAfterHandoff()`→`loadExtension()`（`?agentDir=` 必得新实例）**且先不跑 session_start** 就断言被拒/放行 ⇒ 只可能是磁盘值生效 |
| D ts 级守卫 | CLOSED | `replacedAt` 只在 `index.ts:706`（`reason∈{new,fork}`）置位；守卫 `:596` 位于 claim 之后、`planDelivery`/`sendUserMessage` **之前**；只认 `from==="pi-auto" && kind==="handoff"`（`:265`）。requeue 用例 `session-replacement.test.mjs:165` 真按 `.delivering`→改名回 `.json`→下一次 drain（reason=resume，`dropStaleHandoffs` 必返 0）扣件，文件名口径已被排除 ⇒ 只可能是内容守卫 |
| E tool_execution_start | CLOSED | `pi-auto.ts:74` 只 `rt.touch(ctx)`（空 patch，`runtime.ts:494-513` 仅刷 `updatedAt`+派生 cwd/slug/sessionId）；用例断言 `updatedAt` 严格变新且 `keepAlive/rounds/phase/handoffStage` 不变；`lib.sh:33-38` 注释已写明「判据是最后一次活动写盘（含工具开始）」并保留长命令误判说明 |

阴性控制（/tmp 副本，仓内未动）：`pi-mailbox/index.ts:596` 的 `if (isHandoffFromBeforeReplacement(...))` 改成 `if (false)` ⇒ `session-replacement.test.mjs` 11 pass / **1 fail**，红在 `:175 assert.deepEqual(sent, [], "换会话之前的交接件不许投给新会话")`（actual 收到那条 handoff），还原后 12/12 pass。

发布面预检（放行）：`git status --porcelain -uall` 24 项全在 pi-auto / pi-agent-handoff / pi-mailbox + 本批 `.pi/plans/`（A1a 亦绿），无越界；`git diff -U0 -- '*/package.json'` **0 行**（无 version 变更）；三包 `npm pack --dry-run` rc=0/0/0；无 `.orig/.rej/.bak/*.tmp.*/*~` 之类临时件被误加（`pi-auto/logs/runner.log` 与旧批 `publish-batch.log` 均已被 .gitignore 覆盖）；`git diff --cached` 0 条。**可直接 `git add` + 按包拆 3 提交 → L0 bump → publish。**

新发现（均 P3，report-only）：
`P3 | pi-agent-handoff/extensions/pi-agent-handoff.ts:44,115 | last-handoff.json 按 agentDir（不分 cwd）⇒ 换到另一个项目后 15 s 内首次交接会被上一个项目的记录挡掉 | 需要跨项目时把 cwd 一并落盘并只比同 cwd 的记录`
`P3 | pi-auto/extensions/pi-auto.ts:74 | 每次工具调用都 readState 合并 + 整份写盘 + paintStatus，工具密集的会话写放大（长跑无上限）| 可加「距上次 touch <1 min 则跳过」的节流（不影响 stall 判据精度）`
`P3 | pi-mailbox/test/session-replacement.test.mjs:158 | requeue 是「写 .delivering 再改名」模拟出来的，`requeueClaimed()` 本身未被执行 | 直接调 requeueClaimed 一次（或对它加一条单测）可闭合这条模拟缝隙`
`P3 | pi-auto/test/lib.test.sh:108 | 剩下的跨分钟窗口在「测试取一次 vs lib 自己取一次」（`:108` hm_now 与 pi_plan_sched_due 内部 now），不改 lib 无法消除 | 与 next-LANE 自述一致，接受`
