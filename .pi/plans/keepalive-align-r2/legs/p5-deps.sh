#!/usr/bin/env bash
# P-5 —— pi-auto 家族及消费方 pi-auto-core 依赖统一 ^0.4.0（无 0.2/0.3 混装）。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
export D=".pi/plans/keepalive-align-r2"
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "core-dep-04" 'for p in pi-auto-bg pi-auto-timer pi-auto-boot pi-auto pi-auto-lease pi-agent-handoff pi-taskboard; do node -e "const d=require(\"./$p/package.json\").dependencies[\"pi-auto-core\"]||\"\"; if(d!==\"^0.4.0\"){console.error(\"$p \"+d);process.exit(1)}"; done'
ck "no-core-old-grep" '! grep -lE "\"pi-auto-core\": \"\^0\.[23]\.0\"" pi-auto*/package.json pi-agent-handoff/package.json pi-taskboard/package.json pi-mailbox/package.json 2>/dev/null | grep -q .'
ck "npm-ls" 'npm ls pi-auto-core --all >/dev/null 2>&1'
ck "lane-report" '[ -s "$D/LANE-p5.md" ] && grep -q "gate 退出码：0" "$D/LANE-p5.md"'
for p in pi-auto-bg pi-auto-timer pi-auto-boot; do
  out=$(timeout -k 20 300 npm --prefix "$p" test 2>&1); rc=$?
  if [ $rc -eq 0 ]; then echo "PASS $p-test"; else echo "FAIL $p-test"; echo "$out" | tail -15; fail=1; fi
done
ck "contract-check" 'node tests/contracts/contract-check.mjs | tail -1 | grep -qE "fail=0"'
ck "g5" 'node tools/boundary-gates.mjs g5 | tail -1 | grep -q "violations=0"'
exit $fail
