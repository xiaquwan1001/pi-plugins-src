#!/usr/bin/env bash
# gate.sh —— plugin-review 审计修复（2026-12-18）收口门禁（扁平：每条腿一个 legs/*.sh）
# 用法: bash gate.sh [--lane A|B|C|D|S|all]
# 退出码（gatekit 三态）: 0 全过 / 1 有 FAIL / 3 只有 SKIP
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SLUG="$ROOT/.pi/plans/plugin-review-fixes-20261218"
export SLUG ROOT
GK_STEP_SECS=${GK_STEP_SECS:-900}
. "$HOME/.pi/agent/bin/gatekit.sh"
gk_cd_repo
gk_init "plugin-review-fixes-20261218"

LANE="all"
while [ $# -gt 0 ]; do
	case "$1" in
		--lane) LANE="${2:-all}"; shift 2 ;;
		-h | --help) sed -n '2,5p' "$0"; exit 0 ;;
		*) echo "unknown arg: $1" >&2; exit 2 ;;
	esac
	shift
done

run_lane() { [ "$LANE" = "all" ] || [ "$LANE" = "$1" ]; }

if run_lane A; then
	sec 1 "lane A（8 包 README 主题补齐）"
	source "$SLUG/legs/a1-docs.sh"
fi
if run_lane B; then
	sec 2 "lane B（plugin-review 健壮性 + 基线报告）"
	source "$SLUG/legs/b1-review.sh"
fi
if run_lane C; then
	sec 3 "lane C（write-guard 拦截热点复核）"
	source "$SLUG/legs/c1-write-guard.sh"
fi
if run_lane D; then
	sec 4 "lane D（reload-queue 正常路径遥测）"
	source "$SLUG/legs/d1-reload-queue.sh"
fi
if run_lane S; then
	sec 5 "lane S（收口：全仓门）"
	source "$SLUG/legs/s1-verify.sh"
fi

finish
