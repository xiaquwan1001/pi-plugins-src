#!/usr/bin/env bash
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
fail=0
ck(){ if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
export D=".pi/plans/auto-state-framework-20261220"
ck "plan-md" '[ -s "$D/PLAN.md" ]'
ck "framework-md" '[ -s "$D/FRAMEWORK.md" ] && grep -qi "state/auto" "$D/FRAMEWORK.md" && grep -qi "GC\|生命周期\|生命周期" "$D/FRAMEWORK.md"'
ck "m5-report" 'bash .pi/plans/closeout-20261220/legs/_report.sh m5'
exit $fail
