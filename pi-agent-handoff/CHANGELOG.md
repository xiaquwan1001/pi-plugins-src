# Changelog

## 0.3.0 — 2026-12-06

- Fix (unattended gate covers pi-auto's own path): the `pi-subagents` patch precondition was keyed only on
  `PI_AUTO_HANDOFF=auto`, but `auto_switch handoff` swaps an unattended session without setting it. New
  exported `isBootSession()` (same boot markers as `pi-auto/src/contract/paths.ts`: `PI_AUTO_SESSION_ID`,
  `PI_BOOT_SESSION_ID`, `PI_RUN_DIR`, `PI_GUARD_DIR`) widens the gate to `inAutoMode() || isBootSession()`
  for the tool, the `/handoff-new` command and the `session_start` warning, so an unpatched boot session
  refuses with the reason instead of hanging on the guard's TUI select.
- Fix (the command channel gets the tool's gates): `/handoff-new` now enforces `MAX_BRIEF_BYTES` (32 KiB,
  tells the caller to write the long part to a file and reference its path) and the 15 s debounce. Two
  dispatchers (the model plus pi-auto) used to swap the session twice in a row; the dispatch that replays
  the tool's recorded attempt still goes through, since its clock was stamped by that same attempt.
- `LOOP_HINT` corrected: disk-backed timers and background commands (`pi-auto` `auto_timer` / `auto_bg`)
  live in the process under the same pid and keep waking the replacement session; only foreground commands
  and subagent bindings end with the previous session.
- Fix (the 15 s debounce survives a session swap): the clock was module state only, and a swap reloads the
  extension instance, so a freshly created session could hand off again immediately (ping-pong). The moment a
  handoff really starts is now persisted to `<agentDir>/state/agent-handoff/last-handoff.json`
  (`{at, fromPid, sessionId}`; a failed write never blocks a handoff), `session_start` reads it back as the
  initial `lastHandoffAt`, and both the tool and `/handoff-new` compare against the newer of the in-memory and
  on-disk value. A cancelled or failing swap rolls the file back too, so the documented immediate retry still
  works.
- Fix (the debounce is per project, not per agentDir): `last-handoff.json` now records `cwd` too
  (`{at, fromPid, sessionId, cwd}`) and both channels only honour a record whose `cwd` equals the current
  session's `cwd` (a record without `cwd` still counts globally). One `agentDir` serves every project, so the
  first handoff in project B used to be refused for 15 s by project A's record. A different project's record
  is left in the file; the rollback path writes/deletes only this project's record.
- Tests: a pre-written `cwd=/tmp/proj-A` record stamped now lets a `/tmp/proj-B` session through on both
  channels, still refuses `/tmp/proj-A`, and a same-cwd `now-16s` record is out of the window (both channels).
- Tests: boot-marked session refuses on both channels with `PI_AUTO_HANDOFF` unset, the `session_start`
  warning uses the boot criterion, the command channel rejects an oversized brief, and two `/handoff-new`
  dispatches (or a typed one while the tool's attempt is pending) swap exactly once.

## 0.2.1 — 2026-12-06

- Fix (a vetoed swap is retryable): when `ctx.newSession()` returns `{cancelled:true}` or throws, the command
  now restores the pending brief, this run's one-handoff budget and the 15 s debounce clock before it notifies,
  so the brief the tool already recorded can be replayed at once (`/handoff-new`, or `session_handoff` again).
  Before, the brief only sat under `state/agent-handoff/briefs/`, `usedThisRun` stayed `true` and every retry
  was answered with "a handoff already happened in this run" (or "less than 15s since the last handoff") — an
  unattended run stalls silently with the work lost. The debounce baseline is the timestamp the tool stamped
  when the brief was recorded, not the swap time, so a successful swap keeps the usual one-per-run budget and
  the 15 s window; the error path rolls back and re-throws instead of swallowing.
- Tests: cancelled-switch retry through the tool and through a bare `/handoff-new`, the throwing branch, and the
  negative controls (a successful swap still refuses a second handoff and still enforces the 15 s debounce).

## 0.2.0 — 2026-12-05

- Fix (loud failure): `PI_AUTO_HANDOFF=auto` (unattended) now treats "the `pi-subagents` patch is in
  place" as a hard precondition instead of a session-start warning. New exported
  `handoffAutoReadiness(patchState)` (`absent`/`unpatched` → `{ok:false, reason}`, `patched` → `{ok:true}`)
  drives both entry points: the `session_handoff` tool returns `isError` with the reason (and leaves the
  one-handoff-per-run budget untouched, so the caller can fall back to `remind`), and `/handoff-new`
  notifies the reason and never swaps the session.
- `npm run validate` now runs `bin/pi-agent-handoff-patch --check || [ $? -eq 2 ]`: rc=1 (installed but
  unpatched) fails the gate, rc=2 (pi-subagents not installed) is allowed.
- `pi-agent-handoff-patch --revert` records the bundle file set at patch time and verifies it after
  restoring; a chunk left over from another version exits 4 with the file names to remove.

## 0.1.1

- Fix (bridge): `pi-agent-handoff-patch` no longer turns a dismissed `pi-subagents` prompt into an answer.
  `ui.select` resolves `undefined` for Escape/ctrl+c *and* for its countdown, so an expiry is now only
  honoured when the configured deadline actually passed (250 ms slack); a dismissal before it cancels the
  switch, as the unpatched build does. The built-in RPC one-minute bound keeps cancelling too — only an
  operator-set `switchPromptTimeoutMs` answers. Same fix as nicobailon/pi-subagents#3383 review finding.
- Adds patcher tests: applies to the guard's bundle layout, idempotent, `--check` fails when unpatched,
  `--revert` restores byte-identical content, and a changed upstream layout reports `anchor-mismatch`
  instead of writing a half patch.

## 0.1.0

- Initial release: `session_handoff` tool plus `/handoff-new` command. The agent writes a
  self-contained brief, the run ends, a `/new`-equivalent session starts with `parentSession` lineage,
  and the brief is sent there as its first message so work continues unattended.
- `agent-handoff` skill for discovery and brief-writing guidance.
- `pi-agent-handoff-patch`: idempotent bridge that teaches the installed `pi-subagents` session-switch
  guard to honor `PI_SUBAGENTS_SWITCH_*`, so an unattended handoff no longer blocks on its TUI select
  (`--check` / `--revert` supported; backups under `state/agent-handoff/pi-subagents-backup/`).
- Config file `agent-handoff.json` (`switchPolicy`, `switchPromptTimeoutMs`, `switchTimeoutAnswer`,
  `minBriefChars`), mirrored into the environment on load and on every `session_start`.
- Upstream proposal for the same knob: nicobailon/pi-subagents#3382 (issue) and #3383 (PR, config
  `sessionSwitch.policy` / `promptTimeoutMs` / `timeoutAnswer`). The bundled patcher stays until that
  lands, then `sessionSwitch.policy: "take"` replaces it.
- Guards: TUI-only, one handoff per run, 15 s debounce, brief 40 chars – 32 KiB, subagent children
  excluded, and a session-start warning when the `pi-subagents` patch is missing.
