#!/usr/bin/env bash
# P-2 —— taskboard 离线队列 + notify.deferred + outbox 封存 + waiting 写/撤。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
export D=".pi/plans/keepalive-align-r2"
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "queue-flag" 'grep -q -- "--queue-if-offline" pi-taskboard/src/mailbox.mjs'
ck "deferred-event" 'grep -q "notify.deferred" pi-taskboard/src/core/notify.mjs'
ck "lane-report" '[ -s "$D/LANE-p2.md" ] && grep -q "gate 退出码：0" "$D/LANE-p2.md" && grep -q "阴控" "$D/LANE-p2.md"'
out=$(timeout -k 20 300 node --test pi-taskboard/test/*.test.mjs 2>&1); rc=$?
if [ $rc -eq 0 ]; then echo "PASS taskboard-test $(echo "$out" | grep -E '^# (tests|pass|fail)' | tr '\n' ' ')"; else echo "FAIL taskboard-test"; echo "$out" | tail -20; fail=1; fi
ck "contract-check" 'node tests/contracts/contract-check.mjs | tail -1 | grep -qE "fail=0"'
ck "g5" 'node tools/boundary-gates.mjs g5 | tail -1 | grep -q "violations=0"'
exit $fail
