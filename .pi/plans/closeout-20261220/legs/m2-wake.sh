#!/usr/bin/env bash
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
fail=0
ck(){ if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "cwd-mismatch" 'grep -q "cwd_mismatch" pi-taskboard/src/wake-offline.mjs'
ck "no-drain-progress" 'grep -q "no-drain-progress" pi-taskboard/src/wake-offline.mjs'
ck "wake-await" 'grep -q "wake" pi-taskboard/src/cli.mjs && grep -q "await" pi-taskboard/src/cli.mjs'
ck "truncated-handling" 'grep -qi "truncated" pi-taskboard/src/wake-offline.mjs'
ck "m2-report" 'bash .pi/plans/closeout-20261220/legs/_report.sh m2'
out=$(timeout -k 20 600 node --test pi-taskboard/test/*.test.mjs 2>&1); rc=$?
if [ $rc -eq 0 ]; then echo "PASS taskboard-tests"; else echo "FAIL taskboard-tests"; echo "$out" | tail -30; fail=1; fi
exit $fail
