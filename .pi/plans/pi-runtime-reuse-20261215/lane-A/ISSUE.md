# Issue draft — earendil-works/pi: cross-workspace extension cache thrash

**状态（2026-12-15 更新）：按所有者决定直接发 PR（不是 issue）→ https://github.com/earendil-works/pi/pull/13177**
（fork `xiaquwan1001/pi`，分支 `fix/extension-cache-per-cwd`；本文件保留为问题陈述/issue 备用稿。）

Per `CONTRIBUTING.md` (`lgtm` gate; PRs from unapproved contributors are auto-closed) this should
be posted as an **issue** first, with the patch attached/proposed. Only open a PR after a
maintainer gives `lgtm`. Local patch: `0001-fix-coding-agent-cache-extension-factories-per-cwd-w.patch`
(in this directory), commit `3c8a2cc` in `work/pi-upstream` (not pushed, no fork yet).

## Title

```
Extension module cache is a single global cwd slot: switching cwd recompiles all extensions and reload() drops other workspaces
```

## Problem

`packages/coding-agent/src/core/extensions/loader.ts` keeps the compiled-extension cache in one
global cwd slot:

```ts
let extensionCacheCwd: string | undefined;          // loader.ts:136
function useExtensionCacheCwd(cwd) {                // loader.ts:151
  if (extensionCacheCwd !== undefined && !pathsEqual(extensionCacheCwd, resolvedCwd)) {
    clearExtensionCache();                          // loader.ts:154
  }
  ...
}
```

`loadExtensionsCached()` calls this on every load, and `loadExtensionModule()` compiles through
`createJiti(..., { moduleCache: false })` (loader.ts:605 pre-patch). Consequences for a process
that creates one `DefaultResourceLoader` per session across workspaces (e.g. a multi-workspace
host):

1. Loading extensions for cwd B clears cwd A's compiled factories; alternating workspaces
   recompiles every module each time.
2. `DefaultResourceLoader.reload()` calls `clearExtensionCache()` (resource-loader.ts:553), so
   reloading in workspace A throws away workspace B's compiled modules too.
3. Repeated reloads accumulate event-bus listeners in our probe
   (`MaxListenersExceededWarning: subagent:async-complete 11`).

## Measurements

Probe (8 sessions over 4 workspaces, tiny `-e` extension per loader, top-level evaluation counter):

| step | before | after patch |
|---|---|---|
| 8 session inits over 4 cwds (module evaluations) | 1,2,3,4,5,6,7,8 | 1,2,3,4,4,4,4,4 |
| 3 reloads of one session (same counter) | 9,10,11,12 | 4,5,6,7 |
| PSS after run | 197.5 MB | 193.8 MB |

Real 12-extension set, 4 distinct cwds, one `DefaultResourceLoader` + in-memory `AgentSession`
each (probe scrubs `PI_SUBAGENT_*` env): **219.1 MB (control 1.10.0) vs 221.5 MB (patched)**.
This first-visit probe does **not** show a PSS win: the cache is keyed by `(cwd, resolvedPath)`,
so both trees compile 48 extension modules and the patched tree additionally retains 4 factory
buckets (~+2 MB). The measured win is cross-cwd revisit/reload not recompiling (the
`moduleLoads` column above), which is what the new test asserts. We previously reported a 219 MB
4-cwd reading as "per-workspace leak"; in the reproducible clean-env measurement both trees are
~220 MB, so do not expect a first-visit memory drop from this patch.

## Proposed change

- `loader.ts`: cache becomes `Map<cwd, Map<resolvedPath, factory>>`, LRU-bounded
  (`EXTENSION_CACHE_MAX_CWDS = 4`). `clearExtensionCache()` still clears all cwds and bumps the
  generation; tokens remain `{cwd, generation}`; an evicted bucket is recreated for an in-flight
  load; the bucket is captured before the first `await`.
- `resource-loader.ts`: `reload()` calls new `clearExtensionCacheForCwd(this.cwd)` so reloading in
  one workspace no longer drops other workspaces' modules. (Explicit `clearExtensionCache()`
  semantics are unchanged.)
- New tests `packages/coding-agent/test/extensions-cache-cwd.test.ts` (5 cases: alternating cwds
  evaluate once per (cwd,path); same-cwd loads share module but get distinct factories;
  LRU eviction; `clearExtensionCache()` clears all; reload in one cwd keeps the other cached).
- Factory caching is unchanged: each session still gets its own `Extension` instance/tools/
  commands/listeners; `loadExtensions()` (uncached), `rpc`/`print` paths and public API are
  untouched.

## Validation

- New test: 5 passed on patched tree; 3 failed / 2 passed on the pre-patch tree (negative control
  via a throwaway worktree with the patch reversed).
- `npm run check` / `./test.sh` in this checkout have pre-existing failures unrelated to the
  patch (54 package tests, 98 `tsc --noEmit` errors in tests referencing model ids absent from the
  hydrated model data); the failure sets are identical before and after, and the changed files
  add none.

## Notes / open questions

- Patch touches only `src/core/extensions/loader.ts`, `src/core/resource-loader.ts`, and the new
  test.
- Happy to rework naming/eviction limits or split the reload change into a separate patch per
  maintainer preference.
