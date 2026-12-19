#!/usr/bin/env bash
# minimal-intrusion-audit-20261219 gate —— 薄骨架：三态口径来自共享 gatekit。
# 用法: bash gate.sh [--lane a|b|c|d|all]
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
gk_init 'minimal-intrusion-audit-20261219 gate'
run_lane() { [ "$LANE" = "all" ] || [ "$LANE" = "$1" ]; }

if run_lane a; then
  chk 'A1 prompt: 预注入提示词审计报告判据' bash "$HERE/legs/a1-prompt.sh"
fi
if run_lane b; then
  chk 'B1 runtime: 运行时消息注入/开关审计报告判据' bash "$HERE/legs/b1-runtime.sh"
fi
if run_lane c; then
  chk 'C1 lazy: 索引+懒加载审计报告判据' bash "$HERE/legs/c1-lazy.sh"
fi
if run_lane d; then
  chk 'D1 surface: expected-paths 全在盘上且产品代码零改动' bash "$HERE/legs/d1-surface.sh"
fi

finish
