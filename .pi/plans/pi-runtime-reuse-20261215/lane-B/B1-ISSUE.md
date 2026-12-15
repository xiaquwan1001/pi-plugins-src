# Issue question draft — pi-subagents: ambient extensions for in-process foreground children

Target: `nicobailon/pi-subagents`. Intent: **question/issue only, no PR** (upstream has no context
for our local plugins, so ask whether they want to adapt this at all).

## Title

```
Question: should in-process foreground children be able to load host ambient extensions?
```

## Body

Hi — question rather than a PR.

In our environment we run host extensions such as a session write-guard from the parent session.
Foreground (in-process) child sessions are created with `noExtensions: !launch.ambientExtensions`,
so those host extensions never run for foreground children, and the child's session file gets no
claim/owner pointer.

We prototyped an explicit opt-in in our fork:

- read `PI_SUBAGENTS_FOREGROUND_AMBIENT_EXTENSIONS` (`1` / `true` / `on`) per launch in
  `src/runs/shared/child-launch.ts`;
- foreground children load host ambient extensions only when set; default stays `off`, runner
  children unchanged, explicit `extensions` / `denyExtensions` still win.

Measured on a 12-extension host, one foreground child:

| case | marginal PSS | child startup |
|---|---|---|
| `off` (default), same cwd | 0–0.3 MB | 4–8 ms |
| `on`, same cwd | 0.2–1 MB | 20–70 ms (first child 66 ms) |
| `on`, child cwd differs (first) | ~+10 MB | ~90 ms with healthy keyring; ~5 s when a host extension hits a 5 s keyring timeout in `session_start` |

Questions for maintainers:

1. Would you consider an opt-in switch for foreground children loading ambient extensions, or is
   this intentionally out of scope and better handled by the host/plugin?
2. If in scope, do you prefer this env var / a launch option / a per-agent config field? We can
   shape a PR to whatever API you prefer.
3. If out of scope, any recommendation for how a host extension should guard in-process children
   without loading the full ambient extension set?

Context: upstream `28279088`. We are not asking to change default behaviour; just want to know
whether an opt-in PR would be welcome before sending one. Thanks!
