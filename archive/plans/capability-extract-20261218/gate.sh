#!/usr/bin/env bash
# gate.sh —— capability-extract-20261218（扁平：每条腿一个 legs/*.sh）
# 用法: bash gate.sh [--lane A|B|C|D|S|all]
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SLUG="$ROOT/.pi/plans/capability-extract-20261218"
export SLUG ROOT
GK_STEP_SECS=${GK_STEP_SECS:-1200}
. "$HOME/.pi/agent/bin/gatekit.sh"
gk_cd_repo
gk_init "capability-extract-20261218"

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
if run_lane A; then
	sec 1 "lane A（G5 收紧 + wechat audit-log→kit）"
	chk "A1 wechat 测试 + 结构断言" bash "$SLUG/legs/a1-wechat.sh"
	chk "A2 轻量门 typecheck/catalog/registration/g4/g5" bash "$SLUG/legs/b2-light-gates.sh"
fi
if run_lane B; then
	sec 2 "lane B（pi-hub-client）"
	chk "B1 包测试 + 迁移断言" bash "$SLUG/legs/b1-hubclient.sh"
	chk "B2 轻量门" bash "$SLUG/legs/b2-light-gates.sh"
	chk "B3 contract-check" bash "$SLUG/legs/b3-contract.sh"
fi
if run_lane C; then
	sec 3 "lane C（pi-source-gate）"
	chk "C1 包测试 + 迁移断言" bash "$SLUG/legs/c1-sourcegate.sh"
	chk "C2 轻量门" bash "$SLUG/legs/b2-light-gates.sh"
	chk "C3 contract-check" bash "$SLUG/legs/b3-contract.sh"
fi
if run_lane D; then
	sec 4 "lane D（kit 新增导出 + taskboard 迁移）"
	chk "D1 kit/taskboard 测试 + 迁移断言" bash "$SLUG/legs/d1-kit.sh"
	chk "D2 轻量门" bash "$SLUG/legs/b2-light-gates.sh"
fi

finish
