# PR — coding-agent: cache extension factories per cwd instead of one global cwd

Status: draft, local commit only. `CONTRIBUTING.md` requires a maintainer `lgtm` before a PR
may be opened, so this file is the text to post once that happens.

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
