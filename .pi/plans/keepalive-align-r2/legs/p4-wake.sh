#!/usr/bin/env bash
# P-4 —— taskboard pump opt-in 离线唤醒（默认关，POST /v1/sessions {id,cwd} 预检/退避/冷却/审计）。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
export D=".pi/plans/keepalive-align-r2"
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "wake-file" '[ -s pi-taskboard/src/wake-offline.mjs ] && [ -s pi-taskboard/test/wake-offline.test.mjs ]'
ck "optin-env" 'grep -q "PI_TASKBOARD_WAKE_OFFLINE" pi-taskboard/src/wake-offline.mjs pi-taskboard/src/pump.mjs'
ck "lane-report" '[ -s "$D/LANE-p4.md" ] && grep -q "gate 退出码：0" "$D/LANE-p4.md" && grep -q "阴控" "$D/LANE-p4.md"'
out=$(timeout -k 20 300 node --test pi-taskboard/test/*.test.mjs 2>&1); rc=$?
if [ $rc -eq 0 ]; then echo "PASS taskboard-test $(echo "$out" | grep -E '^# (tests|pass|fail)' | tr '\n' ' ')"; else echo "FAIL taskboard-test"; echo "$out" | tail -20; fail=1; fi
ck "contract-check" 'node tests/contracts/contract-check.mjs | tail -1 | grep -qE "fail=0"'
ck "g5" 'node tools/boundary-gates.mjs g5 | tail -1 | grep -q "violations=0"'
exit $fail
