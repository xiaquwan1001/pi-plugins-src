#!/usr/bin/env bash
# P-7 —— handoff provider relay 推导 + 跨仓夹具（waiting/pending/outbox 正/坏样本）。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
export D=".pi/plans/keepalive-align-r2"
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "relay-derive" 'grep -qE "kind.*relay|relation.*relay" pi-agent-handoff/src/provider.ts pi-agent-handoff/src/providers/hub.ts'
ck "fixtures-exist" 'ls .pi/plans/keepalive-align-r2/evidence/fixtures/keepalive-r2/*.json >/dev/null 2>&1'
ck "lane-report" '[ -s "$D/LANE-p7.md" ] && grep -q "gate 退出码：0" "$D/LANE-p7.md" && grep -q "阴控" "$D/LANE-p7.md"'
out=$(timeout -k 20 300 node --test pi-agent-handoff/test/*.test.mjs 2>&1); rc=$?
if [ $rc -eq 0 ]; then echo "PASS handoff-test"; else echo "FAIL handoff-test"; echo "$out" | tail -20; fail=1; fi
ck "contract-check" 'node tests/contracts/contract-check.mjs | tail -1 | grep -qE "fail=0"'
ck "g5" 'node tools/boundary-gates.mjs g5 | tail -1 | grep -q "violations=0"'
exit $fail
