#!/usr/bin/env bash
# S1 —— pi-taskboard tasks-write.mjs 拆分：子模块 + 显式 barrel，14 导出名/测试/契约/G5 保持。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }

ck "barrel-short" '[ "$(wc -l < pi-taskboard/src/core/tasks-write.mjs)" -le 120 ]'
ck "submodules-exist" 'ls pi-taskboard/src/core/tasks-write/*.mjs >/dev/null 2>&1 && [ "$(ls pi-taskboard/src/core/tasks-write/*.mjs | wc -l)" -ge 2 ]'
ck "no-export-star" '! grep -qE "^\s*export\s+\*\s+from" pi-taskboard/src/core/tasks-write.mjs'
ck "exports-14" 'node --input-type=module -e "
import * as m from \"./pi-taskboard/src/core/tasks-write.mjs\";
const want=[\"blockTask\",\"cancelTask\",\"claimTask\",\"completeTask\",\"createTask\",\"depTask\",\"failTask\",\"heartbeatTask\",\"progressTask\",\"promoteTask\",\"releaseTask\",\"reopenTask\",\"rotateTasks\",\"updateTask\"].sort().join(\",\");
const got=Object.keys(m).sort().join(\",\");
if(got!==want){console.error(\"got=\"+got+\" want=\"+want);process.exit(1);}
"'
ck "g5" 'node tools/boundary-gates.mjs g5 | tail -1 | grep -q "violations=0"'
ck "contract" 'node tests/contracts/contract-check.mjs | tail -1 | grep -q "pass=34 fail=0"'
out=$(timeout -k 20 600 npm --prefix pi-taskboard test 2>&1); rc=$?
if [ $rc -eq 0 ]; then echo "PASS taskboard-test $(echo "$out" | grep -E '^# (tests|pass|fail)' | tr '\n' ' ')"; else echo "FAIL taskboard-test"; echo "$out" | tail -15; fail=1; fi
exit $fail
