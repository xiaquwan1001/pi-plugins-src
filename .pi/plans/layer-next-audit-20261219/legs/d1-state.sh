#!/usr/bin/env bash
# d1-state —— 状态机→数据流简单迁移设计审计报告判据
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
R=".pi/plans/layer-next-audit-20261219/evidence/d-state-dataflow-audit.md"
fail=0
[ -s "$R" ] && echo "PASS report exists ($(wc -c <"$R") bytes)" || { echo "FAIL report missing"; exit 1; }
n=$(wc -l <"$R"); [ "$n" -ge 70 ] && echo "PASS lines=$n" || { echo "FAIL lines=$n (<70)"; fail=1; }
# 必须点名候选状态机（至少 3 个域）
c=0; for k in pi-taskboard pi-session-integrity pi-auto pi-mailbox pi-peer-agent; do grep -q -- "$k" "$R" && c=$((c+1)); done
[ "$c" -ge 3 ] && echo "PASS covers state-machine domains=$c (need>=3)" || { echo "FAIL domains=$c (<3)"; fail=1; }
# 必须给出目标模型关键词（数据流/纯函数/归约/事件日志/声明式 至少 2 类）
m=0; for k in 数据流 纯函数 归约 reducer 事件日志 声明式; do grep -q -- "$k" "$R" && m=$((m+1)); done
[ "$m" -ge 2 ] && echo "PASS target model keywords=$m (need>=2)" || { echo "FAIL target model keywords=$m (<2)"; fail=1; }
# 必须给分步迁移路线（含阶段/步骤与风险/回滚）
grep -qE '阶段|步骤|路线' "$R" && echo "PASS migration route" || { echo "FAIL no migration route"; fail=1; }
grep -qE '回滚|风险|兼容' "$R" && echo "PASS risk/rollback" || { echo "FAIL no risk/rollback"; fail=1; }
# file:line 锚点 ≥12
a=$(grep -oE '[A-Za-z0-9_./-]+\.(mjs|ts|cjs|js):[0-9]+' "$R" | wc -l)
[ "$a" -ge 12 ] && echo "PASS file:line anchors=$a" || { echo "FAIL file:line anchors=$a (<12)"; fail=1; }
# 量化复杂度：状态/分支/SQL/转换点计数 ≥12 处数字
q=$(grep -oE '[0-9]{2,}(\.[0-9]+)?\s*(行|LOC|%|条|个|次)' "$R" | wc -l)
[ "$q" -ge 12 ] && echo "PASS numeric tokens=$q" || { echo "FAIL numeric tokens=$q (<12)"; fail=1; }
# 必须有优先级/建议起点
grep -qE '优先级|P[0-2]|起点|建议' "$R" && echo "PASS priority/start" || { echo "FAIL no priority/start"; fail=1; }
exit "$fail"
