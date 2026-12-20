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

| code | default | condition | what it prevents |
| --- | --- | --- | --- |
| `truncated_write` | `block` | target exists, new content is shorter, and it is still **line-aligned at the same positions** with the file (an exact prefix, or ≤2% positional mismatches) | writing back a truncated read and silently dropping the tail |
| `not_read` | `block` | target exists, was **not read in this session**, and the new content keeps **less than `keepRatio`** of its existing lines | clobbering a file nobody looked at (path typo, config rewritten from memory) |
| `modified_since_read` | `block` | file mtime moved past the watermark and its content hash differs (a pure `touch` is allowed) | reverting an edit made by the user, another tool, or a previous turn |
| `bash_mutation` | per kind (see below) | the `bash` command matches a file-mutating shape (`>`, `>>`, heredoc redirect, `sed -i`, `perl -i`, `tee`, `dd of=`, `truncate`) | file changes sneaking around the gated tools, where neither the reviewable diff nor the gates apply |

**Since 0.5.0 the bash face is graded per mutating kind** (`bashKinds`):

- `dd_of` and `truncate` stay **`block`** — overwriting a block device or emptying a file is the one
  thing this tripwire must never wave through.
- `sed_inplace`, `perl_inplace`, `redirect`, `append_redirect` and `tee` default to
  **`warn_after_block`**: the **first** identical command is still hard-blocked; later identical
  attempts are allowed and carry a one-line **model-visible** warning
  `[write-guard warn: bash_mutation:<kind>] ...` appended to the tool result (plus a user
  notification). This removes ~3/4 of the old `bash_mutation` blocks (mostly `sed -i` / `>` / `>>` /
  `tee`, which a blind retry used to pass anyway) without losing the first brake.
- `codes.bash_mutation` is the fallback for any kind not listed in `bashKinds`; **explicitly** writing
  `codes.bash_mutation` in a config file clears the default per-kind profile, so the old
  `{"codes": {"bash_mutation": "warn"}}` / `"off"` still downgrades/disables the whole face.

A command that matches several shapes reports **all** of them, most dangerous first (`dd_of` before
`sed_inplace`), so `dd of=/dev/sdb; sed -i x f` can never hide `dd` behind a downgraded `sed`.
Read-only forms (`sed -n`, `2>&1`, `/dev/null`) are not flagged. A redirect **or a `tee` file
argument** is skipped when its target sits under a temp root or does not exist yet: scratch output
and brand-new files cannot overwrite anyone's content (the same rule as `not_read`), while an
existing file outside the temp dir is still flagged. Temp roots are `$TMPDIR`, `/tmp` and
`/var/tmp` — **`$TMPDIR` alone is not enough**: pi's managed sessions point `TMPDIR` at a
`~/.cache/<private>/` path, and keying the exemption on it alone turned every `> /tmp/<existing>`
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

- **Third attempt** (`block`): the same `code + path + content` released on its third try. A blind
  identical retry once is still blocked. Attempt counters are cleared on `session_start`, `/tree` and
  compaction, so they never leak across sessions.
- **Warn after first block** (`warn_after_block`, bash kinds): the first identical command is blocked,
  every later identical retry is allowed with a model-visible `[write-guard warn: ...]` line appended
  to the tool result (and a user notification). `warn` does the same without the first block; `off`
  skips the gate entirely.
- **Read what you drop**: for `truncated_write`, a positional read at `offset >= the last line the new
  content keeps` releases the first attempt under `block` — the model has actually seen the part it is
  deleting (under `warn_after_block` the first attempt is still blocked, later ones warn).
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
  "codes": { "not_read": "block", "modified_since_read": "block", "truncated_write": "block", "bash_mutation": "block" },
  "bashKinds": {
    "sed_inplace": "warn_after_block",
    "perl_inplace": "warn_after_block",
    "redirect": "warn_after_block",
    "append_redirect": "warn_after_block",
    "tee": "warn_after_block"
  },
  "readGateTools": ["write"],
  "keepRatio": 0.5,
  "exempt": ["**/generated/**", "/var/log/**"]
}
```

| key | default | meaning |
| --- | --- | --- |
| `enabled` | `true` | turn the extension off entirely |
| `mode` | `"block"` | **deprecated since 0.3.4** (compatibility alias, still active): `"warn"` downgrades every gate (including the bash face) to a model-visible warning. Use `codes` |
| `codes` | all `"block"` (including `bash_mutation`) | per-gate severity: `block` (refuse), `warn` (allow + model-visible warning), `warn_after_block` (block first identical attempt, then allow + warning), or `off` (skip the gate *and* its work). `warn_after_block` is intended for `bashKinds`; on the other gates it also works but the rejection reason still says "third attempt" |
| `codes.bash_mutation` | `"block"` | fallback for bash kinds not set in `bashKinds`. Writing it explicitly clears the default `bashKinds` profile, so `"warn"` / `"off"` still applies to the **whole** bash face — the other three gates are unaffected. Under config-level `off` the detector still runs once and every kind is then skipped (only env `off` skips detection entirely) |
| `bashKinds` | `sed_inplace` / `perl_inplace` / `redirect` / `append_redirect` / `tee`: `"warn_after_block"`; `dd_of` / `truncate` fall back to `codes.bash_mutation` (`"block"`) | per-kind severity for the bash face (`block` / `warn` / `warn_after_block` / `off`). Keys you list override the default profile |
| `readGateTools` | `["write"]` | tools the read-state gates apply to; add `"edit"` for the strict behaviour |
| `keepRatio` | `0.5` | survival ratio above which an unread overwrite counts as self-evidencing |
| `requireRead` | `true` | **deprecated since 0.3.4** (compatibility alias, still active): legacy alias for `codes.not_read` |
| `checkStaleness` | `true` | **deprecated since 0.3.4** (compatibility alias, still active): legacy alias for `codes.modified_since_read` |
| `exempt` | `[]` | absolute-path globs; a relative pattern is anchored as `**/<pattern>` |

An explicit `codes` key always wins over the legacy boolean.

The three legacy keys (`mode`, `requireRead`, `checkStaleness`) still behave exactly as before, but the
first time a config that uses one of them is read, the extension sends one `info` notification naming the
key that replaces it (`mode` → `codes`, `requireRead` → `codes.not_read`, `checkStaleness` →
`codes.modified_since_read`). They remain active compatibility aliases; removing them would be a breaking change announced in the CHANGELOG.

Globs are matched by this package (`src/glob.ts`), not by `node:path.matchesGlob`: that matcher refuses
to let `**` cross a dot-prefixed segment, so `**/generated/**` silently fails under `~/.cache`.

## The bash face is a separate, independently switchable surface

`not_read` / `modified_since_read` / `truncated_write` all answer one question: *did the model see what it
is overwriting?* The bash face answers a different one: *is the model routing around these gates at all*
(heredoc, `sed -i`, `tee`, `>`). Its detection and mode resolution live in the L1 library `pi-bash-guard` (`index.mjs`),
this package keeps the single `tool_call` / `tool_result` gate chain and its own switch, so it can be turned off without touching the other three gates:

| Switch | Where | Notes |
| --- | --- | --- |
| `PI_WRITE_GUARD_BASH=off\|warn\|block` | environment | wins over every kind (it is "this run", not "this repo"); unset/empty/invalid = no opinion. Read on every bash `tool_call`, so no `/reload` needed |
| `bashKinds.<kind>` | `write-guard.json` | per-kind severity (`block` / `warn` / `warn_after_block` / `off`); absent kind falls back to `codes.bash_mutation`; default profile: `dd_of` / `truncate` = `block`, the other five = `warn_after_block` |
| `codes.bash_mutation` | `write-guard.json` | fallback for kinds not in `bashKinds`; an explicit value clears the default `bashKinds` profile (`off` = skip the face entirely, no detection at all) |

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
| `PI_WRITE_GUARD_BASH` | unset = 跟配置（逐 kind `bashKinds`，兜底 `codes.bash_mutation`） | `off` / `warn` / `block` 覆盖 bash 面全部 kind，其它三个门不受影响；非法值当没写（不报错） |

`PI_WRITE_GUARD_LOG` and `PI_WRITE_GUARD_DEBUG` are read once at process start, so changing either
needs `/reload`. `PI_WRITE_GUARD_BASH` is read from the environment on every bash `tool_call`, so it
takes effect without `/reload`.

Model-visible warnings are appended to the tool result content as a separate text block starting with
`[write-guard warn: <code>] ...` (1 line). The guard preserves `details` and `structuredContent`, and
the note is injected before the `isError` early return, so it also reaches the model when the tool
itself failed. Block messages keep their old prefixes (`write blocked by write-guard` /
`write-guard: this bash command`), so warnings are never counted as blocks.

The one user-facing once-per-process notice (a text `read` result with no `details.truncation`) is
an `info` notification instead of a stderr line. An image read (`read` of a jpg/png/gif/webp/bmp) is
recognised by its image block and skipped entirely: it shows the model no text, so there is no
truncation to report and nothing to gate.

## Limits

- The read-state gates (`not_read` / `modified_since_read` / `truncated_write`) only see the built-in
  `write` / `edit` tools (plus anything you list in `readGateTools`). MCP file tools and other
  extensions' file tools do not pass through here. A file read through `bash` (`cat`, `sed -n`) does
  **not** count as a read: that is the main source of `not_read` false positives, and why `not_read`
  yields to the survival check instead of insisting on a `read` call.
- The bash face is a tripwire for the shapes above, **not** a general shell guard: `rm` / `rm -rf`,
  `cp`, `mv`, `git checkout` / `git reset --hard`, `install`, `chmod` and arbitrary program writes
  (`python3 -c "open(f,'w')"`, `node -e ...`, `xargs ... sh -c`) are **not** detected.
- There is no "system directory" rule: a redirect to a path that does **not** exist yet (including
  `/etc/foo` if absent) is allowed, and `/dev/*` redirect targets other than `dd of=` are exempt
  (`> /dev/sda` passes; `dd of=/dev/sda` is blocked).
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
| a `[write-guard warn: <code>]` line appeared | that call was **not** blocked. It came from `warn` or `warn_after_block`; for `bash_mutation:<kind>` the first identical command was blocked and this retry was allowed with the warning appended to the tool result (also sent to you as a notification) |
| expected a block, got none | the target was out of scope: under a temp root (`$TMPDIR`, `/tmp`, `/var/tmp`), not existing yet, binary or >32MB, matching an `exempt` glob, `codes.<code>` is `"warn"`/`"warn_after_block"`/`"off"`, that bash kind is `"warn"`/`"warn_after_block"`/`"off"` in `bashKinds` (or is a repeat after a first `warn_after_block`), or the tool is not in `readGateTools` (only `write` by default) |
| need a trace of every decision | `<agentDir>/state/write-guard/guard.log`, **only if** `PI_WRITE_GUARD_LOG` points at it — by default the guard writes no log |
| the guard is too noisy for one rule | downgrade just that gate in `<agentDir>/extensions/write-guard.json` or `<cwd>/.pi/write-guard.json`: `"codes": { "not_read": "warn" }` or per bash kind `"bashKinds": { "redirect": "warn" }` (`warn` allows with a model-visible warning, `warn_after_block` blocks once then warns, `off` skips the gate and its work). Both files are re-read within a second, no `/reload` needed |
| the guard is in the way everywhere | `"enabled": false` in the same config file; or remove the package (`pi` package removal) plus `/reload`. `"mode": "warn"` downgrades every gate at once but is deprecated since 0.3.4 |

## Development

```bash
npm install
npm run check     # tsc --noEmit + node --test (same runner as the rest of the monorepo; the `pass` count is the source of truth)
npm run pack:check
```

Layout: `extensions/write-guard.ts` wires pi's events; `src/` is pure decision code
(`config`, `glob`, `shape`, `readstate`, `replay`; bash mutation detection/modes are imported from
`pi-bash-guard`); `test/` covers each rule plus end-to-end handler behaviour.

Release: `npm publish` (manual, from a tagged commit). See `CHANGELOG.md`.

## License

MIT
