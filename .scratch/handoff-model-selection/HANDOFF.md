# Session Handoff — pi-agent-handoff "model-selection" (session close)

**Written:** 2026-12-22 14:59 CET · branch `fix/handoff-preserve-model` @ `30b81bb`

> **⚠️ Verify before acting.** Every claim below was true at writing time but may have moved on.
> Before doing anything, check live state: `git branch -vv` / `git log` (branches, tip), the draft
> PR on GitHub (does it exist? draft or ready? number?), `npm test` + `npm run typecheck` in
> `pi-agent-handoff/` (green?), and the ticket files under `.scratch/handoff-model-selection/issues/`.

> **⚠️ REMOVE THIS FILE BEFORE MERGING THE PR INTO `main`.** It is committed to
> `fix/handoff-preserve-model` only so it persists for the handoff; it must NOT land in `main`.
> Before merging: `git rm .scratch/handoff-model-selection/HANDOFF.md`, commit, push, then merge.
> (If you merge via the web UI without this step, the file ends up in `main`.)

## What this is

Spec-driven build of the pi-agent-handoff **model/thinking inheritance + per-handoff overrides**
feature (7 tickets) on integration branch `fix/handoff-preserve-model`. **The build is complete and
merged.** This session is closing with a small number of **decisions still pending** (below). The
next session should focus on those decisions — not re-implement anything.

## Current state (at writing time)

- **Branch:** `fix/handoff-preserve-model` @ `30b81bb` (integration tip = merge of review fixes),
  pushed to `origin`, tracking set. Local branches: only `main` (`d220d35`) + this one. All 8
  worktrees (`t01`–`t07`, `review-fixes`) removed; their local branches deleted too.
- **Remotes:** `origin` = SSH `git@github.com:Lorex75/pi-plugins-src.git` (your fork; key-based
  auth works non-interactively). `upstream` = HTTPS `https://github.com/xiaquwan1001/pi-plugins-src.git`.
  `gh` CLI **not installed**; no `GITHUB_TOKEN`/`GH_TOKEN`. Revert origin to HTTPS:
  `git remote set-url origin https://github.com/Lorex75/pi-plugins-src.git`.
- **Draft PR:** opened by you via the web UI (fork-internal, base `main`, head
  `fix/handoff-preserve-model`). **The PR number/URL is not known to me — verify it exists and is
  marked draft.** Its title/body are already on GitHub (you pasted them).
- **Tests:** in `pi-agent-handoff/`: `npm test` → **248 tests / 244 pass / 3 fail / 1 skipped**.
  The 3 failures are pre-existing environment canaries in `test/switch-regression.test.mjs`
  (reproduce on `main` @ `d220d35`; unrelated — they need a real interactive TTY, which agents
  don't have). `npm run typecheck` → exit 0. Protected suites `test/handoff.test.mjs` +
  `test/last-handoff.test.mjs` are byte-identical to baseline and passing.
- **Tickets 01–07:** all resolved (`Status: done` + every checkbox) in
  `.scratch/handoff-model-selection/issues/`.
- **Spec (normative):** `pi-agent-handoff/docs/model-selection-spec.md` (status: implemented).
  **Apply-mechanism memo:** `pi-agent-handoff/docs/model-selection-apply-mechanism.md`.
- **Code review:** both axes (Standards + Spec) ran; findings + fixes persisted (see artifacts).

## Decisions still pending  ← focus of the next session

### 1. Harness-fidelity flip — awaiting your choice

`test/harness.mjs` has a `faithfulSessionStart` flag (default **OFF** = simplified "today's
behavior"). When **ON**, the harness `newSession` emits the replacement-side `session_start`
**before** `withSession` — faithfully reproducing the real-Pi ordering the whole feature depends on
(the replacement's `session_start` handler applies + verifies model/thinking and records the
verdict; the old side's kickoff is gated on that verdict, all before `withSession` injects it).

- **Why OFF by default:** spec §10 protects `test/handoff.test.mjs` + `test/last-handoff.test.mjs`
  (must pass unchanged) and they were written against the simplified flow. The harness comment
  (`harness.mjs:99`) states it verbatim: *«spec §10: handoff/last-handoff 测试不得改动，故默认必须
  不变»*. Flipping to ON by default would change the harness for every one of those tests → they'd
  need updating → touching the protected suite → §10 violation.
- **The deferred "flip"** = set the flag default ON (faithful harness everywhere) **and** update the
  protected tests (notably `handoff.test.mjs:843`, which asserts `last-handoff.json` is stamped with
  `{at, fromPid, fromSessionId, cwd}` when a handoff really starts) so they pass under the faithful
  flow. That touches the protected suite ⇒ **needs your explicit approval**, and is a separate,
  scoped change (not part of the review-fix pass).
- Race/inheritance tests already **opt in** to faithful emission when they need the real ordering.
- **My recommendation:** leave it OFF. Spec-sanctioned; nothing urgent; tests green; deterministic
  logic covered; race tests already use explicit fidelity. **Decision needed:** flip (do it as a
  scoped, gated, TDD change) or leave OFF.
- **This is NOT the fix for A1** (see #2) — it concerns the automated harness's default fidelity only.

### 2. A1 residual — real-Pi lifecycle test — needs a human at a TUI

Spec §10 requires an integration test "against the real Pi lifecycle (not a mock runner)". The
automated harness can't fully reproduce it (nested-subagent shells make the extension early-return;
session replacement needs a real TUI).

- **Test plan written:**
  `.scratch/handoff-model-selection/notes/a1-real-lifecycle-test-plan.md` — 9 scenarios (S1–S9) with
  exact commands + oracles (audit.log, `last-handoff.json`, first assistant turn, TUI notifications).
  S4 (explicit target applied+verified) and S5 (explicit down-clamp ⇒ withheld, no kickoff) are the
  two mandatory §10 cases.
- **Prerequisites:** a real human session in a real TTY/TUI
  (`-e <repo>/pi-agent-handoff/extensions/pi-agent-handoff.ts --no-mcp`, a non-default model so
  inheritance is actually exercised; for the inheritance case the human must prompt the model to call
  `session_handoff`). Cannot be run autonomously by an agent.
- **Sanctioned partial evidence today:**
  `pi-agent-handoff/scripts/manual-verify-inheritance.sh` (`launch`/`check`, exit 0/1/77) — covers
  the S1 baseline (inherited model reaches the replacement session).
- **Decision needed:** run the plan (needs you at a TUI + model credentials) and fill the plan's
  "Run log" table, or accept the manual script as the evidence and leave A1 open.

### 3. (Optional) Draft-PR maturation / upstream contribution — your call

The PR is a **draft, fork-internal** (base `main`). All future options are your call:

- Mark it **ready** when satisfied.
- Open an **upstream** PR against `xiaquwan1001/pi-plugins-src` (the `upstream` remote) if you want
  to contribute — call out the spec's breaking change there (hub-managed `session_handoff` is refused
  with `hub-model-unsupported` until the hub contract preserves model/thinking; TUI users unaffected).
- The PR title/body are already on GitHub (you opened it); reuse them.

## Key artifacts (reference — do not duplicate)

- **Spec:** `pi-agent-handoff/docs/model-selection-spec.md`
- **Apply-mechanism memo:** `pi-agent-handoff/docs/model-selection-apply-mechanism.md`
- **Tickets:** `.scratch/handoff-model-selection/issues/01..07*.md` (all `Status: done`)
- **Notes:** `.scratch/handoff-model-selection/notes/` → `exploration.md`, `review-spec.md`,
  `review-standards.md`, `review-fixes.md`, `a1-real-lifecycle-test-plan.md`
- **Commit chain:** `main` `d220d35` → `2a5b342` (spec anchor) → … → `77192f0` (docs) → `30b81bb`
  (merge of review fixes). Inspect with `git log main..fix/handoff-preserve-model`.
- **Manual-verify script:** `pi-agent-handoff/scripts/manual-verify-inheritance.sh`

## Suggested skills

Load by reading their `SKILL.md` (or via the Skill tool if the next session has one):

- **`spec-tdd-workflow`** — `/Users/lorenzo/.agents/skills/spec-tdd-workflow/SKILL.md` — spec +
  tickets exist; use to plan/execute/resume any remaining incremental work (e.g. the harness
  flip) from the spec.
- **`tdd`** — `/Users/lorenzo/.agents/skills/tdd/SKILL.md` — the flip touches test infra; do it
  red→green.
- **`code-review`** — `/Users/lorenzo/.agents/skills/code-review/SKILL.md` — review any future
  change on `fix/handoff-preserve-model` (fixed point `main` @ `d220d35`) before merging or before
  an upstream PR.
- **`pr`** — `/Users/lorenzo/.agents/skills/pr/SKILL.md` — if maturing the draft or opening upstream.
- **`handoff`** — `/Users/lorenzo/.agents/skills/handoff/SKILL.md` — if this session hands off again.
- **`diagnosing-bugs`** — `/Users/lorenzo/.agents/skills/diagnosing-bugs/SKILL.md` — only if the
  flip or the A1 run surfaces a failure.

## Operational notes

- **Test commands** (run from `pi-agent-handoff/`): `npm test`
  (`node --test "test/*.test.mjs"`; summarize with
  `grep -E "^ℹ (tests|pass|fail|skipped)"`), `npm run typecheck`
  (`tsc --noEmit -p tsconfig.json`), `npm run validate`. Node ≥ 22.19. `tsc` lives in the root
  `node_modules/.bin` (symlinked), not inside `pi-agent-handoff`.
- **The 3 `switch-regression.test.mjs` failures are the expected baseline** at every gate (pre-exist
  on `main`); any NEW failure is a regression.
- **Protected suites** `test/handoff.test.mjs` + `test/last-handoff.test.mjs` must stay
  byte-identical + passing (spec §10) — unless you explicitly approve the harness-fidelity flip.
- **Do not commit** `.DS_Store`, `node_modules`, or other scratch artifacts. This `HANDOFF.md` is
  the one intentional addition under `.scratch/` (committed at your explicit request); `.scratch/`
  is untracked but not gitignored.
- **Harness:** `test/harness.mjs` (`loadExtension`, `createHost` → `{ctx, notes, sent, calls,
  registrations, emit, makeStale, newCtx, tool, command}`); opt-in `faithfulSessionStart` + race
  hooks, default OFF. Audit log `<agentDir>/state/agent-handoff/audit.log`; record
  `<agentDir>/state/agent-handoff/last-handoff.json`.
