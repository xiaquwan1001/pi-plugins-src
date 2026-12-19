#!/usr/bin/env bash
# a1-prompt —— 预注入提示词审计报告判据（存在/覆盖/锚点/数字 + 用 TS AST 重算对拍）
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
R=".pi/plans/minimal-intrusion-audit-20261219/evidence/a-prompt-injection-audit.md"
fail=0
[ -s "$R" ] && echo "PASS report exists ($(wc -c <"$R") bytes)" || { echo "FAIL report missing"; exit 1; }
n=$(wc -l <"$R"); [ "$n" -ge 80 ] && echo "PASS lines=$n" || { echo "FAIL lines=$n (<80)"; fail=1; }
for p in pi-agent-handoff pi-peer-agent web-search pi-auto pi-auto-timer pi-auto-bg context-meter pi-taskboard; do
  grep -q -- "$p" "$R" && echo "PASS covers $p" || { echo "FAIL missing $p"; fail=1; }
done
a=$(grep -oE '[A-Za-z0-9_./-]+\.(mjs|ts|cjs|js):[0-9]+' "$R" | wc -l)
[ "$a" -ge 12 ] && echo "PASS file:line anchors=$a" || { echo "FAIL file:line anchors=$a (<12)"; fail=1; }
q=$(grep -oE '[0-9]{2,}(\.[0-9]+)?\s*(字符|条|%|倍)?' "$R" | wc -l)
[ "$q" -ge 30 ] && echo "PASS numeric tokens=$q" || { echo "FAIL numeric tokens=$q (<30)"; fail=1; }
grep -qE '优先级|P[0-2]' "$R" && echo "PASS priority ranking" || { echo "FAIL no priority ranking"; fail=1; }
# 真实数字对拍：用 TS AST 重算，报告必须写出当前的 handoff/peer/guidelines/total 精确值
M=$(NODE_PATH="$PWD/node_modules" node .pi/plans/minimal-intrusion-audit-20261219/legs/measure-prompt.mjs . 2>/dev/null) || { echo "FAIL measure-prompt failed"; fail=1; }
if [ -n "$M" ]; then
  for token in 1576 146 688 744 519 3496 7011 2410; do
    grep -q -- "$token" "$R" && echo "PASS measured $token present" || { echo "FAIL measured $token missing"; fail=1; }
  done
  # 对拍：重算值必须是 7011（若源码改动，报告数字要同步，否则此门红）
  node -e 'const o=JSON.parse(process.argv[1]); if(o.totals.promptFields!==7011){console.error("FAIL totals.promptFields="+o.totals.promptFields);process.exit(1)} console.log("PASS recalc promptFields=7011")' "$M" || fail=1
fi
exit "$fail"
