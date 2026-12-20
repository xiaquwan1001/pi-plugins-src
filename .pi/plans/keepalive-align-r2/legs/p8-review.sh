#!/usr/bin/env bash
# R —— 独立复核报告（verdict + 全 lane gate 读数 + 夹具/文档抽核）。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
export D=".pi/plans/keepalive-align-r2"
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "report" '[ -s "$D/evidence/reviewer-report.md" ] && [ "$(wc -c < "$D/evidence/reviewer-report.md")" -ge 600 ]'
ck "verdict" 'grep -qE "verdict[[:space:]]*[=:].*(PASS|FAIL)" -i "$D/evidence/reviewer-report.md"'
ck "gate-readings" 'grep -qE "SUMMARY pass=|G5 capabilities=" "$D/evidence/reviewer-report.md"'
exit $fail
