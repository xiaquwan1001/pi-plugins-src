#!/usr/bin/env bash
# gate.sh —— capability-converge3-20261218（下一轮：lane H 等触发门 / lane I 五处内联存量）
# 用法: bash gate.sh [--lane H|I|E|all]
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SLUG="$ROOT/.pi/plans/capability-converge3-20261218"
export SLUG ROOT
GK_STEP_SECS=${GK_STEP_SECS:-1200}
. "$HOME/.pi/agent/bin/gatekit.sh"
gk_cd_repo
gk_init "capability-converge3-20261218"

LANE="all"
while [ $# -gt 0 ]; do
	case "$1" in
		--lane) LANE="${2:-all}"; shift 2 ;;
		-h | --help) sed -n '2,3p' "$0"; exit 0 ;;
		*) echo "unknown arg: $1" >&2; exit 2 ;;
	esac
	shift
done

run_lane() { [ "$LANE" = "all" ] || [ "$LANE" = "$1" ]; }

if run_lane E; then
	sec 0 "E（写面声明存在）"
	chk "E1 surface: expected-paths 条目前缀都在盘上" bash "$SLUG/legs/e1-surface.sh"
fi
if run_lane I; then
	sec 1 "lane I（5 处内联存量 + G5 内联 pattern）"
	chk "I1 内联收口/登记 + 包测试 + G5" bash "$SLUG/legs/i1-inline.sh"
fi
if run_lane H; then
	sec 2 "lane H（hub HTTP 合并；触发门满足后才跑）"
	chk "H1 hub HTTP 单一面 + 三包测试 + G5 hub-http" bash "$SLUG/legs/h1-hub-http.sh"
fi

finish
