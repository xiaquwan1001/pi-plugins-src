#!/usr/bin/env bash
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
export D=".pi/plans/wake-mechanism-r1"
fail=0
ck(){ if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "d1-resumeOnly" 'grep -q "resumeOnly" "$D/PLUGIN-WAKE-DESIGN.md" && grep -q "resumeOnly" "$D/HUB-WAKE-AGREEMENT.md" && ! grep -q "推荐新端点.*wake" "$D/HUB-WAKE-AGREEMENT.md"'
ck "p1-merge" 'grep -q "no-drain-progress" "$D/HUB-WAKE-AGREEMENT.md" && grep -q "cwd_mismatch" "$D/HUB-WAKE-AGREEMENT.md"'
ck "p2-reasons" 'grep -q "spawn-hour-cap" "$D/PLUGIN-WAKE-DESIGN.md" && grep -q "spawn-hour-cap" "$D/HUB-WAKE-AGREEMENT.md"'
ck "boot-silence" 'grep -q "resume.*boot" "$D/HUB-WAKE-AGREEMENT.md" || grep -q "boot-brief" "$D/HUB-WAKE-AGREEMENT.md"'
ck "truncated-policy" 'grep -qi "truncated" "$D/PLUGIN-WAKE-DESIGN.md" && grep -qi "truncated" "$D/HUB-WAKE-AGREEMENT.md"'
ck "hub-notice" '[ -s "$HOME/pi-hub/.pi/plans/keepalive-impl-r1/NOTICE-wake-restart.md" ] && grep -q "update" "$HOME/pi-hub/.pi/plans/keepalive-impl-r1/NOTICE-wake-restart.md"'
ck "m1-report" 'bash .pi/plans/closeout-20261220/legs/_report.sh m1'
ck "wake-gate" 'bash .pi/plans/wake-mechanism-r1/gate.sh >/tmp/closeout-m1-wakegate.log 2>&1 && tail -1 /tmp/closeout-m1-wakegate.log | grep -q "fail=0"'
ck "gateplan-m1" 'gateplan check .pi/plans/wake-mechanism-r1 2>&1 | grep -q "FAIL=0"'
exit $fail
