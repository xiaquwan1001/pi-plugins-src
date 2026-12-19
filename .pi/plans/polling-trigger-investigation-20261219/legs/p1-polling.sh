#!/usr/bin/env bash
# p1-polling —— 轮询改事务触发/数据流可行性报告判据
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
R=".pi/plans/polling-trigger-investigation-20261219/evidence/polling-trigger-investigation.md"
fail=0
[ -s "$R" ] && echo "PASS report exists ($(wc -c <"$R") bytes)" || { echo "FAIL report missing"; exit 1; }
n=$(wc -l <"$R"); [ "$n" -ge 120 ] && echo "PASS lines=$n" || { echo "FAIL lines=$n (<120)"; fail=1; }
for p in pi-auto pi-auto-bg pi-auto-timer pi-auto-core pi-mailbox pi-session-registry pi-session-integrity pi-taskboard pi-wechat-gateway pi-hub-client; do
  grep -q -- "$p" "$R" && echo "PASS covers $p" || { echo "FAIL missing $p"; fail=1; }
done
for k in 事务 数据流 可行性 优先级; do grep -q -- "$k" "$R" && echo "PASS has $k" || { echo "FAIL missing $k"; fail=1; }; done
a=$(grep -oE '[A-Za-z0-9_./-]+\.(mjs|ts|cjs|js|timer|service):[0-9]+' "$R" | wc -l)
[ "$a" -ge 20 ] && echo "PASS file:line anchors=$a" || { echo "FAIL file:line anchors=$a (<20)"; fail=1; }
q=$(grep -oE '[0-9]{2,}(\.[0-9]+)?\s*(个|次|条|%|字符|行|ms|秒)?' "$R" | wc -l)
[ "$q" -ge 35 ] && echo "PASS numeric tokens=$q" || { echo "FAIL numeric tokens=$q (<35)"; fail=1; }
M=$(node .pi/plans/polling-trigger-investigation-20261219/legs/measure-poll.mjs 2>/dev/null) || { echo "FAIL measure-poll failed"; fail=1; }
if [ -n "$M" ]; then
  for token in 207 23 24; do
    grep -q -- "$token" "$R" && echo "PASS measured $token present" || { echo "FAIL measured $token missing ($token)"; fail=1; }
  done
  node -e 'const o=JSON.parse(process.argv[1]); if(o.intervals!==6||o.timeouts!==23){console.error("FAIL intervals/timeouts="+o.intervals+"/"+o.timeouts);process.exit(1)} console.log("PASS recalc intervals=6 timeouts=23")' "$M" || fail=1
fi
exit "$fail"
