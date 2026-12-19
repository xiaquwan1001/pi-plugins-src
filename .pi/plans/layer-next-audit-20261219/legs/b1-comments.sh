#!/usr/bin/env bash
# b1-comments —— 注释精简/删除审计报告判据
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
R=".pi/plans/layer-next-audit-20261219/evidence/b-comments-audit.md"
fail=0
[ -s "$R" ] && echo "PASS report exists ($(wc -c <"$R") bytes)" || { echo "FAIL report missing"; exit 1; }
n=$(wc -l <"$R"); [ "$n" -ge 70 ] && echo "PASS lines=$n" || { echo "FAIL lines=$n (<70)"; fail=1; }
# 必须含「保留/可删/改写」三类判据与至少 1 条可机检规则（grep/node 命令或正则）
for k in 保留 可删 改写; do grep -q -- "$k" "$R" && echo "PASS has 分类:$k" || { echo "FAIL missing 分类:$k"; fail=1; }; done
grep -qE '`(grep|node|rg)' "$R" && echo "PASS has machine-check command" || { echo "FAIL no machine-check command"; fail=1; }
# 覆盖至少 8 个包
c=0; for p in pi-taskboard pi-auto pi-mailbox pi-session-integrity web-search pi-agent-handoff pi-peer-agent pi-file-write-guard pi-project-rules pi-session-registry; do grep -q -- "$p" "$R" && c=$((c+1)); done
[ "$c" -ge 8 ] && echo "PASS covers packages=$c (need>=8)" || { echo "FAIL covers packages=$c (<8)"; fail=1; }
# file:line 锚点 ≥10
a=$(grep -oE '[A-Za-z0-9_./-]+\.(mjs|ts|cjs|js):[0-9]+' "$R" | wc -l)
[ "$a" -ge 10 ] && echo "PASS file:line anchors=$a" || { echo "FAIL file:line anchors=$a (<10)"; fail=1; }
# 量化收益：须有百分比/行数级收益估算（可删行数、比例）
q=$(grep -oE '[0-9]{2,}(\.[0-9]+)?\s*(行|LOC|%|条)' "$R" | wc -l)
[ "$q" -ge 10 ] && echo "PASS quantified savings=$q" || { echo "FAIL quantified savings=$q (<10)"; fail=1; }
# 必须给出删除后不损失行为约束的判据（含「测试」或「契约」或「行为保持」）
grep -qE '行为保持|测试|契约' "$R" && echo "PASS safety criteria" || { echo "FAIL no safety criteria"; fail=1; }
exit "$fail"
