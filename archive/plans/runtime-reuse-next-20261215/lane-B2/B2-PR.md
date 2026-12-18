# PR draft — pi-subagents: load heavy startup modules on demand

**已发布（2026-12-15）：https://github.com/nicobailon/pi-subagents/pull/3513**
分支 `perf/lazy-load-startup-modules`（fork `xiaquwan1001/pi-subagents`，cherry-pick 自本地 `03c47295` + `3eb83035` 到上游 `28279088` 之上）。

## Title

```
perf(pi-subagents): lazy-load heavy startup modules
```

## Problem

The extension entry point statically pulls in large runtime subtrees (`src/runs/**`, workflows,
inspectors, watchdog, slash/rpc bridges, TUI helpers). A single-extension ablation on a 12-extension
host attributed ~21.5 MB (41% of the 52.2 MB extension total) to `pi-subagents`.

## Change

- 38 files under `src/**` (+441/−329). The static import graph reachable from
  `src/extension/index.ts` drops from **258 to 182** `src` modules.
- `src/extension/index.ts`: 17 `await import(...)` deferrals for modules only needed on
  `session_start`/events/tool execution (wait subscriptions, fleet status, scheduled runs,
  slash/prompt-template/rpc bridges, active-runs prompt, auto-drain, herdr panes,
  interrupted-elsewhere, foreground history, upgrade notice, etc.); `session_start` handler and
  `resetSessionState` become async (Pi's runner awaits handlers).
- `src/slash/slash-commands.ts`, `src/extension/rpc.ts`, `src/watchdog/register-main.ts`,
  `src/runs/background/result-watcher.ts`: load command/handler-specific modules inside their
  handlers.
- Extracted 8 lightweight constant/pure-function modules so callers do not pull whole heavy
  modules just for a constant (mission binding/store config, profile list, async-capacity limits,
  async-retention constants, Claude Code adapter ids, cost-report version, error-reply text).
- `wait-subscriptions.ts`: added `subscribeEvents: false` plus thin forwarding so the old listener
  order is preserved with fake-pi fixtures.
- `test/unit/extension-lazy-loading.test.ts`: guards the lazy boundary (wait-subscriptions,
  auto-drain, rpc, slash-bridge, prompt-template-bridge must not be in the entry graph;
  entry `src` module count ≤ 190).

What does not change: tools, commands, registered listeners, default configuration, and
per-session extension behaviour. Remaining static modules (`watchdog/runtime`,
`inspectors/plugins`) are called out under residual risks.

## Measurements

Probe: one new node process per reading, `probe-cost.mjs`, real 12-extension host config,
`err=0`. Warm/warm (same fixed path, one warmup + median of 3 runs) to exclude jiti's
path-hashed compile cache:

| tree | marginal PSS |
|---|---|
| base `06c5c6c6` | 49.4 MB (49.2–50.8 across runs) |
| `03c47295` + `3eb83035` | 31.9 MB (31.7–33.2) |

Delta median **~17 MB**; worst observed pairing ~14.4 MB (thin margin; the 21.5 MB ablation
estimate was model-based and does not map 1:1 to the single-extension marginal probe).

## Validation

- `tsc --noEmit` clean.
- `test:unit`: 4586 tests / 4566 pass / 4 fail — same 4 failures as base; no new failures.
  (`herdr-native-placement` has a pre-existing flaky 10/30 ms unix-socket timing test that
  occasionally adds a 5th failure under full-suite load; it passes 72/72 standalone.)
- Smoke: `core-tools` 24/24, `scripted-workflow` 163/163, `herdr-inspector` 14/14,
  `inspector-registration` + lazy-boundary tests all green.
- Independent review: entry graph 258→182 confirmed by a separate module-hook scan; verdict
  "OK with notes"; P2 fixes landed in `3eb83035` (result-files kept static, `.catch()` on async
  completion reconciliation, boundary test added).

## Residual risks

- A large part of the deferred modules is still loaded during `session_start` (fleet status,
  scheduled runs, wait subscriptions, bridges); the probe measures extension load before
  `session_start`, not a full interactive Pi session.
- `npm run test:integration` was not run.
- A host that never emits `session_start` would not register the bridges.
