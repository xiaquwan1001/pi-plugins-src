#!/usr/bin/env bash
# gate.sh —— capability-ownership-20261218 收口门禁（扁平：每条腿一个 legs/*.sh）
# 用法: bash gate.sh [--lane A|B|S|all]
# 退出码（gatekit 三态）: 0 全过 / 1 有 FAIL / 3 只有 SKIP
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SLUG="$ROOT/.pi/plans/capability-ownership-20261218"
export SLUG ROOT
GK_STEP_SECS=${GK_STEP_SECS:-1200}
. "$HOME/.pi/agent/bin/gatekit.sh"
gk_cd_repo
gk_init "capability-ownership-20261218"

LANE="all"
while [ $# -gt 0 ]; do
	case "$1" in
		--lane) LANE="${2:-all}"; shift 2 ;;
		-h | --help) sed -n '2,4p' "$0"; exit 0 ;;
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
	sec 1 "lane A（能力归属文档 + G5 能力单一实现棘轮）"
	chk "A1 G5 干净仓全绿" bash "$SLUG/legs/a1-g5.sh"
	chk "A2 G5 阴性对照（注入第二份实现必红）" bash "$SLUG/legs/a2-g5-negative.sh"
	chk "A3 capabilities.md 分层/能力表齐" bash "$SLUG/legs/a3-doc.sh"
fi
if run_lane B; then
	sec 2 "lane B（kit 基元 + 第一批迁移）"
	chk "B1 5 包 npm test 全绿" bash "$SLUG/legs/b1-tests.sh"
	chk "B2 typecheck 全绿" bash "$SLUG/legs/b2-typecheck.sh"
	chk "B4 结构断言（kit 导出/迁移落位）" bash "$SLUG/legs/b4-structure.sh"
fi
if run_lane S; then
	sec 3 "lane S（收口：全仓门）"
	chk "S1 tools/verify.sh 全绿" bash "$SLUG/legs/s1-verify.sh"
fi

finish
