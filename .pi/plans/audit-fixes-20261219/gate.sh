#!/usr/bin/env bash
# audit-fixes-20261219 gate —— 薄骨架：三态口径来自共享 gatekit。
# 用法: bash gate.sh [--lane a|b|c|d|s|all]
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
gk_init 'audit-fixes-20261219 gate'
run_lane() { [ "$LANE" = "all" ] || [ "$LANE" = "$1" ]; }

if run_lane a; then chk 'A1 shared: homeDir/sha256Hex 收敛' bash "$HERE/legs/a1-shared.sh"; fi
if run_lane b; then chk 'B1 runtime: mailbox/开关/contract/browserfetch 修复' bash "$HERE/legs/b1-runtime.sh"; fi
if run_lane c; then chk 'C1 docs: provider 机检/ownership/registry stale' bash "$HERE/legs/c1-docs.sh"; fi
if run_lane d; then chk 'D1 split: 三个大文件模块拆分' bash "$HERE/legs/d1-split.sh"; fi
if run_lane s; then chk 'S1 surface: 写面与基线脏文件隔离' bash "$HERE/legs/s1-surface.sh"; fi

finish
