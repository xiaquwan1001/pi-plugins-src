# L3-review（只读复核，非产出方）— handoff × pi-auto × mailbox 衔接整改

VERDICT: APPROVE-WITH-NITS

## gate 退出码（我自己重跑，日志 /tmp/rv-*.log、/tmp/seam-gate-*.log）

| 命令 | rc | 行 | 备注 |
|---|---|---|---|
| `--lane auto` | 0 | `PASS=8 FAIL=0 SKIP=0` | A1b=INFO（兄弟 lane 并发 9 文件，正常态） |
| `--lane handoff` | 0 | `PASS=8 FAIL=0 SKIP=0` | A1b=INFO（12 文件） |
| `--lane mailbox` | 0 | `PASS=7 FAIL=0 SKIP=0` | A1b=INFO（13 文件）；contract-check `SUMMARY pass=13 fail=0` |
| `--lane seam` | 0 | `PASS=6 FAIL=0 SKIP=0` | 首次跑到时 L1-seam 还在写：`FAIL T-seam-2 / FAIL S-seam-e2e`（在飞，不归本复核判） |
| `--lane all` | 0 | `PASS=22 FAIL=0 SKIP=0` | 首次（wave-2 未落地）rc=1，只剩 `FAIL T-seam-1/T-seam-2`；落地后 rc=0 |
| `--fast`（auto/handoff/mailbox/seam/all） | 0 | 5/4/13 pass, `SKIP=2` | `SKIP S tests` 是 `--fast` 自带的，不是 mask |

## Correct（有证据的好东西）

- C16 保留/重置清单与 PLAN 逐字段一致：`runtime.ts:431-446` 保留 keepAlive/renewCount/renewDate/renewDone/lastRenewAt/idleNudges/idleDate/handoffStage/handoffPercent/handoffReminders/lastHandoffAt，重置 rounds/outcome/phase/lastNudgeAt/idleDueAt/contextPercentMax/startedAt/sessionId；`AutoState`（`contract/paths.ts:15-45`）每个字段都有归属，无漏项。
- C16 测试是真「重新实例化」不是纯函数：`test/pi-auto.test.mjs:1447+`（复用同一状态根、预写状态、第二次 boot）。
- `boot: isBootSession()` 不会误判手开会话：markers 只由 `pi-auto/agent-wrapper.sh:20-25` 注入（`lib.sh:727,730` 用它起 tmux），手开终端没有它们；同一进程内 env 恒定，覆盖只可能纠正磁盘旧值。
- C17 两支都真能被触发且由 `sync` 调：`pi-auto:262` 在 `ensure_one` 之前调 `pi_renew_stall_nudge`。我自造状态实测（活 `sleep 300` pid + 30min 旧 `updatedAt`）：stall rc=0、dead 支在同一文件 rc=1、`STALL_MIN=0` rc=1、`updatedAt` 新鲜 rc=1、已打 `renewNudgeAt` rc=1、pid 死后 stall rc=1 / dead rc=0、`STALL_MIN=abc` 回落 10。dead 支 `renewFallbackAt` 与 stall 的 `renewNudgeAt` 互不写、按 pid 死活天然互斥（`lib.sh:175-193`）。
- 双派：`replay = Boolean(pending) && !typed`（`pi-agent-handoff.ts:341-343`）不能被 typed 文本绕过，有专测 `test/handoff.test.mjs:188`（pending 在时 typed 被拒、无参重放只换一次）；`usedThisRun` 在 readiness 之后才置位，被拦的尝试不吞预算（`handoff.test.mjs:562-576` 断言）。
- mailbox 第 7 条只扣 `from==="pi-auto" && kind==="handoff"`，`timer/bg/null/resume/非 pi-auto` 全不动（`index.ts:222-251`，7 条专测）；`contract.md` 只加 §2.7 + 变更记录，mailboxRoot 口径与 5 写方未动（PLAN「不改动声明」守住）。
- 与背景表 P2-4 描述一致：读者侧在 `drainInbox()` 之前扣件（`index.ts:661` 早于 `:677`）。

## Findings

- P2 | `pi-auto/lib.sh:247` + `pi-auto/src/session/runtime.ts:467` | daemon 写的 `renewNudgeAt` 在扩展侧活不下来：`touch()` 整份重写内存态，而 `rehydrate` 只在 `session_start`（`extensions/pi-auto.ts:73`）跑一次 ⇒ README/CHANGELOG 的「同一份状态只递一次」只在 nudge 被彻底忽略时成立，被唤醒后又停住会再收一条（每 ≥10min 一条）。建议：扩展写盘前合并磁盘上的 daemon 键，或 nudge 标记存旁路文件。
- P2 | `pi-auto/src/session/runtime.ts:431` | 回灌只认 `pid+cwd`：`pi_cleanup` 把死会话状态留 1 天（`lib.sh:941`），pid 被复用且同 cwd 时会把外人的 renewCount/idleNudges/handoffStage/lastHandoffAt 灌进新会话（handoffStage≥1 + 冷却 ⇒ 交接提醒被压住，与 P1-1 同类症状）。建议：加新鲜度/身份闸（`updatedAt` 距今超 N 分钟、或身份字段不一致就不回灌）。
- P2 | `pi-auto/extensions/pi-auto.ts:128` + `pi-auto/CHANGELOG.md:14` | 实测：真 `off`（内存 keepAlive=false）→ `session_shutdown(reason=new)` 删状态文件 → 下次 `/new` 回灌为 null、keepAlive 取 `initialKeepAlive()`（默认 `defaultOn:true`）= 又 true。不是本批引入的回归，但注释/CHANGELOG 把 keepAlive 列进「保留」是口径误导。建议：注释与 CHANGELOG 补一句「真 off 会删状态文件，keepAlive 由 initialKeepAlive 重算」。
- P3 | `pi-mailbox/index.ts:220` | 只扣 `*.json`：`.json.delivering`（认领方死了，`:420` 十分钟后放回 `.json`）漏扣 ⇒ 那条旧 handoff 仍会投给新会话。建议：同时匹配 `.json.delivering`。
- P3 | `pi-auto/lib.sh:189` | stall 只看 `updatedAt`：`phase=renew` 之后紧接着一个 >10min 的长工具调用（无 turn_end/touch）会被误判「交棒没发生」，发一条错 nudge。建议：判据或文案容纳这一支。
- P3 | `pi-auto/lib.sh:246` | `pi_mailbox_send` 失败（无 mailbox-send / 名册无在线会话）⇒ `return 1` 且不打标记 ⇒ 每 tick 重试 + 每 tick 一行 ALERT，无上限。建议：失败也记 `renewNudgeFailAt` 做退避。
- P3 | `pi-auto/lib.sh:238-242` | stall 支每 tick 对「每个 enabled 项目 × 每个 `session-*.json`」spawn jq（实测 5 项目×30 文件／150 次 ≈ 0.8s/tick），比 dead 支（只在无活会话时）贵。建议：先按 cwd 粗筛再上 jq。
- P3 | CHANGELOG 口径三种 | `pi-agent-handoff/CHANGELOG.md:3` 用 `## Unreleased`；`pi-auto/CHANGELOG.md:3` 把新条目塞进已有的 `## 0.11.6 — 2026-12-06`；`pi-mailbox/CHANGELOG.md` 没为本批（读方语义 7 / C14–C17）加条目。建议：统一一种（不许 bump 版本 ⇒ 一律 Unreleased 或一律当天版本段）。

## 判据自证（在 `git worktree add --detach /tmp/rv-l3review HEAD` + `git apply /tmp/w1.patch` 的临时副本里改，仓内未动）

1. pi-auto 回灌：改坏 `pi-auto/src/session/runtime.ts:437`（`rounds: 0,` 后插 `renewDone: [],`）⇒ 红 `✖ 换会话回灌：同 pid+同 cwd 重新实例化…`，断言 `AssertionError:「已完成（不要重做）」清单要带到新会话 actual: [] expected: ["完成批次一…","完成批次二"]`；还原后 2 pass。
2. mailbox 读方语义 7：改坏 `pi-mailbox/index.ts:233`（删掉 `|| message?.kind !== "handoff"`）⇒ 红 2 条：`reason=new…` 断言「只有 timer 该进上下文 actual: []」与 `kind=null… actual: []`；还原后 7 pass。

## 越界结论

`git status --porcelain` 20 条逐条归 lane：auto 8 / handoff 5 / mailbox 3（含未跟踪 `pi-mailbox/test/session-replacement.test.mjs`），`.pi/plans/handoff-auto-mailbox-seam-20261206/`（L0 工单）与 `pi-mailbox/bin/contract-check.mjs`、`pi-mailbox/test/handoff-seam.test.mjs`（L1-seam，不归本复核判）——**无越界**：A2 无版本 bump、无其它包改动、未动 `~/.pi/agent/settings.json` 与真实 state（测试全走 mkdtemp/临时 HOME），diff 抽样无夹带无关改动（我通读 16 个已改文件全文，与 PLAN 各 lane 验收条目一一对应）。
