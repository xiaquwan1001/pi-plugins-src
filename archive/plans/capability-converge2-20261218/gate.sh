#!/usr/bin/env bash
# gate.sh —— capability-converge2-20261218（扁平：每条腿一个 legs/*.sh）
# 用法: bash gate.sh [--lane A|B1|B2|C|E|all]
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SLUG="$ROOT/.pi/plans/capability-converge2-20261218"
export SLUG ROOT
GK_STEP_SECS=${GK_STEP_SECS:-1200}
. "$HOME/.pi/agent/bin/gatekit.sh"
gk_cd_repo
gk_init "capability-converge2-20261218"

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
	sec 0 "E（写面声明存在 + hub 层未动）"
	chk "E1 surface: expected-paths 条目前缀都在盘上" bash "$SLUG/legs/e1-surface.sh"
	chk "E2 hub HTTP 边界：本批未改 hub HTTP/lease 文件" bash "$SLUG/legs/e2-hub-untouched.sh"
fi
if run_lane A; then
	sec 1 "lane A（taskboard/wechat/web-search/ecosystem 去副本）"
	chk "A1 包测试 + 迁移断言" bash "$SLUG/legs/a1-lane-a.sh"
fi
if run_lane B1; then
	sec 2 "lane B1（kit 0.6.5 + registry/mailbox 去副本）"
	chk "B1 包测试 + 迁移断言" bash "$SLUG/legs/b1-kit-shrink.sh"
fi
if run_lane B2; then
	sec 3 "lane B2（hub-client/source-gate/auto contract 去副本）"
	chk "B2 包测试 + 迁移断言" bash "$SLUG/legs/b2-zero-dep.sh"
fi
if run_lane C; then
	sec 4 "lane C（元数据 / G5 收紧 / 文档 / 全量门）"
	chk "C1 元数据与全量轻门 + 全量 verify" bash "$SLUG/legs/c1-gate-docs.sh"
	chk "C2 hub HTTP 规划记录存在且声明延后" bash "$SLUG/legs/c2-hub-doc.sh"
fi

finish
