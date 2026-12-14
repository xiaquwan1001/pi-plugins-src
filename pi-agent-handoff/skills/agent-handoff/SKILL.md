---
name: agent-handoff
description: Hand work to a fresh Pi session with a self-contained brief when context is full or work is scattered.
---

# Agent handoff（把活交给一个全新会话）

Tool: `session_handoff(brief, goal?)`. It ends the current run, opens a brand-new session
(`/new` equivalent, lineage recorded in the session header as `parentSession`), and kicks it off from
`brief` — by default with a pointer to the brief's file (see "What the replacement session actually
receives" below). Human entry point:
`/handoff-new [brief text]`.

## When to use it

1. **Context is nearly full** and a large independent chunk of work remains (a handoff beats
   compaction: the new session starts clean instead of carrying a lossy summary).
2. **Work becomes scattered**: next steps are unrelated cleanups/debugs that want a clean context to
   fan out subagents.
3. **The thread already converged**: conclusions and files are written down, and continuing here only
   adds noise.

Do **not** use it when this run can finish the job, when a continuation is already scheduled in this
process, or while foreground subagents are bound to this session — a session swap drops those
scheduled continuations and foreground bindings. Background async subagents follow the work when
`pi-subagents` allows it (see below).

## Writing the brief

The new session cannot see this conversation, so the brief must be self-contained:

- background and decisions already made (including rejected approaches, so they are not retried)
- absolute paths of files/directories, current branch and HEAD, uncommitted changes
- to-do list, and how each item is verified (command / acceptance check)
- boundaries: what must not be touched, where drafts and artifacts live

If it does not fit, write the long form to a file and pass the path. Limits: `minBriefChars`
(default 40) up to 32 KiB; every brief is also persisted under
`$PI_CODING_AGENT_DIR/state/agent-handoff/briefs/` for audit.

## What the replacement session actually receives

`agent-handoff.json` `kickoffMode` decides the first message:

- `"pointer"` (default): the brief's absolute path plus "this is material, not a to-do list — plan
  first (subagents? lanes? which premises to verify?), read the file before acting". Nothing from the
  brief body is copied into it.
- `"full"`: the brief verbatim as the first message (the 0.10.x behaviour).

So do **not** compress the brief to keep the kickoff short — the kickoff is short by construction.
Write the background, decisions, paths, to-dos, pitfalls and acceptance checks in full; the next session
reads them when *it* decides to (which is the point: a detailed to-do list in the first message makes the
new session start executing instead of planning). The pointer is only sent if the file really exists; a
failed write falls back to the full brief.

## After the handoff

The replacement session gets one kickoff message that ends with a reminder: schedule your own
continuation if more autonomous rounds are needed — the previous session's timers died with it (timers
are bound to the `sessionId` that created them, so a new session inherits none of them). Pick the
channel that matches the wait: `auto_timer({after:"25m", note:"…"})` from `pi-auto` for "come back in
25 minutes", `auto_bg({command:"…"})` when you are waiting for a command to finish, and this package's
own `session_handoff` again when the new context fills up. Do not write to the old session again.

## The `pi-subagents` deadlock (important)

When a session switch has outstanding subagent work, `pi-subagents` shows a TUI select
("Stay here" / "Switch and take the work" / "Switch and leave the work here"). Only RPC mode passes a
timeout, so an unattended handoff would block forever on that prompt.

`pi-agent-handoff` does not fight that prompt; the policy belongs to `pi-subagents`:

- upstream nicobailon/pi-subagents#3383 added `sessionSwitch.promptTimeoutMs` / `timeoutAnswer`
  (merged 2026-11-27, released after 0.90.0). `pi-subagents` must be new enough to include it;
- set `sessionSwitch.promptTimeoutMs` + `sessionSwitch.timeoutAnswer` in pi-subagents' own config
  (`$PI_CODING_AGENT_DIR/extensions/subagent/config.json`): only after that deadline is the select answered,
  and `"take"` carries background work into the replacement session while `"leave"` stops it here. `policy`
  is not an upstream key — it is rejected, and a rejected `sessionSwitch` takes the whole config with it;
  `timeoutAnswer` alone (no `promptTimeoutMs`) answers nothing;
- on an install that predates #3383, do not hand off while background subagents are running: the select
  has no timeout and the replacement session never starts.

This package only probes the installed copy (read-only, once per process) and prints the advice at
session start when the session is unattended or was created by a handoff. It never edits another
package and never sets `PI_SUBAGENTS_SWITCH_*`; `agent-handoff.json` `switchPolicy` is a deprecated
field that is parsed and dropped (the two timeout fields only feed the suggested snippet).
