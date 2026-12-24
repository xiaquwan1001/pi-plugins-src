# Changelog

## 0.1.0

- Initial release: read-only `lastreport` CLI and `pi-last-report` core library.
- Active-branch report selection (`stopReason === "stop"` + non-empty `text` blocks), backtracking past `error`/`aborted`/`toolUse` tails, `length` warning + `--strict`, compaction staleness warning, bad-line tolerance, UTF-8-safe truncation, `.jsonl.gz` support.
- Exit codes 0/1/2/3/4; JSON output; session resolution by path/id/`--cwd`/`PI_SESSION_FILE`/`PI_SESSION_ID`/cwd+git top.
