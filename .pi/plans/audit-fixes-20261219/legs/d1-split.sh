#!/usr/bin/env bash
# d1-split —— 大文件模块拆分判据
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
fail=0
for f in pi-taskboard/src/core/tasks-write.mjs pi-taskboard/src/core/tasks-query.mjs pi-project-rules/src/config.mjs pi-project-rules/src/snapshot.mjs pi-peer-agent/src/api-contract.mjs pi-peer-agent/src/spawn.mjs; do
  [ -s "$f" ] && echo "PASS exists $f ($(wc -l <"$f") lines)" || { echo "FAIL missing $f"; fail=1; }
done
for f in pi-taskboard/src/core/tasks.mjs pi-project-rules/src/engine.mjs pi-peer-agent/src/spawn-api.mjs; do
  n=$(wc -l <"$f"); [ "$n" -lt 650 ] && echo "PASS $f shrunk to $n lines" || { echo "FAIL $f still $n lines"; fail=1; }
  grep -q 'export' "$f" && echo "PASS $f keeps exports" || { echo "FAIL $f exports"; fail=1; }
done
timeout -k 10 240 npm test -w pi-taskboard >/tmp/fix-d1-taskboard.log 2>&1 && echo "PASS pi-taskboard tests" || { echo "FAIL pi-taskboard tests"; tail -10 /tmp/fix-d1-taskboard.log; fail=1; }
timeout -k 10 180 npm test -w pi-project-rules >/tmp/fix-d1-rules.log 2>&1 && echo "PASS pi-project-rules tests" || { echo "FAIL pi-project-rules tests"; tail -10 /tmp/fix-d1-rules.log; fail=1; }
timeout -k 10 180 npm test -w pi-peer-agent >/tmp/fix-d1-peer.log 2>&1 && echo "PASS pi-peer-agent tests" || { echo "FAIL pi-peer-agent tests"; tail -10 /tmp/fix-d1-peer.log; fail=1; }
exit "$fail"
