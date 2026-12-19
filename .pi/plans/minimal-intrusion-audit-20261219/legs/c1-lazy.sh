#!/usr/bin/env bash
# c1-lazy —— 索引+懒加载审计报告判据（覆盖/锚点/数字 + 默认 pointer/deferred 实测对拍）
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
R=".pi/plans/minimal-intrusion-audit-20261219/evidence/c-index-lazy-audit.md"
fail=0
[ -s "$R" ] && echo "PASS report exists ($(wc -c <"$R") bytes)" || { echo "FAIL report missing"; exit 1; }
n=$(wc -l <"$R"); [ "$n" -ge 70 ] && echo "PASS lines=$n" || { echo "FAIL lines=$n (<70)"; fail=1; }
for p in pi-agent-handoff pi-auto pi-taskboard pi-reload-queue; do
  grep -q -- "$p" "$R" && echo "PASS covers $p" || { echo "FAIL missing $p"; fail=1; }
done
a=$(grep -oE '[A-Za-z0-9_./-]+\.(mjs|ts|cjs|js):[0-9]+' "$R" | wc -l)
[ "$a" -ge 10 ] && echo "PASS file:line anchors=$a" || { echo "FAIL file:line anchors=$a (<10)"; fail=1; }
q=$(grep -oE '[0-9]{2,}(\.[0-9]+)?\s*(B|字符|条|%|次)?' "$R" | wc -l)
[ "$q" -ge 15 ] && echo "PASS numeric tokens=$q" || { echo "FAIL numeric tokens=$q (<15)"; fail=1; }
grep -qE '优先级|P[0-2]' "$R" && echo "PASS priority ranking" || { echo "FAIL no priority ranking"; fail=1; }
# 实测对拍：配置默认 pointer + taskboard/reload deferred 在源码中成立
grep -q 'kickoffMode: "pointer"' pi-agent-handoff/src/config.ts && echo "PASS source kickoffMode default=pointer" || { echo "FAIL source kickoffMode"; fail=1; }
[ "$(grep -c 'exposure: "deferred"' pi-taskboard/extensions/pi-taskboard.ts pi-reload-queue/extensions/pi-reload-queue.ts | awk -F: '{s+=$2} END{print s}')" -ge 2 ] && echo "PASS deferred tools present" || { echo "FAIL deferred tools"; fail=1; }
for token in 876.3 6574.3 14.95 63 159; do
  grep -q -- "$token" "$R" && echo "PASS measured $token present" || { echo "FAIL measured $token missing"; fail=1; }
done
grep -q 'BOOT_INBOX' "$R" && echo "PASS boot INBOX gap documented" || { echo "FAIL missing boot INBOX gap"; fail=1; }
exit "$fail"
