#!/usr/bin/env bash
# a1-split —— 功能性拆分审计报告判据：存在/体量/覆盖大包/文件:行锚点/数字可复算
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
R=".pi/plans/layer-next-audit-20261219/evidence/a-split-audit.md"
fail=0
[ -s "$R" ] && echo "PASS report exists ($(wc -c <"$R") bytes)" || { echo "FAIL report missing"; exit 1; }
n=$(wc -l <"$R"); [ "$n" -ge 70 ] && echo "PASS lines=$n" || { echo "FAIL lines=$n (<70)"; fail=1; }
# 覆盖六大重包
for p in pi-taskboard pi-auto pi-mailbox pi-session-integrity web-search pi-agent-handoff; do
  grep -q -- "$p" "$R" && echo "PASS covers $p" || { echo "FAIL missing $p"; fail=1; }
done
# 必须有 file:line 或 file(数字) 级锚点 ≥12
a=$(grep -oE '[A-Za-z0-9_./-]+\.(mjs|ts|cjs|js):[0-9]+' "$R" | wc -l)
[ "$a" -ge 12 ] && echo "PASS file:line anchors=$a" || { echo "FAIL file:line anchors=$a (<12)"; fail=1; }
# 必须有量化数字（行数/LOC/百分比）≥15 处
q=$(grep -oE '[0-9]{2,}(\.[0-9]+)?\s*(行|LOC|%|KB)?' "$R" | wc -l)
[ "$q" -ge 15 ] && echo "PASS numeric tokens=$q" || { echo "FAIL numeric tokens=$q (<15)"; fail=1; }
# 必须给出明确排序/优先级建议（含「优先级」或「P0/P1/P2」字样）
grep -qE '优先级|P[0-2]' "$R" && echo "PASS priority ranking" || { echo "FAIL no priority ranking"; fail=1; }
# 实测对拍：报告须含 pi-taskboard/src/core.mjs 的 1753 行等至少 1 个真实文件行数与盘上一致
node -e '
const fs=require("fs");const s=fs.readFileSync(".pi/plans/layer-next-audit-20261219/evidence/a-split-audit.md","utf8");
const probes=[["pi-taskboard/src/core.mjs"],["pi-auto/src/units/timer/index.ts"],["pi-mailbox/src/delivery.ts"],["pi-session-integrity/src/guard.mjs"],["pi-mailbox/bin/contract-check.mjs"]];
let hit=0;
for(const [f] of probes){if(!fs.existsSync(f))continue;const loc=fs.readFileSync(f,"utf8").split("\n").length;
  const re=new RegExp(f.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")+"[^\\n]{0,120}?"+loc+"(?![0-9])");
  if(re.test(s))hit++;}
console.log((hit>=2?"PASS":"FAIL")+" 真实文件 LOC 对拍命中="+hit+" (need>=2)");
process.exit(hit>=2?0:1);' || fail=1
exit "$fail"
