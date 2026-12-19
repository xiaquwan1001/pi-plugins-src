#!/usr/bin/env bash
# d1-split —— 功能不相交拆分审计报告判据
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
R=".pi/plans/intrusion-sharing-split-audit-20261219/evidence/d-split-audit.md"
fail=0
[ -s "$R" ] && echo "PASS report exists ($(wc -c <"$R") bytes)" || { echo "FAIL report missing"; exit 1; }
n=$(wc -l <"$R"); [ "$n" -ge 100 ] && echo "PASS lines=$n" || { echo "FAIL lines=$n (<100)"; fail=1; }
for p in pi-taskboard pi-mailbox pi-agent-handoff pi-auto pi-auto-core pi-auto-timer pi-auto-bg pi-session-integrity web-search pi-file-write-guard pi-project-rules pi-peer-agent pi-session-registry pi-plugin-kit pi-plugins-ecosystem pi-reload-queue pi-undo context-meter; do
  grep -q -- "$p" "$R" && echo "PASS covers $p" || { echo "FAIL missing $p"; fail=1; }
done
grep -qE '优先级|P[0-2]' "$R" && echo "PASS priority ranking" || { echo "FAIL no priority ranking"; fail=1; }
a=$(grep -oE '[A-Za-z0-9_./-]+\.(mjs|ts|cjs|js|json):[0-9]+' "$R" | wc -l)
[ "$a" -ge 18 ] && echo "PASS file:line anchors=$a" || { echo "FAIL file:line anchors=$a (<18)"; fail=1; }
q=$(grep -oE '[0-9]{2,}(\.[0-9]+)?\s*(个|次|条|%|字符|行)?' "$R" | wc -l)
[ "$q" -ge 30 ] && echo "PASS numeric tokens=$q" || { echo "FAIL numeric tokens=$q (<30)"; fail=1; }
M=$(node .pi/plans/intrusion-sharing-split-audit-20261219/legs/measure-split.mjs 2>/dev/null) || { echo "FAIL measure-split failed"; fail=1; }
if [ -n "$M" ]; then
  for token in 196 33592 132 989 15; do
    grep -q -- "$token" "$R" && echo "PASS measured $token present" || { echo "FAIL measured $token missing ($token)"; fail=1; }
  done
  node -e 'const o=JSON.parse(process.argv[1]); if(o.sourceLines!==33592){console.error("FAIL sourceLines="+o.sourceLines);process.exit(1)} console.log("PASS recalc sourceLines=33592")' "$M" || fail=1
fi
exit "$fail"
