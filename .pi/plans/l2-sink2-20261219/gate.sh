#!/usr/bin/env bash
# gate.sh —— l2-sink2-20261219（剩余重复收口：R1 复用判据→L1 registry，R2–R4 小工具→kit）
# 用法: bash gate.sh [--lane a|all]
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SLUG="$ROOT/.pi/plans/l2-sink2-20261219"
export SLUG ROOT
GK_STEP_SECS=${GK_STEP_SECS:-900}
. "$HOME/.pi/agent/bin/gatekit.sh"
gk_cd_repo
gk_init "l2-sink2-20261219"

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
	sec 0 "lane a（R1..R4 下沉 + G5 登记 + 消费方测试）"
	chk "a1 sink" bash "$SLUG/legs/a1-sink.sh"
	chk "a2 negative" bash "$SLUG/legs/a2-negative.sh"
fi

finish
