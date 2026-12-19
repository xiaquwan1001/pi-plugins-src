#!/usr/bin/env bash
# layer-next-audit-20261219 gate —— 薄骨架：三态口径来自共享 gatekit。
# 用法: bash gate.sh [--lane a|b|c|d|e|all]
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
gk_init 'layer-next-audit-20261219 gate'
run_lane() { [ "$LANE" = "all" ] || [ "$LANE" = "$1" ]; }

if run_lane a; then
  chk 'A1 split: 功能性拆分审计报告判据' bash "$HERE/legs/a1-split.sh"
fi
if run_lane b; then
  chk 'B1 comments: 注释精简审计报告判据' bash "$HERE/legs/b1-comments.sh"
fi
if run_lane c; then
  chk 'C1 contract: 契约独立成测试单元审计报告判据' bash "$HERE/legs/c1-contract.sh"
fi
if run_lane d; then
  chk 'D1 state: 状态机→数据流审计报告判据' bash "$HERE/legs/d1-state.sh"
fi
if run_lane e; then
  chk 'E1 surface: expected-paths 全在盘上' bash "$HERE/legs/e1-surface.sh"
fi

finish
