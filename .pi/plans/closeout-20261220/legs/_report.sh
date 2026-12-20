#!/usr/bin/env bash
# 统一检查 LANE 报告存在且含 gate 退出码：0 + 阴控
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
f=".pi/plans/closeout-20261220/LANE-$1.md"
[ -s "$f" ] || { echo "missing $f"; exit 1; }
grep -q "gate 退出码：0" "$f" || { echo "missing gate rc line in $f"; exit 1; }
grep -q "阴控" "$f" || { echo "missing 阴控 in $f"; exit 1; }
