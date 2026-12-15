# PR draft — pi-subagents: opt-in ambient extensions for foreground children

Repo: `/home/xuqianhui/work/pi-subagents` (commit `06c5c6c6`, based on upstream `28279088`; not pushed).

## Title

```
feat(launch): opt-in foreground ambient extensions (PI_SUBAGENTS_FOREGROUND_AMBIENT_EXTENSIONS)
```

## Problem

Foreground (in-process) child sessions are created with `noExtensions: !launch.ambientExtensions`.
Host extensions — in particular `pi-session-integrity` — therefore never run for a foreground child,
so the child's session file gets no claim or owner pointer and is outside the host's write guard.

## Change

- `src/runs/shared/child-launch.ts`: foreground children load host ambient extensions when
  `PI_SUBAGENTS_FOREGROUND_AMBIENT_EXTENSIONS` is `1` / `true` / `on` (read per launch). The default
  is unchanged (`off`); runner children are unchanged; an explicit `extensions` list or
  `denyExtensions` still wins.
- `test/unit/child-tool-plan.test.ts`: new cases for default off, `1`/`true`/`on` on, `0` off,
  runner unchanged, explicit `extensions` / `denyExtensions` precedence.
- `docs/configuration.md`: document the environment variable and its measured cost.

## Measured cost

Host with 12 extensions, one foreground child:

| case | marginal PSS | child startup |
|---|---|---|
| `off` (default), same cwd | 0–0.3 MB | 4–8 ms |
| `on`, same cwd | 0.2–1 MB | 20–70 ms (first child 66 ms) |
| `on`, child cwd differs from host (first) | ~+10 MB | ~5 s during `session_start` in this measurement |

Follow-up forensics (2026-12-15): the ~5 s in an uncached workspace was traced to the host
`web-search` extension awaiting 12 keyring lookups that hit its 5 s timeout during `session_start`
(controlled hanging `secret-tool` reproduced ~5.02 s), not to module compilation. With a healthy
keyring the same path was ~90 ms of `bindExtensions`.

## Validation

- New unit cases pass; default behaviour is unchanged (asserted).
- `test:unit`: 4586 tests / 4566 pass / 4 fail — the same 4 failures exist on the base commit
  (locale-dependent git messages + package-agent fixtures); no new failures.
- `tsc --noEmit` clean.
- Negative control: the new opt-in assertions go red on the base commit.
