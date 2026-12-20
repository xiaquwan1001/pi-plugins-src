#!/usr/bin/env bash
# gate.sh —— keepalive-align-r2（plugin 侧 P-1..P-7 实现门）
# 用法: bash gate.sh [--lane p1|p2|p3|p4|p5|p6|p7|r|all]
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SLUG="$ROOT/.pi/plans/keepalive-align-r2"
export SLUG ROOT
GK_STEP_SECS=${GK_STEP_SECS:-900}
. "$HOME/.pi/agent/bin/gatekit.sh"
gk_cd_repo
gk_init "keepalive-align-r2"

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

if run_lane p1; then
	sec 1 "lane p1（pi-auto-core waiting 双轨/null-deadline/prune/词表）"
	chk "p1 core waiting" bash "$SLUG/legs/p1-waiting.sh"
fi
if run_lane p2; then
	sec 2 "lane p2（taskboard 离线队列 + notify.deferred）"
	chk "p2 taskboard offline" bash "$SLUG/legs/p2-offline.sh"
fi
if run_lane p3; then
	sec 3 "lane p3（mailbox 排队写/撤 waiting + 依赖方向）"
	chk "p3 mailbox waiting" bash "$SLUG/legs/p3-mailbox.sh"
fi
if run_lane p4; then
	sec 4 "lane p4（taskboard pump opt-in 唤醒）"
	chk "p4 wake offline" bash "$SLUG/legs/p4-wake.sh"
fi
if run_lane p5; then
	sec 5 "lane p5（auto 家族 core 依赖统一）"
	chk "p5 dep unify" bash "$SLUG/legs/p5-deps.sh"
fi
if run_lane p6; then
	sec 6 "lane p6（文档/README/CHANGELOG 同步）"
	chk "p6 docs" bash "$SLUG/legs/p6-docs.sh"
fi
if run_lane p7; then
	sec 7 "lane p7（handoff relay 推导 + 跨仓夹具）"
	chk "p7 handoff fixtures" bash "$SLUG/legs/p7-fixtures.sh"
fi
if run_lane r; then
	sec 8 "lane r（独立复核）"
	chk "r reviewer gate" bash "$SLUG/legs/p8-review.sh"
fi

finish
