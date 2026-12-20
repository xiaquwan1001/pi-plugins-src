#!/usr/bin/env bash
# S2 —— pi-peer-agent spawn.mjs 拆分：子模块 + 显式 barrel，5 导出名/测试/G5 保持。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }

ck "barrel-short" '[ "$(wc -l < pi-peer-agent/src/spawn.mjs)" -le 120 ]'
ck "submodules-exist" 'ls pi-peer-agent/src/spawn/*.mjs >/dev/null 2>&1 && [ "$(ls pi-peer-agent/src/spawn/*.mjs | wc -l)" -ge 2 ]'
ck "no-export-star" '! grep -qE "^\s*export\s+\*\s+from" pi-peer-agent/src/spawn.mjs'
ck "exports-5" 'node --input-type=module -e "
import * as m from \"./pi-peer-agent/src/spawn.mjs\";
const want=[\"listSpawned\",\"notifyPeers\",\"resolveAllowFile\",\"spawn\",\"transports\"].sort().join(\",\");
const got=Object.keys(m).sort().join(\",\");
if(got!==want){console.error(\"got=\"+got+\" want=\"+want);process.exit(1);}
"'
ck "g5" 'node tools/boundary-gates.mjs g5 | tail -1 | grep -q "violations=0"'
out=$(timeout -k 20 600 npm --prefix pi-peer-agent test 2>&1); rc=$?
if [ $rc -eq 0 ]; then echo "PASS peer-agent-test $(echo "$out" | grep -E '^# (tests|pass|fail)' | tr '\n' ' ')"; else echo "FAIL peer-agent-test"; echo "$out" | tail -15; fail=1; fi
exit $fail
