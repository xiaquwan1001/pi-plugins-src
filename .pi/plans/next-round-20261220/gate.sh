#!/usr/bin/env bash
# gate.sh —— next-round-20261220（拆分 / 工具统一与能力下沉 / 保活+boot+mailbox 商议稿）
# 用法: bash gate.sh [--lane p|q|u|k|b|m|r|all]
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SLUG="$ROOT/.pi/plans/next-round-20261220"
export SLUG ROOT
GK_STEP_SECS=${GK_STEP_SECS:-900}
. "$HOME/.pi/agent/bin/gatekit.sh"
gk_cd_repo
gk_init "next-round-20261220"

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

if run_lane p; then
	sec 1 "lane p（pi-taskboard tasks-write 拆分）"
	chk "p taskboard split" bash "$SLUG/legs/p1-split.sh"
fi
if run_lane q; then
	sec 2 "lane q（pi-peer-agent spawn 拆分）"
	chk "q peer-agent split" bash "$SLUG/legs/q1-split.sh"
fi
if run_lane u; then
	sec 3 "lane u（工具统一与能力下沉）"
	chk "u1 unify-sink" bash "$SLUG/legs/u1-unify.sh"
fi
if run_lane k; then
	sec 4 "lane k（会话保活核对商议稿）"
	chk "k1 keepalive consult" bash "$SLUG/legs/k1-consult.sh"
fi
if run_lane b; then
	sec 5 "lane b（自动化 boot + lobcorp 商议稿）"
	chk "b1 boot-lobcorp consult" bash "$SLUG/legs/b1-consult.sh"
fi
if run_lane m; then
	sec 6 "lane m（mailbox 唤醒能力边界草案）"
	chk "m1 mailbox-wake consult" bash "$SLUG/legs/m1-consult.sh"
fi
if run_lane r; then
	sec 7 "lane r（独立复核）"
	chk "r1 reviewer gate" bash "$SLUG/legs/r1-review.sh"
fi

finish
