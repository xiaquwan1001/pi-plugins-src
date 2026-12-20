#!/usr/bin/env bash
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
fail=0
ck(){ if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "r1-report" 'test -s .pi/plans/risk-prune-20261221/LANE-r1.md'
ck "taskboard-tests" 'timeout -k 10 300 node --test pi-taskboard/test/*.test.mjs >/tmp/r1-tb.log 2>&1 || { tail -30 /tmp/r1-tb.log; false; }'
ck "pi-auto-tests" 'timeout -k 10 300 node --test pi-auto/test/*.test.mjs >/tmp/r1-auto.log 2>&1 || { tail -30 /tmp/r1-auto.log; false; }'
ck "r6-contract-check" 'test -n "$(grep -rlE "contract\.(mjs|ts)|WAITING_GRACE_MS|waitingBySession" pi-auto/test tests/contracts 2>/dev/null)"'
exit $fail
