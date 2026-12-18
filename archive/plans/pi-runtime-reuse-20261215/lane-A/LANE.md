# LANE A — pi upstream: extension module cache keyed per cwd

Repo: `/home/xuqianhui/work/pi-upstream` (branch `main`, base commit `2126569`, patch commit
`60d7bf4`). Package: `packages/coding-agent`. Local commit only — **nothing pushed**.

## 1. What changed and why

Before: the extension module cache was a **global single cwd slot**. Loading extensions for a cwd
that differed from the last one called `clearExtensionCache()`, and every compile went through
`createJiti(..., { moduleCache: false })`. A process serving several workspaces therefore
recompiled every extension module on each cwd switch and dropped the factories of the workspace it
had just loaded (REPORT §3.1).

After (all in `packages/coding-agent/src/core/extensions/loader.ts`):

| what | file:line (post-patch) |
|---|---|
| bound: `EXTENSION_CACHE_MAX_CWDS = 4` | `loader.ts:142` |
| cache is `Map<cwd, Map<resolvedPath, factory>>` | `loader.ts:144-145` |
| `clearExtensionCache()` still clears every cwd and bumps the generation | `loader.ts:152-155` |
| LRU bucket lookup/creation + eviction (recreated for an in-flight load) | `loader.ts:162-180` |
| token creation registers/touches the bucket | `loader.ts:182-186` |
| bucket captured before the first `await`, read + write through it | `loader.ts:611, 636` |
| per-load token (unchanged call site) | `loader.ts:734` |
| `moduleCache: false` per compile (unchanged, deliberate) | `loader.ts:627` |

Preserved behaviour:

- **module evaluated once** per (cwd, resolved path) per generation;
- **factory runs once per load** — caching a module does not cache an `Extension`, so each session
  keeps its own tools/commands/listeners (`initializeExtension`, `loader.ts:661`);
- `clearExtensionCache()` is still "drop everything"; tokens issued before it never read or write
  the cache again (generation mismatch);
- `loadExtensions()` (uncached path), `rpc`/`print` code paths: untouched;
- bounded: at most 4 cwds, each holding only the paths actually loaded for it.

Diff: 2 files, +181/−26 (`git show --stat 60d7bf4`). `git format-patch -1` output is
`0001-fix-coding-agent-cache-extension-factories-per-cwd-w.patch` in this directory.

## 2. Readings (really run)

Probe: 8 sessions over 4 workspaces, each session creates one `DefaultResourceLoader` (temp
`agentDir`, one `-e` extension path) and calls `reload()` once; then one session is reloaded 3
more times. The counter is a top-level increment inside the extension module (module evaluations
of the same file), plus `/proc/self/smaps_rollup` PSS. Same vitest probe file on both trees
(worktree at base commit = before).

| step | before | after |
|---|---|---|
| 8 session inits over 4 cwds (moduleLoads) | 1,2,3,4,5,6,7,8 | 1,2,3,4,4,4,4,4 |
| 3 reloads of one session (moduleLoads) | 9,10,11,12 | 4,5,6,7 |
| PSS after the run | 197.5 MB | 193.8 MB |

- Session-init column: fixed — evaluations track distinct workspaces, not sessions.
- Reload column: **not fixed inside this lane** — `DefaultResourceLoader.reload()` calls
  `clearExtensionCache()` (`src/core/resource-loader.ts:553`), an explicit clear, which still
  drops all cwds by design. That file is outside the lane's file domain.

New test file, patched tree (command in §3): `Tests 4 passed (4)`.
Same test file, pre-patch source (gate step B): `Tests 2 failed | 2 passed (4)`, with
`expected 5 to be 2` and `expected 8 to be 6` — the discriminating assertions are the ones that
count module evaluations.

Package suite (`node .../vitest/dist/cli.js --run` in `packages/coding-agent`):

| tree | test files | tests |
|---|---|---|
| before patch | 14 failed / 362 passed / 6 skipped | 54 failed / 3229 passed / 53 skipped (3336) |
| after patch | 14 failed / 363 passed / 6 skipped | 54 failed / 3233 passed / 53 skipped (3340) |

Failure file sets are identical (`diff` of the FAIL lists: empty); +4 passing = the new test file.
The 54 failures are environmental (no provider API key, model ids in tests absent from the
hydrated model data) and pre-date this change.

Extension-related files only: `Tests 121 passed | 8 skipped (129)` across
`extensions-discovery`, `extensions-runner`, `extensions-cache-cwd`, `compaction-extensions`,
`mcp-extension`.

Static checks: `npx biome check` on both changed files → clean. `npx tsc --noEmit` at the repo
root: 98 errors both before and after this patch (all in test files about model ids), no error in
the changed files.

## 3. How to rerun

Prerequisites (once): `npm install --ignore-scripts`, `npm run build:offline` (after
`npm --prefix packages/ai run hydrate-model-data`), because extension tests compile extensions
through jiti and resolve workspace packages from `dist/`.

```
# gate: 0 green / 1 red / 2 SKIP (missing prerequisites)
/home/xuqianhui/pi-plugins/.pi/plans/pi-runtime-reuse-20261215/lane-A/gate-a.sh

# the new test alone
cd /home/xuqianhui/work/pi-upstream/packages/coding-agent
node ../../node_modules/vitest/dist/cli.js --run test/extensions-cache-cwd.test.ts

# package suite
node ../../node_modules/vitest/dist/cli.js --run
```

`gate-a.sh` does three things: (A) runs the new test on the patched tree, (B) rebuilds the
pre-patch source in a throwaway `git worktree` with `git apply -R 0001-*.patch` and requires the
same test to be red, (C) static checks (no global cwd slot, `EXTENSION_CACHE_MAX_CWDS` present,
patch only touches `src/core/extensions/**` + `test/**`).

Why not `git stash` for the negative control: the repo's `AGENTS.md` forbids `git stash`
("destroys other agents' work"), and a stash would also hide the in-progress files of any other
session in the same checkout. `git apply -R` in a separate worktree produces the identical
pre-patch source without touching this checkout — verified: the worktree's `loader.ts` contains
`extensionCacheCwd` and the test goes red there.

Last gate run: exit 0, 4.3 s (`Tests 4 passed (4)` / `Tests 2 failed | 2 passed (4)`).

## 4. Not verified / open items

1. **Reload path still recompiles.** `resource-loader.ts:553` clears the whole cache on every
   `reload()`. Meeting PLAN acceptance (b) "`moduleLoads` does not grow with reloads" needs that
   line to clear only the loader's own cwd (e.g. a `clearExtensionCacheForCwd(cwd)` API called
   from `reload()`), which is outside this lane's file domain. Escalated to the parent; the patch
   here deliberately does not touch it.
2. **PSS numbers are from a probe with one tiny extension per cwd.** The 27-40 MB/workspace
   figure needs re-measuring with the real extension set of a workspace; the probe above shows the
   mechanism, not the magnitude.
3. `npm run check` / `./test.sh` are not green in this checkout (98 `tsc` errors, 54 package test
   failures, both pre-existing and unchanged by the patch). `CONTRIBUTING.md` asks for both to
   pass before a PR; they cannot be satisfied here without fixing unrelated model-data drift.
4. The hub-side effect (one host, several workspaces) is not verified end-to-end; only the loader
   behaviour is.

---

## Addendum (2026-12-14, parent): reload() now uses a per-cwd clear — the (b) leg is met in the corrected form

A's first round stopped at the lane boundary and reported the reload leg as unmet
(`DefaultResourceLoader.reload()` called the global `clearExtensionCache()` at
`src/core/resource-loader.ts:553`). The parent lifted the file-domain restriction (the reload call
site is the whole point of the leak) and implemented it in the same commit:

- `packages/coding-agent/src/core/extensions/loader.ts`: new export
  `clearExtensionCacheForCwd(cwd)` — deletes exactly one cwd bucket; full `clearExtensionCache()`
  keeps clearing everything and bumping the generation.
- `packages/coding-agent/src/core/resource-loader.ts:553`: `reload()` now calls
  `clearExtensionCacheForCwd(this.cwd)` (2 lines changed, import updated).
- `test/extensions-cache-cwd.test.ts`: 5th test — `clearExtensionCacheForCwd` drops one workspace,
  **leaves the other cached**, and full clear still drops both. Suite now 5/5 (was 4/4).

**Acceptance (b) restated**: the original wording "moduleLoads does not grow across reloads" was
wrong for the reloading workspace itself — a reload *must* recompile its own cwd (that is how code
changes are picked up). The property that matters is **cross-workspace**: `reload()` in workspace A
must not invalidate workspace B's compiled modules. That is what the 5th test asserts, and it is
red on the pre-patch tree (gate step B: 3 failed / 2 passed).

Readings after the addendum (`lane-A/gate-a.sh`, run by the parent):

```
== A. patched tree           Tests  5 passed (5)
== B. negative control       Tests  3 failed | 2 passed (5)   (pre-patch, HEAD~1 tree)
GATE A: PASS   (rc=0)
```

Patch regenerated: `0001-*.patch` (3 files, +213/−28, commit `3c8a2cc`). 2026-12-15: direct PR
#13177 was auto-closed (unapproved contributor) and its fork branch deleted; the process-correct
first step is now issue #13179 (contribution proposal, auto-closed pending maintainer triage).
Next action: wait for maintainer reopen/`lgtm`, then re-push the branch and open the PR from
`PR.md`.
