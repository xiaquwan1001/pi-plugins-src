# pi-agent-handoff

[![npm](https://img.shields.io/npm/v/pi-agent-handoff?color=blue)](https://www.npmjs.com/package/pi-agent-handoff)
[![ci](https://github.com/xiaquwan1001/pi-plugins-src/actions/workflows/ci.yml/badge.svg)](https://github.com/xiaquwan1001/pi-plugins-src/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/pi-agent-handoff)](LICENSE)

Agent-initiated session handoff for the [Pi coding agent](https://github.com/earendil-works/pi): the
agent writes a self-contained brief, a `/new`-equivalent session swap happens by itself, and the brief
kicks off the replacement session.

![handoff](docs/demo.png)

*实机截图：交接完成后新会话的第一条消息就是上一个会话写的 brief（带 header 与「本会话由交接创建」提示），
模型直接接着干。*

```bash
pi install npm:pi-agent-handoff
```

Then the agent can call `session_handoff` (or you can type `/handoff-new <brief>`).

---

- [Why](#why)
- [What it does](#what-it-does)
- [Configuration](#configuration)
- [The `pi-subagents` bridge](#the-pi-subagents-bridge)
- [Security and limits](#security-and-limits)
- [Development](#development)

## Why

Long autonomous loops accumulate context until reasoning degrades. `/compact` keeps the same session
and summarizes history; sometimes the cleaner move is to start over with a **brief** — the work is
scattered, or the next chunk wants a clean context to fan out fresh subagents.

`/new` is a human command. Tools get an `ExtensionToolContext`, which has no `newSession`, and Pi
refuses to replace a session while the agent is running. Pi's own
[`examples/extensions/handoff.ts`](https://github.com/earendil-works/pi-coding-agent) generates a brief
and then stops in the editor for a human to submit.

This package closes that loop: the agent decides, the swap is automatic, and the new session starts
working immediately.

## What it does

**Tool `session_handoff({ brief?, goal?, done?, todo?, human? })`** — the single handoff entry point
(`pi-auto` no longer offers one of its own; its `auto_switch handoff` is a deprecated alias).

Brief source, in order:

- `brief` — a self-contained brief the model wrote (wins over the three facts below).
- `done` + optional `todo` / `human` — the batch facts for a finished batch whose project still has
  non-human work: the brief is composed here (`renewBrief`: what not to redo, what remains, what is
  blocked on a human, plus git log/status and file pointers). `done` alone is enough.
- all empty ⇒ the call is refused (`no-brief`) and nothing is archived or dispatched.

The audit log records both `via:"tool"` and `briefSource:"written" | "renew"`, so a composed brief is
distinguishable afterwards.

1. Validates the brief (self-contained by size, TUI mode, one handoff per run, 15 s debounce) and
   persists it to `state/agent-handoff/briefs/`.
2. Ends the run (`terminate: true`).
3. On `agent_settled` the extension dispatches its own `/handoff-new` command with
   `pi.sendUserMessage(..., { expandPromptTemplates: true })`.
4. The command calls `ctx.newSession({ parentSession, withSession })`; inside `withSession` it sends the
   brief to the **replacement** context, so the new session immediately runs one turn with the brief as
   its first user message.
5. Lineage lands in the new session header (`parentSession`), so `--resume` can walk back.

**Command `/handoff-new [brief text]`** — human entry point; no argument reuses the brief the model
just wrote. It is also pi-auto's orchestration entry (`pi-auto` settles and dispatches the same command),
so both channels sit behind the same gates: TUI-only, the 32 KiB brief ceiling and the 15 s debounce.

**Skill `agent-handoff`** — when to hand off, how to write a brief that survives the swap, and what the
swap drops.

Model-visible discovery: the tool carries a `promptSnippet` and guidelines, and the package ships the
skill, so agents in any project find it without being told.

## Audit log and the handoff record

Every exit of `/handoff-new` appends one JSON line to `state/agent-handoff/audit.log`
(`{ts, event, via, ...}`, same shape as `pi-auto`'s log): `dispatch` from each dispatch path with
`via: "command" | "tool" | "auto"` (typed/pi-auto command, the tool recording its brief, the
`agent_settled` self-dispatch), `refuse` with a machine-readable `reason`, and `swapped`.

That log is paired with `state/agent-handoff/last-handoff.json` — a cross-package record frozen with
`pi-auto`, shape `{fromPid, fromSessionId, cwd, at}`, written atomically and overwritten (only the last
handoff survives). It is written when a dispatch starts and read back by the replacement session at
`session_start`: a record for the same `cwd`, written by *this* process, naming a *different* session
means the swap really happened (`swapped` audit entry, then the file is deleted). That is the only
durable evidence — a session swap re-instantiates the extension in the same process, so nothing in
memory survives it. Records left by *another* process are the other half of the same protocol and belong
to `pi-auto` (`renew-handoff-done`); each side writes its own audit entry and neither steals the other's.

## Configuration

`$PI_CODING_AGENT_DIR/agent-handoff.json` (default `~/.pi/agent/agent-handoff.json`), or point
`PI_AGENT_HANDOFF_CONFIG` at a file. `/reload` picks up changes; a restart is not needed.

```json
{
  "minBriefChars": 40
}
```

| Field | Default | Meaning |
|---|---|---|
| `minBriefChars` | `40` | Lower bound for a brief; the upper bound is 32 KiB. |

The `switchPolicy` / `switchPromptTimeoutMs` / `switchTimeoutAnswer` fields of older config files are
**deprecated and have no effect on switching**: that answer belongs to `pi-subagents` now. They are still
parsed so an old file does not start erroring, but only the two timeout fields steer the *suggested*
snippet described below (`switchPolicy` is dropped — upstream has no such key, see the note further down).

## The `pi-subagents` bridge

If a session switch has outstanding background subagent work, `pi-subagents` asks what to do with it
("Stay here" / "Switch and take the work" / "Switch and leave the work here"). Only RPC mode gets a
timeout, so in TUI an unattended switch — exactly what a handoff is — would wait forever.

That decision is `pi-subagents`' own: upstream
[nicobailon/pi-subagents#3383](https://github.com/nicobailon/pi-subagents/pull/3383) added
`sessionSwitch.promptTimeoutMs` / `sessionSwitch.timeoutAnswer` (merged 2026-11-27, in releases after
0.90.0). **`policy` is not an upstream key**: it was dropped before the merge, and the validator accepts no
`sessionSwitch` key but those two — writing `policy` gets the *whole* subagent config rejected, so a file
with other fail-closed keys (`modelResponseAliases`, `checkpointBeforeDeadlineMs`, …) stops loading
altogether. **Requirement: a `pi-subagents` version new enough to include #3383** — check the version in the
installed `pi-subagents/package.json` (the probe reports it), and upgrade with
`pi install npm:pi-subagents`.

This package only **detects and advises**; it never edits another package's files and never sets another
package's environment variables. At `session_start`, when the session is unattended
(`PI_AUTO_HANDOFF=auto` or a pi-auto boot session) or a handoff already happened in this project, it
looks at the installed `pi-subagents` once (read-only, cached for the process) and notifies once:

- **install predates #3383** — "merged upstream, not released yet; with background subagents running, do
  not hand off unattended" (the switch select has no timeout there). Wait for the release, or keep a human
  at the TUI for the swap.
- **#3383 present but no bounded answer configured** — the notification carries a copy-pasteable snippet
  (it uses `agent-handoff.json`'s `switchPromptTimeoutMs`, default 180000 ms; drop it to 5 s if you want an
  unattended swap to answer almost immediately)
  for pi-subagents' own config
  (`$PI_CODING_AGENT_DIR/extensions/subagent/config.json`, default `~/.pi/agent/extensions/subagent/config.json`):

  ```json
  { "sessionSwitch": { "promptTimeoutMs": 180000, "timeoutAnswer": "take" } }
  ```

  `promptTimeoutMs` is what decides it: `0`/absent leaves the select unbounded (that is the old
  behaviour), so `timeoutAnswer` on its own answers nothing. After the deadline `"take"` carries the work
  into the replacement session, `"leave"` stops it here, `"stay"` cancels the switch. 5000 ms = a human at
  the TUI still sees the prompt, an unattended switch waits at most five seconds. Nothing is written for
  you — edit that file (or use pi-subagents' own settings UI) and start a new session.
- **#3383 present and a bounded answer configured** — silent.

> **Changing `settings.packages` (or the `pi-subagents` version behind it) needs a restart of pi, not
> `/reload`.** `/reload` re-imports extensions it already knows about; the module graph of the package that
> is already loaded stays as it was, so the running process keeps the old copy (and the old, or missing,
> `sessionSwitch` validation) until pi is restarted. Restart, then check `pi-subagents/package.json`.

The hint is also appended to `state/agent-handoff/pi-subagents-bridge.log`. It is advice, never a gate:
a handoff always runs (blocking on a file this package does not own is the coupling the old bundled
patcher created, and it is gone).

## Programmatic API (for other packages)

Two layers, both without touching a session themselves:

- `pi-agent-handoff/handoff-api` — pure validation: `capability(facts)` (structural gates
  `child-process` / `not-tui` carry no `retryAt`; time windows `debounce` / `same-session` do) and
  `submit(facts, {brief})` (`no-brief` / `brief-too-short` / `brief-too-large` / `child-process` /
  `not-tui` / `used-this-run` / `debounce` / `same-session`). The reason words are the ones the audit
  log uses, so a caller can read `audit.log` without translating.
- **the process-local service** registered at `globalThis[Symbol.for("pi.handoff.provider")]`
  (`src/provider.ts`): `{ version: 1, capability(ctx), submit(ctx, input) }`. `submit` takes
  `kind: "tool" | "renew" | "auto"`; for `renew`/`auto` it composes the brief here
  (`src/brief-compose.ts`), archives it, stamps the debounce clock and queues the pending dispatch that
  this extension performs on `agent_settled`. Callers only learn "accepted / refused (reason)".

Why it exists: `pi-auto` used to infer capability from "is `/handoff-new` in the command table" (true in
`rpc` sessions that cannot swap at all — hub / pi-web always spawn `pi --mode rpc`, the 2026-12-10
silent-failure shape) and to keep its own pending/confirm state machine next to this one. Capability,
brief composition, pending and confirmation belong to the package that implements the handoff.

Other providers (for example a hub-side handoff service) register the same symbol; callers do not change.

## hub provider (`PI_HUB=1`)

When a session is hub-managed (`PI_HUB=1`) and not TUI, `capability()` asks the hub for
`GET /v1/handoff`; a 200 flips the capability to `{available: true, provider: "hub", mode: "rpc"}`
(probe cached 60 s). `submit()` then validates the brief with the same gates as the TUI path and posts
`POST /v1/handoff {from, cwd, brief, goal, kind, stopOld: true}` — the hub creates the replacement session,
posts the kickoff and aborts the old one (idle, not killed). That is the whole handoff; this process keeps
no pending state. Audit rows carry `provider:"hub"`, `toSessionId`, `parentId`, `briefHash`, `dedupe`.

Endpoint: `PI_HUB_URL` (injected by hub ≥ v0.23.1 for every spawned session) >
`~/.config/pi-hub/listen.json` > the loopback default port. The file fallback only matters for older hubs,
because a one-shot `serve --port N` does not write `listen.json`.
Token: narrow `PI_HUB_TOKEN` (injected by hub) > `~/.config/pi-hub/token`.
An older hub without the route answers 404 and the capability stays `not-tui`: an explicit failure with
an archived brief, never a fake success.

## Security and limits

- Session replacement only happens in interactive (TUI) sessions; print and RPC modes get a clear error.
  The refusal is not silent and does not cost the brief: the tool archives it under
  `state/agent-handoff/briefs/` and writes a `via:"tool"` `refuse reason=not-tui` audit line. This matters
  because hub / pi-web sessions always run `pi --mode rpc`, so unattended sessions have no handoff channel
  at all — `pi-auto` 2.2.3 refuses `auto_switch handoff` up front in those modes instead of dispatching.
- Subagent child processes never register the tool: a child must never replace its parent's session.
- Briefs are written to disk — treat `state/agent-handoff/briefs/` as sensitive (they contain paths,
  and whatever the model decided to quote).
- A handoff drops foreground commands and subagent bindings. Disk-backed timers and background commands
  (`pi-auto` `auto_timer` / `auto_bg`) live in the same process under the same pid, so they survive the
  swap and can still wake the replacement session; background async subagents follow the work when the
  pi-subagents `timeoutAnswer` above says `take`. Handing off unattended with background subagents on a
  `pi-subagents` that predates #3383 waits on its select forever; the session-start hint says so.
- The tool cannot be undone: the previous session is not resumed automatically (it stays on disk and in
  `--resume`).

## Development

```bash
npm install
npm test          # fake-host unit tests, no Pi process needed
npm run check     # the extension module imports cleanly
npm run pack:dry
npm run validate  # all three
```

Layout: `extensions/pi-agent-handoff.ts` (tool + command), `extensions/pi-subagents-support.ts`
(read-only pi-subagents capability probe), `skills/agent-handoff/` (model-facing guidance), `test/`
(fake-host harness + probe fixtures).

## License

MIT
