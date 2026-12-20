#!/usr/bin/env bash
# gate.sh —— risk-prune-20261221（默认全 lane；--lane r1|r2|n1）
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SLUG="$ROOT/.pi/plans/risk-prune-20261221"
export SLUG ROOT
GK_STEP_SECS=${GK_STEP_SECS:-900}
. "$HOME/.pi/agent/bin/gatekit.sh"
gk_cd_repo
gk_init "risk-prune-20261221"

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

if run_lane r1; then
  sec 1 "r1 taskboard R5 + pi-auto R6"
  chk "r1 gate" bash "$SLUG/legs/r1-risk.sh"
fi
if run_lane r2; then
  sec 2 "r2 integrity/mailbox/handoff R5"
  chk "r2 gate" bash "$SLUG/legs/r2-risk.sh"
fi
if run_lane n1; then
  sec 3 "n1 meta noise prune"
  chk "n1 gate" bash "$SLUG/legs/n1-noise.sh"
fi
finish
