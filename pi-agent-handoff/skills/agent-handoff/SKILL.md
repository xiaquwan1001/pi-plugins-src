---
name: agent-handoff
description: 交接/新会话：上下文满、活散了或本批做完还有下一批时，把自包含 brief 交给全新 Pi 会话继续做，别让会话空等。
---

# Agent handoff（把活交给一个全新会话）

Tool: `session_handoff({brief, goal?, model?})`. It ends the current run, opens a brand-new session
(`/new` equivalent, lineage recorded in the session header as `parentSession`), and kicks it off from
`brief` — plus optional `acceptance` (executable verification criteria); every brief automatically carries
a closing section with the taskboard snapshot (active tasks + compact progress/checkpoint summary +
next marker once, with checkpoint summary), acceptance criteria and auto-collected unclosed items
(dirty worktree with an explicit 「另有 N 项未列出」 when >10 entries / tasks missing acceptance / next
marker pointer only), or a pointer to the brief's file (see "What the replacement session actually
receives" below). A written `brief` plus `human` merges `human` into `## 卡人的项（不要再试，等用户）`;
an acceptance section already present in the brief body suppresses the 「未显式给出 acceptance」 prompt.
Optionally set `model: "provider/model-id"` to select the replacement session’s model before kickoff.
Use an exact configured model (e.g. `anthropic/claude-sonnet-4-5`); omit it to keep normal selection.
It does not change Pi’s configured default.
Human entry point:
`/handoff-new [brief text]`.

## When to use it

1. **Context is nearly full** and a large independent chunk of work remains (a handoff beats
   compaction: the new session starts clean instead of carrying a lossy summary).
2. **Work becomes scattered**: next steps are unrelated cleanups/debugs that want a clean context to
   fan out subagents.
3. **The thread already converged**: conclusions and files are written down, and continuing here only
   adds noise.
4. **A batch is finished and the project still has non-human work** that should continue now: hand
   off with `{done, todo, human}` instead of just ending the turn. A bare stop leaves the session
   idle until hub reaping/watcher runs (minutes of idle time) and, when the watcher workspace is not
   enabled, can bury the work entirely. If you can keep working in this same session, keep
   going; if you are ending it with work left, hand off now.

Do **not** use it when this run can finish the job, when a continuation is already scheduled in this
process, or while foreground subagents are bound to this session — a session swap drops those
scheduled continuations and foreground bindings. Background async subagents follow the work when
`pi-subagents` allows it (see below).

## Ending a turn/batch: three exits (do not mix them)

| Situation | Call | Effect |
|---|---|---|
| Fresh session should continue **now** (context near full, work scattered, batch done + non-human work left) | `session_handoff({done, todo, human})` | New session starts immediately from the brief; current run ends |
| Intentionally leave intent only, no replacement now (process exits, `handoff-watch` may pick it up when the workspace is enabled) | `auto_switch({action:"off", next, todo, human})` | Writes a next-batch marker; does **not** swap sessions |
| Truly done, or only a human/approval/environment gate is left | `auto_switch({action:"off", note:"…"})` | Ends this session's autonomous loop; no replacement |

In hub-managed sessions (`PI_HUB=1`, `pi --mode rpc`) the hub's generic sessions API
(`GET/POST /v1/sessions` + `POST /v1/sessions/:id/prompt`/`abort`) is the handoff channel, so
`session_handoff` works there too. The "TUI-only / not-tui" refusal means neither a TUI nor a reachable hub
provider is available; then write the brief into the project and `off`.

Before ending any turn while the project still has work: continue in this session, or pick one of
the three exits above. Do not return a bare "done" while the next batch is still waiting.

## Writing the brief

**`human` field contract**: only put an *empirically verified* blocker that physically or permission-wise
requires a human (the new session must not retry it). Never turn a single failed probe into a human gate
(e.g. “USB device gone / needs plugging in or power” was once a reboot window, not a human action). If it is
not verified yet, write it in `todo`/`next` marked 「待核实」 instead of `human`, and include the evidence and
the exact human action needed when you do use `human`.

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

- `"pointer"` (default): the brief's absolute path only. Nothing from the brief body is copied into it.
  (Shared with `pi-peer-agent`'s spawn kickoff via `pi-plugin-kit`; both deliver a file pointer, never a pre-injected brief.)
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

Never silently stop with work left. At the end of each turn follow the `agent-handoff` skill's exit
table: continue, `session_handoff({done,todo,human})`, or
`auto_switch({action:"off", next, todo, human})` / bare `off` only when truly done.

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
