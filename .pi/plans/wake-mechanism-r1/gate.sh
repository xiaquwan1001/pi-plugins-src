#!/usr/bin/env bash
# gate.sh —— wake-mechanism-r1（plugin↔hub 唤醒机制设计：审计 + 商议稿 + 复核）
# 用法: bash gate.sh [--lane a|b|c|all]
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SLUG="$ROOT/.pi/plans/wake-mechanism-r1"
export SLUG ROOT
GK_STEP_SECS=${GK_STEP_SECS:-900}
. "$HOME/.pi/agent/bin/gatekit.sh"
gk_cd_repo
gk_init "wake-mechanism-r1"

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

if run_lane a; then
	sec 1 "lane A（plugin 侧唤醒审计+设计）"
	chk "A plugin wake design" bash "$SLUG/legs/a1-design.sh"
fi
if run_lane b; then
	sec 2 "lane B（hub 侧缺口+协定草案）"
	chk "B hub wake agreement" bash "$SLUG/legs/b1-agreement.sh"
fi
if run_lane c; then
	sec 3 "lane C（独立复核）"
	chk "C reviewer" bash "$SLUG/legs/c1-review.sh"
fi

finish
