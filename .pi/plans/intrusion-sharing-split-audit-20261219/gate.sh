#!/usr/bin/env bash
# intrusion-sharing-split-audit-20261219 gate —— 薄骨架：三态口径来自共享 gatekit。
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
gk_init 'intrusion-sharing-split-audit-20261219 gate'
run_lane() { [ "$LANE" = "all" ] || [ "$LANE" = "$1" ]; }

if run_lane a; then
  chk 'A1 intrusion: 最小化侵入与干扰（续）审计报告判据' bash "$HERE/legs/a1-intrusion.sh"
fi
if run_lane b; then
  chk 'B1 sharing: 依赖库共享审计报告判据' bash "$HERE/legs/b1-sharing.sh"
fi
if run_lane c; then
  chk 'C1 unique: 工具独立唯一审计报告判据' bash "$HERE/legs/c1-unique.sh"
fi
if run_lane d; then
  chk 'D1 split: 功能不相交拆分审计报告判据' bash "$HERE/legs/d1-split.sh"
fi
if run_lane e; then
  chk 'E1 surface: expected-paths 全在盘上且审计未新增计划外改动' bash "$HERE/legs/e1-surface.sh"
fi

finish
