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
Use an exact configured model (e.g. `anthropic/claude-sonnet-4-5`); omit the field to keep normal selection (Hub inherits the current model and reports an explicit fallback if it cannot apply it).
Never pass an empty string. If your client requires a value, use the full current `provider/model`
when keeping that model is appropriate.
It does not change Pi’s configured default.
Human entry point:
`/handoff-new [brief text]`.

**Taskboard workers:** use the reporting commands in the current brief, not the project exits below.
If the reminder offers worker handoff and authorized work and budget remain, call `session_handoff`
alone. Omit the model. Include progress, evidence, remaining budget, boundaries and next steps, not
old reporting commands or credentials. Stop when accepted. The replacement must first verify the new
binding with the heartbeat in its fresh brief. Never re-claim, delegate or block just because of the
context limit. If handoff is unavailable or uncertain, report the gap; do not write a shared handoff file.

## When to use it

1. **Context is nearly full** and a large independent chunk of work remains (a handoff beats
   compaction: the new session starts clean instead of carrying a lossy summary).
2. **Work becomes scattered**: the next phase needs a clean context and a fresh plan.
3. **The thread already converged**: conclusions and files are written down, and continuing here only
   adds noise.
4. **A batch is finished and the project still has non-human work** that should continue now: hand
   off with `{done, todo, human}` instead of just ending the turn. A bare stop leaves the session
   idle until hub reaping/watcher runs (minutes of idle time) and, when the watcher workspace is not
   enabled, can bury the work entirely. If you can keep working in this same session, keep
   going; if you are ending it with work left, hand off now.

Finish here if possible. Settle foreground work before switching. If a continuation is already scheduled,
check who will receive it before starting another one.
For each outstanding task include its owner, write scope, Git revision and local changes, last verified
result and how to check progress. Record the task ID, attempt, transport and actual worker session or
run ID from the dispatch receipt. A brief grants neither a lease nor permission to launch more workers.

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

## If the tool refuses the handoff

If the result explicitly says the task was **not dispatched** and asks for a correction, the current
session still owns the work. Within the existing authorization and budget, correct the indicated field,
keep the other arguments, and immediately call `session_handoff` **once, on its own**. Do not wait for a
user nudge. Do not substitute another model if the target was required.

If the retry fails, delivery is uncertain, or the request was already accepted, check the handoff audit
and replacement session before doing anything else. Do not resubmit blindly or re-dispatch the work.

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

Read the brief first. Check the handoff audit, current branch, working tree and actual deliverables.
Do not run the same work in the old and replacement sessions. If ownership is unclear, inspect only.

| Work in progress | Check before continuing |
|---|---|
| Taskboard worker | Match the brief to `taskboard show <id> --json`: task ID, attempt, state, transport and worker. For headless use the **current** `task.report.session`, not the dispatcher’s `sessionId` or a superseded `runId`. A `dispatch.handoff` changes the worker without changing the attempt. |
| Peer session | Check its session ID, latest report and artifacts. A quiet session is not proof of completion. |
| Auto timer or background command | If available, use `auto_timer({action:"list"})` or `auto_bg({action:"list"})` and check logs. A missing wakeup does not mean the command stopped. |
| Existing pi-subagents job | Check saved receipts for the originating session, latest run ID and any continuation. Do not reopen the old session to check status. |

### Verify the work before dispatching again

An attempt number can repeat after a retry. Compare the actual worker receipt, not just the number.
For a completed headless task, check `taskboard report <id>` against the task evidence, acceptance
criteria, Git commit and local diff. A missing report is not a reason to rerun. Leave active or
uncertain work alone. After failure, check partial output, side effects and later attempts first.

Only an authorized dispatcher may assign the remaining work or request an independent review.
Use local `taskboard dispatch --transport headless` only after checking that automatic dispatch is off,
no writer overlaps and all eligible tasks and probes are authorized. Preview with `--dry-run --json`;
this runs probes but does not reserve a task. If local execution is unavailable, report the gap rather than changing transports.

### Existing pi-subagents runs

For a TUI switch with pending jobs, check the [session-switch settings](../../README.md#the-pi-subagents-bridge).
Only the originating session or a confirmed same-process inheritor can control a run. A brief,
`parentSession`, a matching directory or read access does not prove inheritance. A stopped workflow can
leave children running; reloading the old session can restart it. A continuation has a new run ID;
the old card keeps its status even when both runs share a session file. It does not rebind a taskboard lease.
For historical examples only, see `git show e06e2c7a:pi-agent-handoff/skills/agent-handoff/SKILL.md` in the source repository.
