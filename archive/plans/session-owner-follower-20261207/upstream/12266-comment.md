Independent check on today's `main` (`c429592e`, v1.8.0): the stale-leaf case is still there, and there is a more common variant that the branch does not cover.

Minimal repro — no extensions, one file, two `SessionManager` instances (same shape as two panes):

```js
const A = SessionManager.open(file), B = SessionManager.open(file);
A.appendMessage(m1); B.appendMessage(m2); A.appendMessage(m3); B.appendMessage(m4);
// file order: seed, A1, B1, A2, B2   parents: A1,B1 <- seed; A2 <- A1; B2 <- B1
// reopen: leaf = B2 -> visible branch seed->B1->B2; A1->A2 becomes a side branch
```

So it is not only "idle instance appends on shutdown": two live writers interleave sibling branches, and since `_buildIndex` takes the last line of the file as the leaf, whichever process appends last decides what the next resume shows. On this machine, 48 of 3198 session files contain sibling entries under one parent written within 10 s, which is what it looks like in the wild.

Two gaps in the branch worth noting:

1. It deliberately leaves "concurrent use unsupported", so interleaving stays — fine. But the user-visible symptom is "the conversation looks lost until `/tree`", and a resume-time notice or a line in `docs/sessions.md` would help more than the leaf repair alone.
2. The one case that really loses data is `_rewriteFile()` (`openSync(..., "w")`, line 1147) on load of a pre-v3 file: the other writer's appended lines are gone, not branched. Temp file + rename there would make it crash-safe and never show readers a truncated file.

On the ownership question from #8300: an extension can detect a live writer but cannot prevent the append, because `session_start` runs after the session is loaded/migrated (`main.ts` opens the session at 751, resolves extension paths at 796). That matches the flock caveat reported there, so an owner/lease would have to live in core.

AI-assisted comment: measurements and repro were run here; the text was drafted with a coding agent.
