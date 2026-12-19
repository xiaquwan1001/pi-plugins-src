#!/usr/bin/env bash
# polling-trigger-investigation-20261219 gate —— 薄骨架：三态口径来自共享 gatekit。
# 用法: bash gate.sh [--lane p|all]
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
gk_init 'polling-trigger-investigation-20261219 gate'
run_lane() { [ "$LANE" = "all" ] || [ "$LANE" = "$1" ]; }
if run_lane p; then
  chk 'P1 polling: 轮询改事务/数据流可行性调查报告判据' bash "$HERE/legs/p1-polling.sh"
fi
finish
