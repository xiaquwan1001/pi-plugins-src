#!/usr/bin/env bash
# gate.sh —— closeout-20261220（默认全 lane；--lane m1..m6）
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SLUG="$ROOT/.pi/plans/closeout-20261220"
export SLUG ROOT
GK_STEP_SECS=${GK_STEP_SECS:-1200}
. "$HOME/.pi/agent/bin/gatekit.sh"
gk_cd_repo
gk_init "closeout-20261220"

LANE="all"
while [ $# -gt 0 ]; do
  case "$1" in
    --lane) LANE="${2:-all}"; shift 2 ;;
    -h|--help) sed -n '2p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
  shift
done
run_lane(){ [ "$LANE" = "all" ] || [ "$LANE" = "$1" ]; }

if run_lane m1; then
  sec 1 "m1 决策收口 + hub 通知"
  chk "m1 decision docs" bash "$SLUG/legs/m1-docs.sh"
fi
if run_lane m2; then
  sec 2 "m2 wake phase1 实现"
  chk "m2 wake impl" bash "$SLUG/legs/m2-wake.sh"
fi
if run_lane m3; then
  sec 3 "m3 版本漂移修复"
  chk "m3 version drift" bash "$SLUG/legs/m3-drift.sh"
fi
if run_lane m4; then
  sec 4 "m4 taskboard 回调"
  chk "m4 callback" bash "$SLUG/legs/m4-callback.sh"
fi
if run_lane m5; then
  sec 5 "m5 全局自动状态框架"
  chk "m5 auto state framework" bash "$SLUG/legs/m5-design.sh"
fi
if run_lane m6; then
  sec 6 "m6 D1 受控演练"
  chk "m6 d1 drill" bash "$SLUG/legs/m6-drill.sh"
fi
finish
