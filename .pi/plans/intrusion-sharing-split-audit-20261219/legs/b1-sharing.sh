#!/usr/bin/env bash
# b1-sharing —— 依赖库共享审计报告判据
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
R=".pi/plans/intrusion-sharing-split-audit-20261219/evidence/b-sharing-audit.md"
fail=0
[ -s "$R" ] && echo "PASS report exists ($(wc -c <"$R") bytes)" || { echo "FAIL report missing"; exit 1; }
n=$(wc -l <"$R"); [ "$n" -ge 100 ] && echo "PASS lines=$n" || { echo "FAIL lines=$n (<100)"; fail=1; }
for p in pi-plugin-kit pi-auto-core pi-session-registry pi-session-inject pi-hub-client pi-source-gate mcp-stdio-server pi-taskboard pi-mailbox pi-agent-handoff pi-peer-agent pi-wechat-gateway web-search pi-session-integrity pi-plugins-ecosystem pi-project-rules; do
  grep -q -- "$p" "$R" && echo "PASS covers $p" || { echo "FAIL missing $p"; fail=1; }
done
grep -qE '优先级|P[0-2]' "$R" && echo "PASS priority ranking" || { echo "FAIL no priority ranking"; fail=1; }
a=$(grep -oE '[A-Za-z0-9_./-]+\.(mjs|ts|cjs|js|json):[0-9]+' "$R" | wc -l)
[ "$a" -ge 20 ] && echo "PASS file:line anchors=$a" || { echo "FAIL file:line anchors=$a (<20)"; fail=1; }
q=$(grep -oE '[0-9]{2,}(\.[0-9]+)?\s*(次|条|%|字符|行)?' "$R" | wc -l)
[ "$q" -ge 30 ] && echo "PASS numeric tokens=$q" || { echo "FAIL numeric tokens=$q (<30)"; fail=1; }
M=$(node .pi/plans/intrusion-sharing-split-audit-20261219/legs/measure-sharing.mjs 2>/dev/null) || { echo "FAIL measure-sharing failed"; fail=1; }
if [ -n "$M" ]; then
  for token in 196 67 70 40 20 132 17; do
    grep -q -- "$token" "$R" && echo "PASS measured $token present" || { echo "FAIL measured $token missing ($token)"; fail=1; }
  done
  node -e 'const o=JSON.parse(process.argv[1]); if(o.internalDeps!==40){console.error("FAIL internalDeps="+o.internalDeps);process.exit(1)} console.log("PASS recalc internalDeps=40")' "$M" || fail=1
fi
exit "$fail"
