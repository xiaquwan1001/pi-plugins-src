#!/usr/bin/env bash
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
fail=0
ck(){ if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "r2-report" 'test -s .pi/plans/risk-prune-20261221/LANE-r2.md'
ck "integrity-tests" 'timeout -k 10 300 node --test pi-session-integrity/test/*.test.mjs >/tmp/r2-si.log 2>&1 || { tail -30 /tmp/r2-si.log; false; }'
ck "mailbox-tests" 'timeout -k 10 300 node --test pi-mailbox/test/*.test.mjs >/tmp/r2-mb.log 2>&1 || { tail -30 /tmp/r2-mb.log; false; }'
ck "handoff-tests" 'timeout -k 10 300 node --test pi-agent-handoff/test/*.test.mjs >/tmp/r2-hf.log 2>&1 || { tail -30 /tmp/r2-hf.log; false; }'
exit $fail
