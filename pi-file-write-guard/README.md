# pi-file-write-guard

Stop pi's agent from destroying a file it only half-saw.

![gate](docs/demo.png)

*实机截图：门禁跑完的告警（`blocked` / `warn` 两类）+ 当日用例全绿（用例数以 `npm test` 的 `pass` 行为准）。*

`pi`'s built-in `read` returns at most **2000 lines / 50KB** per call (hardcoded, no setting), and its
`write` is a full overwrite with **no checks in front of it**. So the everyday pattern

> read the whole file → splice something in → write the whole file back

silently deletes everything past line 2000 (or past the byte cap) — the tail was never in the model's
hands. The same missing checks let an agent overwrite a file it never read, or write a copy back over
someone else's later edit.

This extension adds that missing layer to the built-in `write` / `edit` tools, including calls nested
inside `codemode` scripts.

```bash
pi install npm:pi-file-write-guard
```

## What it blocks

| code | condition | what it prevents |
| --- | --- | --- |
| `truncated_write` | target exists, new content is shorter, and it is still **line-aligned at the same positions** with the file (an exact prefix, or ≤2% positional mismatches) | writing back a truncated read and silently dropping the tail |
| `not_read` | target exists, was **not read in this session**, and the new content keeps **less than `keepRatio`** of its existing lines | clobbering a file nobody looked at (path typo, config rewritten from memory) |
| `modified_since_read` | file mtime moved past the watermark and its content hash differs (a pure `touch` is allowed) | reverting an edit made by the user, another tool, or a previous turn |
| `bash_mutation` | the `bash` command matches a file-mutating shape (`>`, `>>`, heredoc redirect, `sed -i`, `perl -i`, `tee`, `dd of=`, `truncate`) | file changes sneaking around the gated tools, where neither the reviewable diff nor the gates apply |

**`bash_mutation` defaults to `block` since 0.4.0** (it was `warn` before). Set it to `"warn"` in
`codes` if a repo needs the old behaviour; the block message always offers the re-run escape (third
identical attempt), so nothing deadlocks. Read-only forms (`sed -n`, `2>&1`, `/dev/null`) are not
flagged. A redirect is also skipped when its target sits under a temp root or does not exist yet:
scratch output and brand-new files cannot overwrite anyone's content (the same rule as
`not_read`), while an existing file outside the temp dir is still flagged. Temp roots are
`$TMPDIR`, `/tmp` and `/var/tmp` — **`$TMPDIR` alone is not enough**: pi's managed sessions point
`TMPDIR` at a `~/.cache/<private>/` path, and keying the exemption on it alone turned every `> /tmp/<existing>`
into a hit (57% of all hits in a 236k-command replay, 2026-12-10). Those exemptions need a target the
path can be resolved for: one the shell has to expand (`~`, `$VAR`, backticks, glob metacharacters)
is flagged instead — `> ~/.bashrc` and `> $HOME/.bashrc` land on a real file, and resolving them
before expansion would point at a path that never exists. Exception: a target whose **literal prefix**
already sits under a temp root and has no glob/`..` (`> /tmp/$b.log`) is allowed, because `$var`
cannot re-root the path. `dd of=/dev/...` is always flagged. Arbitrary shell is
Turing-complete — this is a tripwire for the common accidental shapes, not a sandbox.

`truncated_write` is shape-based and needs **no session state**, so it keeps working after `resume`,
`/tree` or compaction — which is why it is the first gate.

**The read gates apply to `write` only** (`readGateTools`). pi's `edit` re-reads the file and requires
every `oldText` to match a unique region, so a successful edit is itself proof that the model saw the
content — and a stale copy fails harmlessly. Gating `edit` costs a round trip and protects nothing.

**`not_read` is self-evidencing:** reproducing most of a file's existing lines without reading it is
only possible if the model already knows them, so an overwrite that keeps ≥ `keepRatio` (default 50%)
of the existing distinct lines passes. `/tmp/x` clobbered by unrelated content and a path typo still
block. The check is a set comparison of trimmed non-blank lines, so it is position-independent and
ignores reformatting/reordering.

**Path keys are the file's realpath** (falling back to the literal path when it does not exist). A
symlink, a `./` spelling or — on case-insensitive filesystems such as APFS/NTFS — `Foo.ts` vs `foo.ts`
all resolve to the same entry, so a read through one spelling covers a write through the other.

The block reason carries the recovery path and ends with a machine-matchable line `(write-guard: <code>)`.

## Escapes (no deadlocks, but a blind retry does not pass)

- **Third attempt**: the same `code + path + content` released on its third try. A blind identical retry
  once is still blocked.
- **Read what you drop**: for `truncated_write`, a positional read at `offset >= the last line the new
  content keeps` releases the first attempt — the model has actually seen the part it is deleting.
- **Read fixes it**: one read clears `not_read`; one re-read clears `modified_since_read`.
- **Use `edit` for a small change**: it is not gated at all — the cheapest escape from `not_read` is a
  targeted replacement instead of a whole-file rewrite.
- **Replay on resume**: `session_start`, `session_tree` and `session_compact` rebuild read state from the
  session branch (structured fields only; the watermark is the tool-result timestamp, which is the
  conservative direction).

## Configuration

Global `<agent-dir>/extensions/write-guard.json` (default `<agent dir>/extensions/write-guard.json`) is
deep-merged with project `<cwd>/.pi/write-guard.json`, project winning. A malformed file falls back to
the defaults. The files are re-read when either one's mtime changes — at most once per second — so
editing them takes effect without `/reload`; `session_start`, `/tree` and compaction re-read at once.

```json
{
  "enabled": true,
  "mode": "block",
  "codes": { "not_read": "block", "modified_since_read": "block", "truncated_write": "block" },
  "readGateTools": ["write"],
  "keepRatio": 0.5,
  "exempt": ["**/generated/**", "/var/log/**"]
}
```

| key | default | meaning |
| --- | --- | --- |
| `enabled` | `true` | turn the extension off entirely |
| `mode` | `"block"` | **deprecated since 0.3.4**: `"warn"` downgrades every gate to a notification. Use `codes` |
| `codes` | all `"block"` (including `bash_mutation` since 0.4.0) | per-gate severity: `block`, `warn`, or `off` (off skips the gate *and* its work) |
| `codes.bash_mutation` | `"block"` | **the separate bash face** (see below): `off` disables it entirely — the other three gates are unaffected |
| `readGateTools` | `["write"]` | tools the read-state gates apply to; add `"edit"` for the strict behaviour |
| `keepRatio` | `0.5` | survival ratio above which an unread overwrite counts as self-evidencing |
| `requireRead` | `true` | **deprecated since 0.3.4**: legacy alias for `codes.not_read` |
| `checkStaleness` | `true` | **deprecated since 0.3.4**: legacy alias for `codes.modified_since_read` |
| `exempt` | `[]` | absolute-path globs; a relative pattern is anchored as `**/<pattern>` |

An explicit `codes` key always wins over the legacy boolean.

The three legacy keys (`mode`, `requireRead`, `checkStaleness`) still behave exactly as before, but the
first time a config that uses one of them is read, the extension sends one `info` notification naming the
key that replaces it (`mode` → `codes`, `requireRead` → `codes.not_read`, `checkStaleness` →
`codes.modified_since_read`). They are removed in 0.4.

Globs are matched by this package (`src/glob.ts`), not by `node:path.matchesGlob`: that matcher refuses
to let `**` cross a dot-prefixed segment, so `**/generated/**` silently fails under `~/.cache`.

## The bash face is a separate, independently switchable surface

`not_read` / `modified_since_read` / `truncated_write` all answer one question: *did the model see what it
is overwriting?* The bash face answers a different one: *is the model routing around these gates at all*
(heredoc, `sed -i`, `tee`, `>`). It lives in its own module (`src/bashface.ts` + `src/bashgate.ts`),
carries its own switch, and can be turned off without touching the other three gates:

| Switch | Where | Notes |
| --- | --- | --- |
| `PI_WRITE_GUARD_BASH=off\|warn\|block` | environment | wins over the config file (it is "this run", not "this repo"); unset/empty/invalid = no opinion |
| `codes.bash_mutation` | `write-guard.json` | per-machine/per-repo default; `off` = skip the face entirely (no detection at all) |

Why it is not a sandbox: arbitrary shell is Turing-complete, so false negatives are expected — this is a
tripwire for the common accidental shapes (and the block message always offers the re-run escape).

## Output surfaces (no stray stderr)

Everything the user is meant to read goes through `ctx.ui.notify`, which pi renders in the chat stream.
Diagnostics never write to stderr by default: pi's TUI does not capture `console`/`stderr`, so a bare
`console.error` lands raw on top of the Working status row / input area (measured 2026-12-05 — the
"warning inside the input box" report). Trace goes to a file instead:

| Variable | Default（默认） | How to turn it off |
| --- | --- | --- |
| `PI_WRITE_GUARD_LOG` | unset = **no log file is written at all** (nothing reaches the disk) | set it to a writable path to append one line per gate decision, e.g. `PI_WRITE_GUARD_LOG=<agentDir>/state/write-guard/guard.log` (`<agentDir>` default `<agent dir>/`, the directory must already exist); unset or empty to stop logging |
| `PI_WRITE_GUARD_DEBUG` | unset = off (no stderr output at all) | `1` sends diagnostics to stderr, but only while `PI_WRITE_GUARD_LOG` is unset; delete the variable to turn it off |
| `PI_WRITE_GUARD_BASH` | unset = 跟配置 `codes.bash_mutation` | `off` / `warn` / `block` 只压 bash 面，其它三个门不受影响；非法值当没写（不报错） |

Both are read once at process start, so changing either needs `/reload`.

The one user-facing once-per-process notice (a text `read` result with no `details.truncation`) is
an `info` notification instead of a stderr line. An image read (`read` of a jpg/png/gif/webp/bmp) is
recognised by its image block and skipped entirely: it shows the model no text, so there is no
truncation to report and nothing to gate.

## Limits

- Only the built-in `write` / `edit` tools. `bash` redirection, MCP file tools and other extensions'
  file tools do not pass through here. In particular a file read through `bash` (`cat`, `sed -n`) does
  **not** count as a read: that is the main source of `not_read` false positives, and why `not_read`
  yields to the survival check instead of insisting on a `read` call.
- Binary targets (containing NUL) and files over 32MB are skipped. So are image reads: an image shows
  the model no text, so it is recorded as neither a full nor a truncated read.
- Content hashes are recorded for `write` and for full reads up to 1MB; `edit` records none, so a write
  right after an `edit` of the same file can only pass on an unchanged mtime.
- Deliberate tradeoff: the truncation gate is content-shaped, so *replacing* a truncated read with
  entirely different content is allowed (a read-state gate would block it as a false positive), and an
  append on top of a truncated view is not flagged.

## Troubleshooting（排障：被拦了看哪里）

The conditions that fire are the `## What it blocks` table above; this section is about what to do when
a gate fires — or when you expected it to and it did not.

| symptom | where to look |
| --- | --- |
| a `write` was refused | the tool result: it names the code (`truncated_write` / `not_read` / `modified_since_read`), the path, the recovery path, and ends with a machine-matchable `(write-guard: <code>)` |
| a `bash` command was refused | the same block message, code `bash_mutation`; the message quotes the mutating shape it matched (`>`, `>>`, heredoc, `sed -i`, `perl -i`, `tee`, `dd of=`, `truncate`) |
| expected a block, got none | the target was out of scope: under a temp root (`$TMPDIR`, `/tmp`, `/var/tmp`), not existing yet, binary or >32MB, matching an `exempt` glob, `codes.<code>` is `"warn"`/`"off"`, or the tool is not in `readGateTools` (only `write` by default) |
| need a trace of every decision | `<agentDir>/state/write-guard/guard.log`, **only if** `PI_WRITE_GUARD_LOG` points at it — by default the guard writes no log |
| the guard is too noisy for one rule | downgrade just that gate in `<agentDir>/extensions/write-guard.json` or `<cwd>/.pi/write-guard.json`: `"codes": { "bash_mutation": "warn" }` (`warn` notifies and allows, `off` skips the gate and its work). Both files are re-read within a second, no `/reload` needed |
| the guard is in the way everywhere | `"enabled": false` in the same config file; or remove the package (`pi` package removal) plus `/reload`. `"mode": "warn"` downgrades every gate at once but is deprecated since 0.3.4 |

## Development

```bash
npm install
npm run check     # tsc --noEmit + node --test (same runner as the rest of the monorepo; the `pass` count is the source of truth)
npm run pack:check
```

Layout: `extensions/write-guard.ts` wires pi's events; `src/` is pure decision code
(`config`, `glob`, `shape`, `readstate`, `replay`); `test/` covers each rule plus end-to-end handler
behaviour.

Release: `npm publish` (manual, from a tagged commit). See `CHANGELOG.md`.

## License

MIT
