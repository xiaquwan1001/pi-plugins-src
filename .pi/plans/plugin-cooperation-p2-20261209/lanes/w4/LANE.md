# lane w4 — 契约门 C20–C24 / contract 收窄 / 文档与生成物

## 改了什么
1. `pi-auto/src/contract.ts`：13 条 `export *` → 12 条显式 `export {…} from`（48 名 = test 47 ∪ contract-check 的 `autoRoot`）；C5/C6/C14/C16 仍绿。
2. `contract-check.mjs` +C20–C24（presence doc⊇code / core.mjs 导出快照 / MCP errorCode 对拍 / AutoState 18 字段快照 / mergeBatch 单点）；新增 `pi-mailbox/bin/core-exports.snapshot.txt`（57 名），`--update-snapshot` 是唯一写入口。
3. `pi-mailbox/package.json` 加 `"dependencies": {"pi-plugin-kit": "0.1.0"}`（自身 0.7.0 不 bump）；`audit-log.ts` reason 补 `brief-too-short`。
4. 文档：`pi-auto/README.md` 改为「driver 直调 evaluateNight/evaluateHandoff，注册表已删」；registry 六包补用例数、pi-mailbox 标兼容读侧 legacy-only；`python3 build.py` 重建 README/sessions。

## 门读数
- `gate.sh --lane w4` rc=0：`SUMMARY pass=9 fail=0 skip=0 fast=0 lane=w4`。
- `contract-check.mjs`：`SUMMARY pass=25 fail=0`（C20–C24 全 PASS）；`tsc --noEmit` rc=0；`build.py --check` 无漂移。
- 测试：auto 93 / mailbox 63（62+1 skip）/ handoff 81 / session-integrity 43 / reload-queue 18 / plugin-kit 23，全 fail=0。

## 阴性控制（改坏必红，已还原）
C20 去 `cwd` 的 ✅ ⇒ FAIL C20（24/1）；C21 快照删一行 ⇒ FAIL C21；C23 快照改 `idleDueAt` ⇒ FAIL C23；C24 wake.ts 塞 `for (…) if (m.dedupeKey)` ⇒ FAIL C24；还原 ⇒ 25/0。
## 被删导出名（65，逐条）
AutoState, BOOT_POINTER_DEFAULT_LINES, BOOT_POINTER_MAX_LINES, BRIEF_POINTER_CANDIDATES, BgJob, BootBriefInput, BootPointerContent, BootPointerSpec, DEAD_JOB_DIR_AGE_MS, DeliverAs, ErrorClass, ErrorNudgeMode, FactsExec, HANDOFF_COOLDOWN_MS, HANDOFF_REARM_DROP, HandoffMode, IDLE_NUDGE_BACKOFF, IDLE_NUDGE_MAX_DEFAULT, IdleHost, NUDGE_DELAYS, NightUnit, NudgeOptions, REHYDRATE_MAX_AGE_MS, ReminderAudit, ReminderHit, ReminderId, ReminderInput, ReminderOutcome, ReminderPatch, RenewFacts, RepoFacts, SendUserMessage, TimerEntry, WakeKind, WakeMessage, Waker, agentDir, armIdle, cancelNudge, clearIdle, createNightUnit, defaultFactsExec, fireIdle, handoffNotifyText, handoffNudgeText, idleNudgeText, nudgeMax, nudgeOnAbort, pidAlive, procStartTime, pruneDeadBgDirs, pruneDeadBgJobs, pruneDeadTimerFiles, readJson, readState, rehydrateState, removeState, repoFacts, resetIdleBudget, scheduleNudge, supersedePendingTimers, timersRoot, writeJsonAtomic, writeState, writeTimers
## 残留 / 待裁定
- 收窄严格按「当前消费面」：`createNightUnit`/`readState`/`writeState` 等不再从 `pi-auto/contract` 出去；仓内无旧 import，外部仓若有会断。
- `sessions.md` 由 build.py 按当前会话库重扫（快照，不参与 `--check`）。
