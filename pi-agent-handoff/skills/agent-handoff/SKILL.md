---
name: agent-handoff
description: 交接/新会话：上下文满、活散了或本批做完还有下一批时，把自包含 brief 交给全新 Pi 会话继续做，别让会话空等。
---

# Agent handoff（把活交给一个全新会话）

Call **`session_handoff({goal, brief, acceptance})` alone**. On acceptance, stop. The replacement
starts in a fresh session and normally receives a file pointer. No need to copy a session ID or model.

- Write the handoff once: either `brief` **or** `done` + `todo` (ignored if `brief` is set).
- Include evidence and unresolved work. The tool adds the previous session reference, separate
  `acceptance` and verified `human` blockers, **not** a taskboard or Git snapshot.
- Omit unused fields. If a client requires every string, use `""`, including for `model`. This keeps
  normal selection (Hub inherits the current model and reports any fallback). Use an exact
  `provider/model-id` only for an authorized override. This does not change Pi's default.
- Human entry point: `/handoff-new [brief text]`.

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

Only if the tool explicitly says **not dispatched** and invites correction, and authorization and
budget remain, retry **once, immediately and alone**. For a model refusal offering `@retry`, call
`session_handoff({brief:"@retry", model:"provider/model-id"})` with the corrected authorized model.
Leave the other fields empty: the tool reuses them from the rejected call in this run. Do not
substitute a different model if the target was required. For a brief error, correct the brief itself.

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
(default 40) up to 32 KiB including appended sections. Normal TUI/Hub archives are under
`$PI_CODING_AGENT_DIR/state/agent-handoff/briefs/`. Check the receipt: input refusals need not
create an archive, and bound workers use Taskboard storage.

## What the replacement session actually receives

`agent-handoff.json` `kickoffMode` decides the first message:

- `"pointer"` (default): call **`handoff_read({})`** first for a local handoff. If unavailable, check
  the kickoff and use `read` with the exact path shown there. Never guess the latest file. Peer
  and Taskboard prompts have their own pointers; follow their instructions.
- `"full"`: the first message carries the whole brief. Also used when archiving fails or the Hub is remote.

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
