#!/usr/bin/env bash
# c1-unique —— 工具独立唯一审计报告判据
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
R=".pi/plans/intrusion-sharing-split-audit-20261219/evidence/c-unique-audit.md"
fail=0
[ -s "$R" ] && echo "PASS report exists ($(wc -c <"$R") bytes)" || { echo "FAIL report missing"; exit 1; }
n=$(wc -l <"$R"); [ "$n" -ge 100 ] && echo "PASS lines=$n" || { echo "FAIL lines=$n (<100)"; fail=1; }
for p in pi-agent-handoff pi-auto pi-auto-bg pi-auto-timer context-meter pi-reload-queue web-search pi-peer-agent pi-taskboard pi-mailbox pi-session-integrity pi-project-rules pi-undo pi-plugins-ecosystem pi-wechat-gateway; do
  grep -q -- "$p" "$R" && echo "PASS covers $p" || { echo "FAIL missing $p"; fail=1; }
done
grep -qE '优先级|P[0-2]' "$R" && echo "PASS priority ranking" || { echo "FAIL no priority ranking"; fail=1; }
grep -q 'pi.session.spawn.provider' "$R" && grep -q 'pi.auto.runtime.v1' "$R" && echo "PASS provider symbols" || { echo "FAIL provider symbols missing"; fail=1; }
grep -qi 'MCP' "$R" && echo "PASS MCP duplicate surface noted" || { echo "FAIL MCP not mentioned"; fail=1; }
a=$(grep -oE '[A-Za-z0-9_./-]+\.(mjs|ts|cjs|js|json|tsv):[0-9]+' "$R" | wc -l)
[ "$a" -ge 15 ] && echo "PASS file:line anchors=$a" || { echo "FAIL file:line anchors=$a (<15)"; fail=1; }
q=$(grep -oE '[0-9]{2,}(\.[0-9]+)?\s*(个|次|条|%|字符|行)?' "$R" | wc -l)
[ "$q" -ge 25 ] && echo "PASS numeric tokens=$q" || { echo "FAIL numeric tokens=$q (<25)"; fail=1; }
M=$(node .pi/plans/intrusion-sharing-split-audit-20261219/legs/measure-unique.mjs 2>/dev/null) || { echo "FAIL measure-unique failed"; fail=1; }
if [ -n "$M" ]; then
  for token in 110 11 26 52 9 0; do
    grep -q -- "$token" "$R" && echo "PASS measured $token present" || { echo "FAIL measured $token missing ($token)"; fail=1; }
  done
  node -e 'const o=JSON.parse(process.argv[1]); if(o.regRows!==110||o.dupSurface!==0){console.error("FAIL regRows/dupSurface="+o.regRows+"/"+o.dupSurface);process.exit(1)} console.log("PASS recalc regRows=110 dupSurface=0")' "$M" || fail=1
fi
exit "$fail"
