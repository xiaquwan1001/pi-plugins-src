#!/usr/bin/env bash
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
fail=0
ck(){ if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "core-040" 'node -e "const p=require(\"./pi-auto-core/package.json\"); process.exit(p.version===\"0.4.0\"?0:1)"'
ck "deps-caret-040" 'for f in pi-auto pi-auto-bg pi-auto-boot pi-auto-timer pi-auto-lease pi-agent-handoff pi-mailbox pi-taskboard; do node -e "const p=require(\"./\"+process.argv[1]+\"/package.json\"); if((p.dependencies||{})[\"pi-auto-core\"]!==\"^0.4.0\"){console.error(process.argv[1],p.dependencies[\"pi-auto-core\"]);process.exit(1)}" "$f"; done'
ck "registry-not-unpublished" '! grep -q "本地 0.4.0 未发布" registry.tsv'
ck "m3-report" 'bash .pi/plans/closeout-20261220/legs/_report.sh m3'
ck "core-tests" 'node --test pi-auto-core/test/*.test.mjs >/tmp/closeout-m3-core.log 2>&1'
ck "contract-check" 'node tests/contracts/contract-check.mjs 2>&1 | tail -1 | grep -q "fail=0"'
ck "g5" 'node tools/boundary-gates.mjs g5 2>&1 | tail -1 | grep -q "violations=0"'
exit $fail
