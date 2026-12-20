#!/usr/bin/env bash
# P-3 —— pi-mailbox --queue-if-offline 写 by-session waiting / drain/GC 撤 / 依赖方向 g5=0。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
export D=".pi/plans/keepalive-align-r2"
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "waiting-write" 'grep -rqE "by-session|writeWaitingForSession|waiting" pi-mailbox/src/delivery/pending.ts pi-mailbox/bin/mailbox-send'
ck "lane-report" '[ -s "$D/LANE-p3.md" ] && grep -q "gate 退出码：0" "$D/LANE-p3.md" && grep -q "阴控" "$D/LANE-p3.md"'
out=$(timeout -k 20 300 node --test pi-mailbox/test/*.test.mjs 2>&1); rc=$?
if [ $rc -eq 0 ]; then echo "PASS mailbox-test $(echo "$out" | grep -E '^# (tests|pass|fail)' | tr '\n' ' ')"; else echo "FAIL mailbox-test"; echo "$out" | tail -20; fail=1; fi
ck "contract-check" 'node tests/contracts/contract-check.mjs | tail -1 | grep -qE "fail=0"'
ck "g5" 'node tools/boundary-gates.mjs g5 | tail -1 | grep -q "violations=0"'
exit $fail
