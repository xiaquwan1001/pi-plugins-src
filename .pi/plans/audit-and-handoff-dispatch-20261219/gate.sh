#!/usr/bin/env bash
# audit-and-handoff-dispatch-20261219 gate —— 薄骨架：三态口径来自共享 gatekit。
# 用法: bash gate.sh [--lane a|b|c|d|e|f|r|s|all]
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
export HERE
. "${GATEKIT:-$HOME/.pi/agent/bin/gatekit.sh}"
gk_init 'audit-and-handoff-dispatch-20261219 gate'
run_lane() { [ "$LANE" = "all" ] || [ "$LANE" = "$1" ]; }

if run_lane a; then chk 'A1 handoff: brief 去重/验收识别/human/检查点/pointer' bash "$HERE/legs/a1-handoff.sh"; fi
if run_lane b; then
  chk 'B1 pi-auto: marker v2/裸 off 清自己 marker/bg 唤醒指针' bash "$HERE/legs/b1-marker.sh"
  chk 'B2 write-guard: 过时字段清理不破兼容' bash "$HERE/legs/b2-guard.sh"
fi
if run_lane c; then chk 'C1 taskboard: schema v4 检查点/brief 暴露进度' bash "$HERE/legs/c1-taskboard.sh"; fi
if run_lane d; then chk 'D1 prompts: 矛盾/重复/过时项删除与改正' bash "$HERE/legs/d1-prompts.sh"; fi
if run_lane e; then chk 'E1 skills/config: 索引重生成/摘 project-rules/冒烟' bash "$HERE/legs/e1-skills.sh"; fi
if run_lane f; then chk 'F1 handoff-watch: stale-done 核验 + selftest' bash "$HERE/legs/f1-watch.sh"; fi
if run_lane r; then chk 'R1 reviewer: 独立复核报告' bash "$HERE/legs/r1-review.sh"; fi
if run_lane s; then chk 'S1 surface: 写面隔离 + script-exec-warn 已移除' bash "$HERE/legs/s1-surface.sh"; fi

finish
