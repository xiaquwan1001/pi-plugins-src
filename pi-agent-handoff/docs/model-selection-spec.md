# Specification: model and thinking-level control across session handoffs

- **Status**: **implemented** (tickets 01–06 merged on `fix/handoff-preserve-model`, 2026-12-21) — this file is the normative reference for the shipped behavior. The §6.2 open apply-mechanism question is closed by ticket 01's empirical decision memo: [`docs/model-selection-apply-mechanism.md`](model-selection-apply-mechanism.md) (the `withSession` "primary" is dead on arrival; the replacement instance applies+verifies in its own `session_start`, and the kickoff injection inside `withSession` is gated on that terminal verdict).
- **Package**: `pi-agent-handoff` (branch `fix/handoff-preserve-model`)
- **Decided**: grill rounds 1–3, 2026-12 (all decisions in §11)

## 1. Problem and goal

Today a handoff replaces the session via `ctx.newSession()`, and the replacement starts on Pi's
**configured defaults** — silently losing the provider/model/thinking-level the handing-off session
was actually running. Two concrete harms: unattended chains continue on an unintended (possibly
cloud-billed, possibly remote) model, and per-request overrides (e.g. hand the next batch to a
cheaper or local model) are impossible.

The extension gains explicit control over the replacement session's model and thinking level:

1. **Inherit by default** — the replacement runs the current provider+model+thinking level.
2. **Independent explicit overrides** — `model` and/or `thinking` may be set per request.
3. **Apply and verify before kickoff** — the replacement's first turn runs only on a verified
   effective config.
4. **Never silent fallback** — a config that cannot be preserved ⇒ the handoff is refused or the
   kickoff is withheld; the wrong model never starts a turn unnoticed.
5. **Global settings untouched.**
6. **Backward-compatible calls** — existing `session_handoff(...)` / `/handoff-new` invocations keep
   working (the inheritance change in R3 is itself the intended fix).

## 2. Non-goals / hard constraints

- No new environment variables. No new keys in `agent-handoff.json`. No new Pi settings.
- No hub-side (`pi-hub`) changes in this iteration; the client stays ready for a future
  capability-gated hub extension (§8).
- No settings-equivalence resolver ("what would a bare launch produce" is never guessed).
- No unrelated refactoring. Exactly one new source module (§10), mirroring the package's existing
  pure-judgment pattern (`src/handoff-api.ts`).

## 3. Vocabulary

- **target config** — the `{model, thinking}` the replacement session must run: each dimension
  either *explicit* (overridden by the caller) or *inherited* (captured from the current session).
- **capture** — reading the current session's model (`provider`+`id`) and thinking level at submit
  time (§4).
- **apply** — setting the target config on the replacement session (§6).
- **withhold** — session replacement has genuinely happened, but the kickoff message is never
  queued and the replacement stays idle (§7).

## 4. Capture (submit time)

Captured **at submit** (tool/channel invocation), never re-read at dispatch — a late `/model` in the
dying session must not silently retarget the chain.

| Dimension | Source | Failure mode |
|---|---|---|
| model | `ctx.model` → `{provider, id}` (incl. virtual/scoped models by their exact provider+id) | undefined ⇒ refuse `config-unavailable` |
| thinking | extension channels: `pi.getThinkingLevel()` (total); provider channel (`provider.submit`): `ctx.thinkingLevel` | undefined on provider channel ⇒ refuse `config-unavailable` |

- Explicit overrides **replace** the inherited value for that dimension only; unset dimensions still
  inherit (§5).
- **Reliability rule**: if the effective target cannot be captured completely, the handoff is
  **refused** — never degraded to Pi defaults. (`HandoffCallerContext` gains optional additive
  fields `model` / `thinkingLevel`; real host contexts already carry them at runtime, so pi-auto
  needs no change.)

## 5. Interface

### 5.1 Tool schema (`session_handoff`)

Two additional **optional, independent** parameters:

```
model:    Type.Optional(Type.String({ ... }))   // "provider/id"; bare id accepted only when
                                                // unique in the registry; slash form required when
                                                // an id exists under >1 provider
thinking: Type.Optional(Type.Enum(off|minimal|low|medium|high|xhigh|max)))  // exact ThinkingLevel
                                                // enum; no aliases, no numbers, no "default"
```

- Reference format `provider/id`, **split on the first `/` only**: the head is the provider, the
  **remainder is the model id verbatim** (may itself contain `/`, e.g.
  `unsloth/Qwen4-35B-A3B-GGUF` → provider `unsloth`, id `Qwen4-35B-A3B-GGUF`; a provider whose
  model ids are HF-repo-style, e.g. `meta-llama/Some-Model/quant`, keeps every later slash in the
  id). Bare id accepted only when unique in the registry. Round-trip rule: a target captured from
  `ctx.model` must re-resolve via `modelRegistry.find(provider, id)` byte-exactly — no
  normalization, no lower-casing.
- No `none`/`default` sentinel: omitting the parameter means inherit.
- All existing parameters and their semantics are unchanged.

### 5.2 Command channel (`/handoff-new`)

```
/handoff-new [--model <provider/id>] [--thinking <level>] [--] [brief text…]
```

- Flags are parsed **only on the typed path**; the `agent_settled` auto-replay is always bare
  `/handoff-new` (it carries the pending attempt's captured target instead).
- Unknown `--flag`, missing flag value, or invalid enum ⇒ refuse `bad-args` (no silent
  "treat-as-brief"). `--` terminates flags so brief text may begin with `--`.
- `/handoff-new --model x` with no brief and no pending ⇒ refuse `no-brief` (flag parsing precedes
  nothing else that has side effects).
- Typed flags never rewrite an existing pending attempt; typed path keeps its existing ignore-pending
  behavior.

### 5.3 Provider API (`Symbol.for("pi.handoff.provider")`)

`HandoffSubmitInput` gains optional `model?` / `thinking?`; `PendingHandoff` gains the resolved
target config (values + `explicit`/`inherit` provenance per dimension). **`HANDOFF_API_VERSION`
stays `1`** — all changes are additive-optional; pi-auto's mirrored constant, `lookupHandoffProvider`
equality check, and reason-as-opaque-string handling remain valid (verified in
`pi-auto/src/units/session/handoff-bridge.ts`).

## 6. Validation and application

### 6.1 Pre-dispatch hard gates (before any session replacement)

Evaluated **at submit** and re-evaluated **in the command channel before `take()`/stamp** (an auth
revocation between submit and settle must not slip through). Facts come from
`ctx.modelRegistry.find(provider, id)` + `hasConfiguredAuth(model)`; no network calls.

Gate precedence (extends the existing "brief first, environment later" rule):

```
brief gates   no-brief → brief-too-short → brief-too-large
target gates  config-unavailable → thinking-invalid → model-unknown → model-no-auth → hub gate (§8)
structural    child-process → not-tui
budget/window used-this-run → debounce → same-session
```

A refusal at this stage changes no state (no pending, no debounce stamp) — same as today's brief
refusals.

### 6.2 Apply order inside the replacement

1. `pi.setModel(targetModel)` → `false`/throw ⇒ apply failure (§7).
2. **then** `pi.setThinkingLevel(targetThinking)` — mandatory, because Pi's `setModel` internally
   re-resolves the thinking level on model switch.
3. Verify (§6.3) **before** the kickoff is queued.

Mechanism invariant (observable contract, mechanism verified empirically before code lands): *the
replacement's first turn runs on the verified effective config; if verification fails, no kickoff
message was ever queued.* Primary mechanism: apply inside the `withSession` callback (old instance),
which runs before the kickoff injection it already performs. If `pi`'s actions are proven to still
bind the old session at that point, the fallback is: the **replacement instance** applies the target
(carried in the disk handoff record) at `session_start`, and the kickoff injection is deferred until
after that application. Both preserve the invariant; `recordSwapOnStart` proves the session_start
channel exists. **Resolved by ticket 01's empirical spike (2026-12-21; see
`docs/model-selection-apply-mechanism.md`)**: the *primary* mechanism is dead on
arrival — every captured-`ExtensionAPI` call inside `withSession` throws a stale-ctx
error after `ctx.newSession()`. The implementation therefore uses the *fallback*:
the replacement instance applies and verifies the target in its own `session_start`
(`reason: "new"`) handler. No kickoff deferral is needed: pi's source guarantees the
replacement's `session_start` handlers are fully awaited before `withSession` is
invoked, so the existing kickoff injection inside `withSession` naturally follows the
completed apply; the injection must be gated on the replacement-side apply verdict
(terminal `verified`/`failed` per §6.2.1), preserving the observable contract above.

### 6.2.1 Timeout and race rules (config application after the swap)

- Apply+verify runs **inside the existing bounded transaction** — no new env var, no second
  timeout knob. The whole `ctx.newSession({ withSession })` call is already wrapped in
  `withTimeout(…, PI_AGENT_HANDOFF_WAIT_MS, "newSession")` (default 90 s); the apply/verify step is
  a synchronous segment inside `withSession` and must not add unbounded waits of its own
  (`setModel` is the only await; its failure modes are `false`/throw, both terminal for apply).
- **Terminal outcome state (race rule)** — a boolean is insufficient; the closure keeps a
  one-way state `configOutcome: "pending" → "verified" | "failed"`. Transitions out of
  `pending` only; `verified` and `failed` are **terminal**: no code path may move `failed →
  verified` (or vice versa), and once `failed` is declared, **no further config mutations
  (`setModel` continuation effects, `setThinkingLevel`) and no kickoff injection may execute**,
  insofar as the host API allows (`pi.setModel` itself is not cancellable — its late resolution is
  simply *observed and discarded*: the continuation checks `configOutcome` immediately after every
  await and returns without applying thinking, verifying, injecting, or emitting any further
  config audit event). The kickoff gate reads `configOutcome === "verified"` — injection is
  impossible while `pending` or `failed`. No await point separates a verification pass from the
  `verified` transition + injection, so no interleaving exists inside the callback.
- **No delayed kickoff after a declared failure:** every other exit that can reach the replacement
  after a failed/aborted apply — the existing `lateConfirm` path (timeout with `withSessionRan`),
  the error path, the cancelled path — must check `configVerified` before any code injects a
  message, and must never inject when it is `false`. A handoff whose apply failed leaves the
  replacement permanently kickoff-free; retry is in-place only (§7).
- If `setModel` neither resolves nor rejects and the outer bound fires: the existing timeout
  accounting applies (`withSessionRan` ⇒ `swapped` recorded) and the timeout catch **declares
  `failed`** (audit `config-apply-failed`, `reason: "apply-timeout"`); no kickoff — the swap is
  reported honestly, the config failure is reported separately, never rolled back or marked
  cancelled (§7 invariants hold). A **late successful resolution of `setModel` after this point
  must not resurrect the attempt**: the suspended continuation observes terminal `failed` and
  stops. Regression test required (§10).

### 6.3 Verification matrix

Read back `replacementCtx.model` / `pi.getThinkingLevel()`. Model identity must match **exactly**
(`provider` + `id`) in every case; mismatch ⇒ withhold (§7). Thinking:

| Case | Expected post-apply level | Mismatch handling |
|---|---|---|
| explicit `thinking` | the requested level, exactly | **withhold** (a Pi clamp of explicit intent is unacceptable) |
| inherited thinking, no model override | the captured level | **withhold** (drift = apply did not work) |
| inherited thinking, explicit model override | the captured level, **downward clamp tolerated** (Pi clamps silently; an exact capability oracle is not queryable pre-swap) | proceed, **loudly** reported (§6.4) |

### 6.4 Success-path reporting

- Audit `event: "config-applied"` (always when a target was set; carries target + provenance) or
  `event: "config-clamped"` (tolerated downward clamp case).
- Replacement-session UI: one **info** notify with the effective `model` / `thinking` and
  provenance.
- **Kickoff text is byte-identical to today's contract** (pointer mode stays a pure pointer);
  config information never enters the kickoff.

## 7. Apply-failure path: withhold the kickoff

The session replacement **succeeded**; the config application **failed**. These are reported
separately:

1. Audit: `event: "swapped"` (as today) **plus** `event: "config-apply-failed"` with
   target-vs-actual detail.
2. **No rollback** (meaningless and wrong: pending was already taken, the swap is real, the old
   session is gone). **No throw** (avoids a second host-side error notify). `result.cancelled`
   handling is untouched.
3. **The kickoff is not queued.** The replacement session starts idle.
4. Error notify on the replacement session's UI: the config could not be applied (target vs
   actual), the brief is preserved at `<archived brief path>`, and the **in-place recovery
   procedure**: run `/model` and/or `/thinking` here, then read the brief file and continue.
   **Re-running `/handoff-new` is explicitly *not* suggested** — the replacement session already
   exists; it would force a second unnecessary swap.
5. `last-handoff.json` stays stamped/consumed as after any real swap; no state rewinding.

This is a deliberate trade: an unattended chain stalls visibly rather than spending quota/cost or
local-only compute on an unintended model.

## 8. Hub (`pi --mode rpc`, `POST /v1/handoff`) — strict refusal

Contract `hub-handoff-r1` carries no model/thinking fields and cannot be verified to preserve any
configuration (hub spawn behavior is outside this repo and unobservable here). Per decision A:

- **Any hub-routed handoff is refused before the session replacement** while the hub capability
  lacks model-control support. Reason: `hub-model-unsupported`; message states that hub handoffs
  are disabled until the hub contract supports config preservation, and points to the fallback
  (write the brief into the project and end via `auto_switch({action:"off"})`, or hand off from a
  TUI session).
- `capability()` for the hub provider likewise reports **not available** (same underlying reason),
  so callers like pi-auto degrade on the *capability* check to their documented "write brief +
  off" exit instead of burning a submit round-trip.

**⚠ Breaking behavioral change** (must appear in CHANGELOG and user docs prominently): hub-managed
rpc sessions that could hand off since 2026-12 will now be refused. This is accepted because the
alternative silently violates the inheritance guarantee for exactly the unattended flows the hub
exists for.

**Future compatibility (documented, not implemented)**: proposed contract extension
`hub-handoff-r2` — `GET /v1/handoff` adds `modelControl: true`; `POST /v1/handoff` accepts optional
`model` / `thinking` (absent ⇒ captured inherited target must still be preserved or hub refuses),
with hub-side apply-before-first-turn and the same verification semantics. Re-enabling hub handoffs
requires **both** conditions, per amendment (review item 4): (a) capability negotiation — the hub
advertises `modelControl` in `GET /v1/handoff`, and (b) the full config pipeline actually
implemented on the hub side — config transport in the `POST` body **and** hub-side application plus
verification before the first turn. The presence of either alone does not re-enable: the client gate
reads `modelControl` (probe-driven, so no client logic change is needed later), but acceptance of
this spec's §8 refusal being lifted requires evidence of (a)+(b) together.

## 9. Refusal / audit vocabulary (additions only)

| Kind | Name | Raised |
|---|---|---|
| refusal reason | `config-unavailable` | capture incomplete (§4) |
| refusal reason | `thinking-invalid` | value not in enum (§5/§6.1) |
| refusal reason | `model-unknown` | registry lookup failed (§6.1) |
| refusal reason | `model-no-auth` | `hasConfiguredAuth` false (§6.1) |
| refusal reason | `hub-model-unsupported` | hub-routed submit (§8) |
| refusal reason | `bad-args` | command flag grammar (§5.2) |
| audit event | `config-applied` / `config-clamped` / `config-apply-failed` | §6.4 / §7 |

`HandoffSubmitResult.reason` stays a wide `string` (hub pass-through precedent); `HandoffCapability`'s
blocked-reason `Extract<…>` subset is unchanged. Verified compatible with pi-auto (branches only on
the `version-mismatch:` prefix).

## 10. Implementation shape (fixed constraints, no invented freedom)

- One new pure module `src/target-config.ts`: reference-string parsing (`provider/id`, bare-unique),
  enum validation, verdict computation over passed-in facts (registry snapshot, capture values).
  No disk, no env, no pi imports — same purity contract as `src/handoff-api.ts`.
- Channels (`parts/tools.ts`, `parts/commands.ts`, `src/provider-submit.ts`, `src/providers/hub.ts`)
  wire it in; `src/provider.ts` carries the additive fields.
- Tests:
  - Unit tests for `target-config.ts` and gate ordering (extend `test/handoff-api.test.mjs`
    pattern). Parser cases **must** include model ids containing slashes: round-trip of
    `unsloth/Qwen4-35B-A3B-GGUF` (provider `unsloth`, id `Qwen4-35B-A3B-GGUF`), a multi-slash id
    (`provider/a/b/c` → id `a/b/c`), and the bare-id-unique/ambiguous paths.
  - **Required integration test against the real Pi session lifecycle** (not a mock runner):
    spawn/drive an actual TUI-mode Pi session with the extension loaded, perform a handoff with an
    explicit target (model + thinking), and assert — from the **replacement session's own first
    assistant turn** — that it ran on the verified target: e.g. the first turn's provider/model id
    and `thinkingLevel` recorded in the session transcript / `model_select` +
    `thinking_level_select` events equal the target, and the kickoff message is present only after
    that verification. Negative case: revoke/unavailable target ⇒ same lifecycle proves the
    replacement starts with **no kickoff turn ever executed** and the `config-apply-failed` audit
    line exists while `swapped` also exists.
  - **Timeout-race regression test**: a `setModel` stub that resolves successfully **after** the
    outer timeout fires — asserts `failed` stays terminal: `swapped` (lateConfirm) +
    `config-apply-failed reason=apply-timeout` audited, **no** `config-applied`, no
    `setThinkingLevel` applied after the failure declaration (or its effect discarded), and no
    kickoff message queued.
  - Existing tests (`handoff.test.mjs`, `last-handoff.test.mjs`) must pass unmodified —
    except any that assert today's "replacement reverts to defaults" behavior, which encode the bug
    and must be rewritten against this spec.
- Docs rollout at implementation time: this file (normative home) + `skills/agent-handoff/SKILL.md`
  short section + README parameter table + CHANGELOG entry (draft below).

### CHANGELOG draft (breaking, for the implementation commit)

> **Breaking (hub sessions)**: `session_handoff` in hub-managed rpc sessions is refused until the
> hub contract preserves model/thinking (`hub-model-unsupported`). **Changed**: TUI handoffs now
> inherit the current model and thinking level into the replacement session (previously: silently
> reverted to Pi's configured defaults — treated as a bug fix). **Added**: optional
> `model`/`thinking` overrides on `session_handoff`, and `--model`/`--thinking` flags on
> `/handoff-new`.

## 11. Decision record

| # | Decision | Outcome |
|---|---|---|
| R1-Q1 | `provider/id` string (bare-unique ok); strict thinking enum | agreed |
| R1-Q2 | tool params + typed-command flags; no config-file defaults | agreed |
| R1-Q3 | inheritance unconditional default, no opt-out knob | agreed |
| R1-Q4 | model-only override ⇒ inherited thinking clamped to target | agreed |
| R1-Q5 | hard gates: unknown/no-auth/bad-enum; clamp of *inherited* tolerated+loud | agreed (with R2-Q1 tightening) |
| R1-Q6 | apply in `withSession` w/ empirical precondition; session_start fallback; requirement-first | agreed |
| R1-Q7 (proposed) | loud-kickoff fallback | **rejected** → withhold kickoff, idle session (§7) |
| R1-Q8 | additive v1 contract | agreed, pi-auto compat verified |
| R1-Q9 | hub refuses explicit overrides | agreed; scope expanded by R3 (§8) |
| R2-Q1 | verification matrix incl. exact explicit thinking | agreed |
| R2-Q2 | withhold choreography; swap ≠ config failure | agreed + recovery fixed (in-place, no re-swap) |
| R2-Q3 | strict flag grammar | agreed |
| R2-Q4 / R3-Q1 | hub: **strict refusal** (option A), no equivalence resolver, breaking change documented, capability-flag-driven gate for r2 | agreed |
| R2-Q5 | submit-time capture, pre-swap re-validation | agreed |
| R2-Q6 | notify+audit on success, kickoff untouched | agreed |
| R2-Q7 | gate precedence + reason names | agreed |
| extra | capture unreliable ⇒ refuse; no new env vars; no new config keys; no needless abstraction | agreed |
| Review A1 | integration test vs real Pi lifecycle proving first-turn config | added (§10) |
| Review A2 | timeout/race rules; no delayed kickoff after declared failure (`configVerified` latch) | added (§6.2.1) |
| Review A3 | slash-containing model ids (`unsloth/Qwen4-35B-A3B-GGUF`); first-slash split, verbatim id | added (§5.1, §10) |
| Review A4 | hub re-enable needs capability negotiation **and** transport+verification implementation | amended (§8) |
| Review A5 | apply mechanism stays open (`withSession` vs `session_start`) pending empirical evidence | confirmed (§6.2) |
| Review A2+ | `configOutcome` one-way terminal state (not boolean); late `setModel` resolution cannot revive a failed attempt; regression test added | amended (§6.2.1, §10) |
