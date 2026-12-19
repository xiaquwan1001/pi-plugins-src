#!/usr/bin/env bash
# split-units-20261219 gate —— 薄骨架：三态口径来自共享 gatekit。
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
gk_init 'split-units-20261219 gate'
run_lane() { [ "$LANE" = "all" ] || [ "$LANE" = "$1" ]; }

if run_lane a; then
  chk 'A1 contract: 契约 gate/快照/文档外置到 tests/contracts 与 docs/，入口/引用/门禁全同步' bash "$HERE/legs/a1-contract.sh"
fi
if run_lane c; then
  chk 'C1 module-splits: taskboard core/boot、web-search keyring、integrity guard-utils 模块拆分' bash "$HERE/legs/c1-splits.sh"
fi
if run_lane b; then
  chk 'B1 auto-split: pi-auto-core L1 + pi-auto-timer/pi-auto-bg L2 独立包，门禁/文档/台账同步' bash "$HERE/legs/b1-auto.sh"
fi
if run_lane d; then
  chk 'D1 comments: 臃肿/流水账注释清理（P0/P1）且门/用例仍绿' bash "$HERE/legs/d1-comments.sh"
fi
if run_lane e; then
  chk 'E1 surface: expected-paths 全在盘上 + release-face --tests' bash "$HERE/legs/e1-surface.sh"
fi

finish
