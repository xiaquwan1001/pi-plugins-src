#!/usr/bin/env bash
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
fail=0
ck(){ if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "callback-doc" 'grep -rqi "callback\|回调" pi-taskboard/docs pi-taskboard/README.md'
ck "callback-test" '[ -s pi-taskboard/test/callback.test.mjs ]'
ck "m4-report" 'bash .pi/plans/closeout-20261220/legs/_report.sh m4'
out=$(timeout -k 20 600 node --test pi-taskboard/test/*.test.mjs 2>&1); rc=$?
if [ $rc -eq 0 ]; then echo "PASS taskboard-tests"; else echo "FAIL taskboard-tests"; echo "$out" | tail -30; fail=1; fi
exit $fail
