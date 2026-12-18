#!/usr/bin/env bash
# gate.sh —— session-inject-20261218 收口门禁（扁平：每条腿一个 legs/*.sh）
# 用法: bash gate.sh [--lane A|B|S|all]
# 退出码（gatekit 三态）: 0 全过 / 1 有 FAIL / 3 只有 SKIP
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SLUG="$ROOT/.pi/plans/session-inject-20261218"
export SLUG ROOT
GK_STEP_SECS=${GK_STEP_SECS:-1200}
. "$HOME/.pi/agent/bin/gatekit.sh"
gk_cd_repo
gk_init "session-inject-20261218"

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
	sec 1 "lane A（pi-session-inject 包 + 接入元数据 + docs/gates）"
	chk "A1 包测试全绿 + 导出面齐全" bash "$SLUG/legs/a1-package.sh"
	chk "A2 typecheck/catalog/registration/G5/verify" bash "$SLUG/legs/a2-gates.sh"
fi
if run_lane B; then
	sec 2 "lane B（5 消费方迁移 + contract-check）"
	chk "B1 五消费包 npm test 全绿" bash "$SLUG/legs/b1-consumers.sh"
	chk "B2 contract-check 全绿" bash "$SLUG/legs/b2-contract.sh"
	chk "B3 迁移结构断言 + G5 legacy 清空" bash "$SLUG/legs/b3-structure.sh"
fi
if run_lane S; then
	sec 3 "lane S（收口：全仓门）"
	chk "S1 tools/verify.sh 全绿" bash "$SLUG/legs/s1-verify.sh"
fi

finish
