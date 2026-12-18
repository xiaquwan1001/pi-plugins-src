# pi-grow-loop issue #1 reply — report

- Issue: https://github.com/llblab/pi-grow-loop/issues/1
- Our comment: https://github.com/llblab/pi-grow-loop/issues/1#issuecomment-7644386693
- Posted at: 2026-12-12 (single `gh issue comment`, body from a temp file)
- Body word count: 200 (`wc -w` on the posted body file)

## What was read before writing

1. `gh issue view 1 --repo llblab/pi-grow-loop --comments` — owner reply (2026-12-12): 1.0.0 removed
   the built-in scheduler, tool, countdown and automatic wake-ups; still open: generic external-wake
   subscription, unified pending/cancel API, distinguishing an intentional stop from a missing
   continuation. Closing question: *at the point of a stall, did you have a job ID and a reliable wake
   event, or only the assistant's promise to continue?*
2. `gh release view v1.0.0 -R llblab/pi-grow-loop` + README `#upgrading-from-0100` — the extension now
   only registers Skills; no `grow_loop` tool, countdown, status mirror or automatic wake-ups; 0.10.0
   stays the pin if a bundled scheduler is required.
3. Internal material used for the facts cited (all read directly):
   - `~/.pi/agent/memory/topics-boot-agents.md:97` — 2026-11-22 incident: model wrote only the
     `⟳ 续轮 #N` marker and never called `grow_loop`, so no timer was ever armed and the session idled
     2.5 h; the follow-up heuristics then produced 35 misses out of 580 marker-bearing messages and 19
     stale prompts after stop. Entry ③/④ records the 2026-11-27 walk-back of the marker requirement.
   - `pi-auto/CHANGELOG.md:12` and `:756`, `pi-auto/src/policy/wait-discipline.ts:11` — 2026-12-05:
     a 113-minute session spent 110 minutes inside one turn on `bash sleep 1500`; one abort discarded
     all of it.
   - `pi-auto/README.md` (capability table) and `pi-auto/docs/schedules.md` — wait objects carry an id
     (`auto_timer`: id/due/origin; `auto_bg`: id/rc on disk/log tail), the wake is delivered by the host
     via `pi.sendUserMessage`, and cancelling is by id.
   - Verified the plugin is no longer installed: no `grow-loop` entry in `~/.pi/agent/settings.json`,
     `~/.pi/agent/extensions/`, or `npm ls -g`.

## Body as posted

```markdown
Thanks for the detail on 1.0.0. Dropping the built-in scheduler and countdown is the right direction. Both failures we hit were the tool owning time it could not retract.

At the stall we had only the assistant's prose promise: no job id, no reliable wake event. Partly our fault: the model wrote a continuation marker, never called the tool, so nothing was armed, and the host had no cancellable object because none existed. Having nothing to manage is not the same as having something you cannot cancel.

Now every wait becomes an object with an id first: a due-time timer, or a background command whose exit code lands on disk. The host delivers the wake rather than the model writing another sentence, and subagent completion arrives as its own event rather than a second timer. Before that, a 113-minute session spent 110 of those minutes inside one turn on a `bash sleep`.

We retired this plugin on 2026-11-27 and replaced it with the above, so no PR against the old scheduler from us. If useful, we can share sanitized trace excerpts for your (1) unified pending/cancel API and (3) intentional stop versus missing continuation.

Closing this issue is your call.
```

## Constraints honored

- Exactly one write action on GitHub: `gh issue comment 1 --repo llblab/pi-grow-loop --body-file …`.
  No close, no labels, no @-mentions, no edit of the original issue, no writes to any other repo.
- No absolute local paths, no username, no internal project names, no device serials, no batch ids,
  no plugin-name stacking, no "AI generated" text in the posted body.
- Every number in the body traces to a file listed above; nothing was added that was not read.

## Notes / corrections

- The task pointed at `failures-gateway.md` for the 113/110-minute entry, but that file has no such
  record. The figure lives in `pi-auto/CHANGELOG.md` and `pi-auto/src/policy/wait-discipline.ts`.
  The memory entry at `failures-harness.md:223` covers a separate 2026-12-12 `sleep 240` observation
  and was not used in the reply.
- The subagent clause is phrased as "arrives as its own event rather than a second timer" — the
  owner's own reply describes the same rule, and it matches how background subagent runs wake this
  host; no plugin name was cited.
- Nothing was committed or staged; the only local write is this report.
