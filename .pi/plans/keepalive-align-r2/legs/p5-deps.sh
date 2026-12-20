#!/usr/bin/env bash
# P-5 —— pi-auto-bg/timer/boot 的 pi-auto-core 依赖统一（无 ^0.2.0 混装）。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
export D=".pi/plans/keepalive-align-r2"
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "no-core-02" 'for p in pi-auto-bg pi-auto-timer pi-auto-boot; do node -e "const d=require(\"./$p/package.json\").dependencies[\"pi-auto-core\"]||\"\"; if(/0\.2\.0/.test(d)){console.error(\"$p \"+d);process.exit(1)}"; done'
ck "core-dep-04" 'for p in pi-auto-bg pi-auto-timer pi-auto-boot; do node -e "const d=require(\"./$p/package.json\").dependencies[\"pi-auto-core\"]||\"\"; if(!/0\.4\.0/.test(d)){console.error(\"$p \"+d);process.exit(1)}"; done'
ck "lane-report" '[ -s "$D/LANE-p5.md" ] && grep -q "gate 退出码：0" "$D/LANE-p5.md"'
for p in pi-auto-bg pi-auto-timer pi-auto-boot; do
  out=$(timeout -k 20 300 npm --prefix "$p" test 2>&1); rc=$?
  if [ $rc -eq 0 ]; then echo "PASS $p-test"; else echo "FAIL $p-test"; echo "$out" | tail -15; fail=1; fi
done
ck "contract-check" 'node tests/contracts/contract-check.mjs | tail -1 | grep -qE "fail=0"'
ck "g5" 'node tools/boundary-gates.mjs g5 | tail -1 | grep -q "violations=0"'
exit $fail
