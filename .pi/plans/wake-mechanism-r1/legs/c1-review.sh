#!/usr/bin/env bash
# C —— 独立复核报告。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || true)"; ROOT="${ROOT:-$(pwd)}"; cd "$ROOT" || exit 1
export D=".pi/plans/wake-mechanism-r1"
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "report" '[ -s "$D/evidence/reviewer-report.md" ] && [ "$(wc -c < "$D/evidence/reviewer-report.md")" -ge 600 ]'
ck "verdict" 'grep -qE "verdict[[:space:]]*[=:].*(PASS|FAIL)" -i "$D/evidence/reviewer-report.md"'
ck "gate-readings" 'grep -qE "SUMMARY pass=|PASS " "$D/evidence/reviewer-report.md"'
exit $fail
