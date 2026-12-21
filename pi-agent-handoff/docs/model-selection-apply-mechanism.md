# Apply-mechanism decision memo — ticket 01 (model-selection spec)

- **Date**: 2026-12-21 (spike run) / memo finalized on ticket 01 branch
- **Decides**: spec §6.2 open question (amendment 2026-12, review item 5): where the
  replacement session's model/thinking target gets applied — inside the old instance's
  `withSession` callback (spec's "primary") or on the replacement instance at
  `session_start` (spec's "fallback").
- **Method**: empirical TUI probe against real `pi` 1.10.0 + source verification in
  `node_modules/@earendil-works/pi-coding-agent/dist/` and `@earendil-works/pi-ai/dist/`.
  Probe harness is throwaway, quarantined under `<worktree>/.scratch-spike/` (never
  committed): `probe-extension.ts` logs JSON lines for both mechanisms,
  `run-spike.exp` drives the TUI via expect/PTY, `probe.log` +
  `evidence-print-run1.log` + `evidence-tui-deepseek-pro-session.jsonl` are the captured
  evidence.

## Verdict

**The fallback mechanism is the only working one; the spec's "primary" is dead on
arrival.** Implementation applies the target on the **replacement instance inside its
`session_start` (reason `"new"`) handler**, using that instance's freshly-loaded
`ExtensionAPI`. **Kickoff injection stays inside `withSession` (old side) with no
deferral**: source verification shows the replacement's `session_start` handlers are
fully awaited *before* the `withSession` callback is invoked, so injection naturally
follows a completed apply (see "Ordering guarantee"). The spec's observable invariant
("first turn on verified config; verification failure ⇒ kickoff never queued") is
preserved, with one coordination requirement for ticket 02 (see "Consequences").

## Evidence

### 1. Probe run (TUI mode; target `opencode-go/gemini-4-argon` from `deepseek-v4.1-flash`/high)

`probe.log` phases, in order (timestamps ms):

| ts | phase | observation |
|---|---|---|
| …640 | `command_start` | old session captured `pi`, resolved target via `modelRegistry.find` (`targetFound: true`) |
| …685 | `session_start` (reason `new`) | replacement-side handler fired; model still the old default at entry |
| …685 | `replacement_target_found` / `replacement_setModel` | `pi.setModel(target)` on the replacement's `pi` → **returned `true`** |
| …685 | `replacement_thinking_after_setModel` | read-back `"high"` — confirms `setModel` re-resolves thinking (spec §6.2 step 2 premise) |
| …685 | `replacement_setThinkingLevel("xhigh")` → `replacement_final_state` | **no throw**, final model = target, thinking = `"high"` (clamp; see below) |
| …686 | `with_session_enter` | `replacementCtx.model` **already shows the applied target** |
| …687 | `old_pi_getThinkingLevel` / `old_pi_setModel` / `old_pi_setThinkingLevel` | **all three threw**: "This extension ctx is stale after session replacement or reload. …" |
| …687 | `kickoff_injected` (46 bytes) / `newSession_returned` | `injectUserMessage(replacementCtx, …, {deliverAs:"steer"})` from inside `withSession` executed fine |

Print-mode follow-up run (`evidence-print-run1.log`): the injected kickoff turn
executed on the replacement and completed ("PROBE-OK") — injection shape from
`withSession` is sound.

### 2. Source: why the captured old `pi` throws (primary mechanism is dead)

- `AgentSessionRuntime.newSession` tears down the old session **before** creating the
  replacement (`dist/core/agent-session-runtime.js:163-190`): `teardownCurrent("new", …)`
  → `AgentSession.dispose()` → `this._extensionRunner.invalidate("This extension ctx is
  stale after session replacement or reload. …")` (`dist/core/agent-session.js:1098`).
- Every captured-context access goes through `assertActive()` guards
  (`dist/core/extensions/runner.js`), so any `pi.*` / old-ctx call after `newSession()`
  throws — exactly the probe's three `old_pi_*` entries. The old `ExtensionAPI` binds
  **neither** session anymore.

### 3. Source: ordering guarantee (structural, not incidental)

The replacement's `session_start` handlers are awaited to completion **before**
`withSession` runs. The await chain, all links verified in dist source:

1. `ctx.newSession(options)` (extension command ctx) → `newSessionHandler(options)`
   (`dist/core/extensions/runner.js:752-754`, bound at `:348`).
2. TUI host action → `runtimeHost.newSession(options)`
   (`dist/modes/interactive/interactive-mode.js:1646-1649`).
3. `AgentSessionRuntime.newSession` (`dist/core/agent-session-runtime.js:163-190`):
   teardown → `apply(await createRuntime({…, sessionStartEvent: {type:"session_start",
   reason:"new", previousSessionFile}}))` → `await this.finishSessionReplacement(options?.withSession)`.
4. `finishSessionReplacement` (`dist/core/agent-session-runtime.js:139-145`):
   **`await this.rebindSession(this.session)` first**, then
   `await withSession(this.session.createReplacedSessionContext())`.
5. `rebindSession` is bound by every host mode to rebind extensions:
   TUI `interactive-mode.js:462-463` → `rebindCurrentSession` (`:1763`) →
   `bindCurrentSessionExtensions` (`:1774`, `:1636`) → `await session.bindExtensions(...)`
   (`:1638`); print mode `dist/modes/print-mode.js:53`→`:73`; rpc mode
   `dist/modes/rpc/rpc-mode.js:230`→`:249` — same shape.
6. `AgentSession.bindExtensions` (`dist/core/agent-session.js:2795-2816`):
   `await this._extensionRunner.emit(this._sessionStartEvent)`, where
   `_sessionStartEvent` is the `session_start`/`reason:"new"` event from step 3
   (default at `:243`).
7. `ExtensionRunner.emit` awaits each handler sequentially: `await handler(event, ctx)`
   (`dist/core/extensions/runner.js:828-834`).

⇒ By the time `withSession` is invoked, **all** `session_start` handlers on the
replacement have completed — including any apply/verify work. The probe's observed
ordering (apply sequence at …685, `with_session_enter` at …686) is this guarantee
manifesting, not a race. A second probe run was skipped: the source proof is
deterministic and strictly stronger than one incidental observation.

### 4. SDK type surface (why only `session_start` can mutate)

`dist/core/extensions/types.d.ts`: `ReplacedSessionContext extends
ExtensionCommandContext extends ExtensionContext` (`:354`, `:311`, `:238`).
`ReplacedSessionContext` exposes `sendMessage`/`sendUserMessage`
(`agent-session.js:3753-3758`) plus inherited **observation-only** `model`,
`modelRegistry`, `scopedModels`, `thinkingLevel`, `ui`, `mode`, `sessionManager`,
`isIdle`. `setModel`/`getThinkingLevel`/`setThinkingLevel` exist only on
`ExtensionAPI` (`:1356`, `:1358`, `:1363`) — not on the replaced-session context.
The context getters are lazy live reads of the *new* runner
(`runner.js:627-668`: `model` → `getModel()`, `thinkingLevel` →
`runtime.getThinkingLevel()`), so `replacementCtx.model` /
`replacementCtx.thinkingLevel` inside `withSession` reflect post-apply state (probe
confirmed for `model`).

## How the chosen mechanism works (ticket 02 blueprint)

1. **Carry the target on disk** — the existing handoff record (`last-handoff.json`,
   consumed at `session_start` by `parts/events.ts` `recordSwapOnStart`) gains the
   target config + provenance (spec §5.3 already adds it to `PendingHandoff`).
2. **Replacement side, `session_start` handler** (new code in `parts/events.ts` or a
   dedicated part): when the consumed record carries a target, run the apply sequence
   with the freshly-loaded `pi`: `await pi.setModel(targetModel)` (throw/`false` ⇒
   apply failure) → `pi.setThinkingLevel(targetThinking)` → verify via
   `pi.getThinkingLevel()` + `pi.model` read-back → write the verdict
   (`config-applied` / `config-clamped` / `config-apply-failed`, spec §6.4/§7/§9) to
   the audit log, and record it for the old side.
3. **Old side, inside `withSession`** (existing kickoff site in `parts/commands.ts`):
   gate the kickoff injection on the verdict. Because of the ordering guarantee the
   verdict is already final when `withSession` runs; the old side reads it from the
   audit/result record (same-process, but do **not** rely on shared extension-module
   state — extensions are reloaded per session, and the test harness explicitly
   cache-busts imports). Kickoff injection itself stays exactly as today
   (`injectUserMessage(replacementCtx, kickoff, {deliverAs:"steer"})`, not awaited),
   executed only when the verdict is verified.
4. **Spec §6.3 verification matrix** maps cleanly onto this: read-back equals
   requested ⇒ `config-applied`; read-back is a downward clamp of requested
   (inherited-thinking case) ⇒ `config-clamped`, proceed; anything else (including
   explicit-thinking mismatch) ⇒ withhold per §7. `replacementCtx.model` /
   `replacementCtx.thinkingLevel` are available as a secondary live check inside
   `withSession`.

## Thinking-level clamp (decides §6.3 verify semantics)

Source: `AgentSession.setThinkingLevel` (`dist/core/agent-session.js:2249-2262`),
`getThinkingLevel` (`:2951` → `thinkingLevel` getter `:1121-1123`),
`_clampThinkingLevel` (`:2311-2312`), and pi-ai's
`getSupportedThinkingLevels` / `clampThinkingLevel`
(`node_modules/@earendil-works/pi-ai/dist/models.js:717-745`).

- **Clamp is silent and per-model.** `setThinkingLevel` computes
  `effectiveLevel = supported(level) ? level : clamp(model, level)`, stores the
  effective level, **never throws and returns nothing**. Supported levels come from
  the resolved `Model`'s `thinkingLevelMap` (`null` ⇒ excluded; `xhigh`/`max` require
  an explicit mapping); clamping scans upward from the requested index, then downward.
  Probe: `xhigh` on `gemini-4-argon` (no `xhigh`/`max` mapping) silently stayed at
  `"high"`; `max` worked on deepseek.
- **`getThinkingLevel()` returns the EFFECTIVE (post-clamp) level** — the read-back is
  the only reliable oracle. Note the clamp can be fully invisible in events:
  `thinking_level_changed` / `thinking_level_select` fire only when
  `effectiveLevel !== previousLevel` (probe's `xhigh` case produced no event because
  the level was already `high`).
- **`setModel` re-resolves thinking** (`agent-session.js:2149-2166`): after the auth
  check (throws `No API key for provider/id` — consistent with the §6.1
  `hasConfiguredAuth` gate) it calls `setThinkingLevel` with
  `_getThinkingLevelForModelSwitch` (per-model default > global default > current
  level, `:2298-2308`), clamped to the new model. This confirms the spec's mandatory
  step-2 ordering (§6.2).
- **Ticket 02 consequence**: verification must compare the read-back against the
  target and classify (applied / clamped / mismatch) from the read-back alone — never
  assume the request stuck, and never use event emission as a success signal.

## Consequences for tickets 02/03/04

- **02 (capture/apply/verify)**: apply+verify code lives in the replacement-side
  `session_start` path, not in `withSession`; the `withSession` closure keeps kickoff
  injection only, gated on the verdict. The §6.2 "primary mechanism" sentence in the
  spec is superseded by this memo.
- **03 (race/latch)**: the one-way `configOutcome` latch (§6.2.1) now spans two
  extension instances. The replacement side declares `verified`/`failed` **before its
  `session_start` handler returns**; the old side's `withSession` observes that
  terminal verdict (never `pending` — the ordering guarantee makes a pending read
  impossible in practice, but the code should still treat non-`verified` as
  no-injection). The timeout-race regression test must stub the apply on the
  replacement side and assert the same terminal-state rules.
- **04 (overrides)**: unchanged — `src/target-config.ts` purity contract and gate
  order are unaffected by this decision. The target travels to the replacement via the
  disk record (step 1 above), which ticket 04's schema work already populates.

## Reproducibility

The quarantined harness re-runs with `expect .scratch-spike/run-spike.exp` from the
worktree root (loads `probe-extension.ts` via `pi -e`, TUI mode, drives
`/spike`). Evidence files listed at the top stay in `.scratch-spike/` untracked.
