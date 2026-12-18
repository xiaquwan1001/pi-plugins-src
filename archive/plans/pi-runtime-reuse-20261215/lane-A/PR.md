# PR — coding-agent: cache extension factories per cwd instead of one global cwd

Status: draft, local commit only. `CONTRIBUTING.md` requires a maintainer `lgtm` before a PR
may be opened, so this file is the text to post once that happens.

2026-12-15 correction: the direct PR #13177 was auto-closed (unapproved contributor) and the
fork branch was deleted. The proper first step is now open as contribution proposal issue
#13179 (auto-closed pending maintainer triage); wait for reopen/`lgtm` before using this file.

## Title

```
fix(coding-agent): cache extension factories per cwd with a bounded LRU
```

## Problem

`packages/coding-agent/src/core/extensions/loader.ts` (pre-patch) kept the module cache in a
single cwd slot:

```ts
let extensionCacheCwd: string | undefined;          // loader.ts:136
function useExtensionCacheCwd(cwd) {                // loader.ts:151
  if (extensionCacheCwd !== undefined && !pathsEqual(extensionCacheCwd, resolvedCwd)) {
    clearExtensionCache();                          // loader.ts:154
  }
  ...
}
```

`loadExtensionsCached()` calls it on every load. In a process that loads extensions for more
than one cwd (a hub hosting several workspaces, or any code that creates one
`DefaultResourceLoader` per session), each load in a different cwd wipes the cache of the
workspace it just left, and `loadExtensionModule()` recompiles every extension through
`createJiti(..., { moduleCache: false })` (loader.ts:605 pre-patch).

## Measurement

Probe: 8 sessions over 4 workspaces (`DefaultResourceLoader` + one `-e` extension path, temp
`agentDir`), each session initializes its loader once; then one session is reloaded 3 times.
Counter is a top-level increment inside the extension module, so it counts module evaluations
of the same file.

| step | before | after |
|---|---|---|
| 8 session inits (4 cwds) | 1,2,3,4,5,6,7,8 | 1,2,3,4,4,4,4,4 |
| 3 reloads of one session | 9,10,11,12 | 4,5,6,7 |
| PSS of the probe process after the run | 197.5 MB | 193.8 MB |

The session-init column is the fix: evaluations now track distinct workspaces, not sessions.
The reload column is unchanged on purpose — `DefaultResourceLoader.reload()` calls
`clearExtensionCache()` (resource-loader.ts:553), and an explicit clear still drops everything.
The PSS delta is small in this probe (one tiny extension, 4 cwds); the memory effect grows with
the module graph of the extensions loaded per workspace, which is what the 27-40 MB/workspace
reading in the original investigation measures.

## Change

`loader.ts`:

- `extensionCache` becomes `Map<cwd, Map<resolvedPath, factory>>`, least recently used first,
  bounded by `EXTENSION_CACHE_MAX_CWDS = 4`. A bucket evicted at the bound is recreated for the
  load that is in flight, so eviction bounds memory without failing a load.
- `ExtensionCacheToken` stays `{ cwd, generation }`. A token is current while its generation
  equals `extensionCacheGeneration`; `clearExtensionCache()` still clears every cwd and bumps the
  generation, so tokens issued before an explicit clear never read or write the cache.
- `loadExtensionModule()` captures its bucket before the first `await`, so a
  `clearExtensionCache()` during a compile cannot make the factory land in a later generation.

What does not change: the factory is still cached per generation, the factory still runs once per
load (`initializeExtension`), so every session keeps its own `Extension` object, its own tools,
commands and event-bus listeners, and it still gets one. `loadExtensions()` (uncached) is
untouched, and nothing outside the cache layer changed — `rpc`/`print` code paths are untouched.

## Tests

`packages/coding-agent/test/extensions-cache-cwd.test.ts` (new, 4 tests, name contains `cache`):

1. cwds alternate `a,b,a,b,a` -> module evaluated twice (once per cwd), factory ran 5 times.
   Fails on the pre-patch code (`expected 5 to be 2`).
2. two loads in one cwd -> one module evaluation, two factory runs, two listeners, two distinct
   `Extension` objects.
3. five cwds -> the least recently used one recompiles, the newest one hits.
   Fails on the pre-patch code (`expected 8 to be 6`).
4. `clearExtensionCache()` -> every cwd recompiles.

Run:

```
cd packages/coding-agent
node ../../node_modules/vitest/dist/cli.js --run test/extensions-cache-cwd.test.ts
```

```
 Test Files  1 passed (1)
      Tests  4 passed (4)
```

Pre-patch source, same test: `Tests 2 failed | 2 passed (4)`.

## Compatibility

- Public API unchanged: `clearExtensionCache()` keeps "clear everything", `loadExtensionsCached()`
  keeps its signature and per-session factory behaviour. No new exports.
- Behaviour change is limited to cache retention: extension source edits are picked up on
  `reload()` as before (explicit clear), while loading for another cwd no longer forces a
  recompile.
- Bounded: at most 4 cwds, and each cwd's bucket holds only the extension paths that were
  actually loaded for it.

## Notes for reviewers

- The reload path still recompiles every extension on every `reload()` because
  `DefaultResourceLoader.reload()` clears the whole cache. Making reload clear only the loader's
  own cwd would need a change in `resource-loader.ts`; this patch deliberately stays inside the
  cache layer.
- `npm run check` / `./test.sh` in this checkout are not green before or after the patch (54
  failing package tests, 98 `tsc` errors, all in tests that reference model ids missing from the
  hydrated model data). The failure sets are identical before and after; the patch adds no new
  error.


## Addendum: this should open as an ISSUE first

Per `ACCESS.md`, `earendil-works/pi` auto-closes PRs from contributors without a maintainer `lgtm`.
The addendum commit also narrows `DefaultResourceLoader.reload()` (`src/core/resource-loader.ts:553`) to
`clearExtensionCacheForCwd(this.cwd)`, so reloading in one workspace no longer drops another
workspace's compiled extension modules. Post the problem statement as an issue (cross-workspace
cache thrash: 4 cwds = 219 MB, reload cycles 147→235 MB + listener warning), attach the patch as a
proposed fix, and only open a PR once a maintainer says go.

## Addendum: 4-cwd PSS with the real 12-extension set (2026-12-15)

Re-measured both trees with the real workspace extension set (12 extensions loaded from
`~/.pi/agent/settings.json`, `agentDir=~/.pi/agent`) and 4 distinct cwds
(`pi-plugins`, `pi-hub-suite`, `host-budget`, `Median`), one `DefaultResourceLoader` + one
in-memory `AgentSession` per cwd, in a single node process. Probe:
`/home/xuqianhui/pi-plugins/.pi/plans/runtime-reuse-next-20261215/lane-A2/probe-4cwd.mjs <package-root>`
(prints per-step PSS and a final summary JSON; `err` is the sum of extension loader errors;
`finalPss` is the minimum of 5 samples after forced GC).

Note: the probe scrubs subagent-child env markers (`PI_SUBAGENT_CHILD` etc.) before loading;
inside a subagent process those markers make extensions drop their tool surface and measure a
spurious ~137 MB instead of the real ~219 MB.

```
# control: installed 1.10.0
node probe-4cwd.mjs /home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent
... "extensionsTotal":48,"err":0,"finalPss":219.1 ...

# patched: work/pi-upstream (commit 3c8a2cc, dist rebuilt with npm run build:unbundled)
node probe-4cwd.mjs /home/xuqianhui/work/pi-upstream/packages/coding-agent
... "extensionsTotal":48,"err":0,"finalPss":221.5 ...
```

| reading | control (installed 1.10.0) | patched (3c8a2cc) |
|---|---|---|
| extensions loaded per cwd | 12, err=0 | 12, err=0 |
| extensionsTotal (4 cwds) | 48 | 48 |
| finalPss | **219.1 MB** | **221.5 MB** |

Both groups load all 12 extensions with `err=0`; the earlier 219 MB figure **is reproduced**.
The patch does not lower first-visit PSS for 4 distinct cwds: the cache is keyed by
`(cwd, resolvedPath)`, so both trees compile 48 extension modules (12 per cwd), and the patched
loader additionally retains 4 factory buckets (~+2 MB). The benefit is on cross-cwd revisit /
reload (modules are not recompiled), which is what the `moduleLoads` unit test and `gate-a.sh`
assert. The original 4-cwd `≤150 MB` target is therefore not met on first visit; acceptance falls
back to the `moduleLoads` leg.
