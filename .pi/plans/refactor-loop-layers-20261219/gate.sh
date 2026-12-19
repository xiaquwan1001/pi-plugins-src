#!/usr/bin/env bash
# refactor-loop-layers-20261219 gate —— 薄骨架：三态口径来自共享 gatekit。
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
gk_init 'refactor-loop-layers-20261219 gate'
run_lane() { [ "$LANE" = "all" ] || [ "$LANE" = "$1" ]; }

if run_lane a; then
  chk 'A1 loop: pi-auto 最简 loop（policy/loop.ts + settle 驱动 + 阴性用例 + README）' bash "$HERE/legs/a1-loop.sh"
fi
if run_lane b; then
  chk 'B1 mailbox: delivery.ts 拆 plan/drain + barrel 兼容，用例绿' bash "$HERE/legs/b1-mailbox.sh"
fi
if run_lane c; then
  chk 'C1 layer: plugin-review structure 0 findings + ownership/capabilities/README 分层文档同步' bash "$HERE/legs/c1-layer.sh"
fi
if run_lane d; then
  chk 'D1 handoff: 扩展装配拆 parts，源码文本用例/契约读取面对齐，用例绿' bash "$HERE/legs/d1-handoff.sh"
fi
if run_lane e; then
  chk 'E1 surface: expected-paths 全在盘上 + 全仓 verify/affected tests' bash "$HERE/legs/e1-surface.sh"
fi

finish
