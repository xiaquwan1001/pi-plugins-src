#!/usr/bin/env bash
# lane 验收门：三态。PASS 只认文件真的存在且必填节齐全、结论带出处；缺文件=FAIL，环境缺失=SKIP（本仓内不存在 SKIP 条件）。
set -uo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
lane="${1:-}"
[ -z "$lane" ] && { echo "usage: gate.sh A|B|C"; exit 2; }

f="$ROOT/lanes/$lane/FINDINGS.md"
[ -f "$f" ] || { echo "FAIL $lane: 缺 $f"; exit 1; }

case "$lane" in
  A) req=("## 注册面" "## 重复注册" "## 重复原语") ;;
  B) req=("## owner 矩阵" "## 双重 owner" "## 隐式耦合") ;;
  C) req=("## 逐包判定" "## 精简建议" "## 风险与验收") ;;
  *) echo "FAIL: 未知 lane $lane"; exit 1 ;;
esac

lines=$(wc -l < "$f")
[ "$lines" -ge 40 ] || { echo "FAIL $lane: 只有 $lines 行，太薄"; exit 1; }

fail=0
for h in "${req[@]}"; do
  grep -qF -- "$h" "$f" || { echo "FAIL $lane: 缺节 $h"; fail=1; }
done
# 证据锚点：至少 15 处 path:line 形态
anchors=$(grep -oE '[A-Za-z0-9_./-]+\.(ts|mjs|js|json|md):[0-9]+' "$f" | wc -l)
[ "$anchors" -ge 15 ] || { echo "FAIL $lane: 证据锚点只有 $anchors 处（需 ≥15）"; fail=1; }

[ "$fail" -eq 0 ] && echo "PASS $lane（$lines 行，$anchors 处锚点）"
exit "$fail"
