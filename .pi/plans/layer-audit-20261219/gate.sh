#!/usr/bin/env bash
# layer-audit-20261219 gate —— 薄骨架：三态口径来自共享 gatekit（不在本文件里重复计数逻辑）。
# 用法: bash gate.sh [--lane a|b|e|all]
set -u
HERE=$(cd -- "$(dirname -- "$0")" && pwd)
REPO=$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null) || REPO=''
[ -n "$REPO" ] || REPO=$(cd -- "$HERE/../../.." && pwd)
LANE=all
while [ $# -gt 0 ]; do
  case "${1:-}" in
    --lane) LANE="${2:-all}"; shift 2 ;;
    -h|--help) sed -n '2,3p' "$0"; exit 0 ;;
    *) shift ;;
  esac
done
export ROOT="$REPO"
. "${GATEKIT:-$HOME/.pi/agent/bin/gatekit.sh}"
gk_init 'layer-audit-20261219 gate'
run_lane() { [ "$LANE" = "all" ] || [ "$LANE" = "$1" ]; }

if run_lane a; then
  chk 'A1 fix: 文档漂移修复 + 形态收敛 + verify/5 包用例' bash "$HERE/legs/a1-fix.sh"
  chk 'A2 contract: ownership/capabilities/形态判据 + plugin-review P2 归零' bash "$HERE/legs/a2-contract.sh"
fi
if run_lane b; then
  chk 'B1 research: L2 体量史报告存在/覆盖 15 包/LOC 数字与盘上一致' bash "$HERE/legs/b1-research.sh"
fi
if run_lane e; then
  chk 'E1 surface: verify.sh + release-face --tests' bash "$HERE/legs/e1-surface.sh"
fi

finish
