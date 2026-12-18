Both asks here are still open on main (`c429592e`, v1.8.0): `session-manager.ts` has no `flock`/lockfile/lease, and `_rewriteFile()` is still `openSync(..., "w")`.

One structural note that may explain why a pre-open hook never happened: on the startup path the session is opened before extensions exist — `main.ts:751` `createSessionManager(...)` (load, migrate, first append), `:796` `resolveCliPaths(parsed.extensions)`. A cancellable "before open" event therefore needs the startup order changed (resolve extension paths -> minimal runner -> open session), whereas a core-side lease would fit inside `createSessionManager` directly.

I re-checked the append path and the extension-side gap in #12266, including the `_rewriteFile()` truncation case, which is the one that actually drops another writer's lines rather than branching them.

If an owner/lease were ever added, is `SessionManager` the intended home, or would you rather keep session ownership out of core?

AI-assisted comment: the code reading and measurements were done here; the text was drafted with a coding agent.
