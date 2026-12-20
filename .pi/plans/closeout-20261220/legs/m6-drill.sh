#!/usr/bin/env bash
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
fail=0
ck(){ if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
export D=".pi/plans/d1-drill-20261220"
ck "drill-report" '[ -s "$D/REPORT.md" ] && grep -qE "rc=0|退出码：0|exit 0" "$D/REPORT.md"'
ck "m6-report" 'bash .pi/plans/closeout-20261220/legs/_report.sh m6'
exit $fail
