#!/usr/bin/env bash
# P-6 —— README/docs/CHANGELOG 同步（waiting 双轨/by-session/prune/30min 与现行版本）。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
export D=".pi/plans/keepalive-align-r2"
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "core-readme-waiting" 'grep -q "by-session" pi-auto-core/README.md && grep -q "pruneWaiting" pi-auto-core/README.md && grep -q "30" pi-auto-core/README.md'
ck "ownership-current" '! grep -q "AUTO_API_VERSION=2" docs/ownership.md'
ck "lane-report" '[ -s "$D/LANE-p6.md" ] && grep -q "gate 退出码：0" "$D/LANE-p6.md"'
ck "contract-check" 'node tests/contracts/contract-check.mjs | tail -1 | grep -qE "fail=0"'
ck "g5" 'node tools/boundary-gates.mjs g5 | tail -1 | grep -q "violations=0"'
exit $fail
