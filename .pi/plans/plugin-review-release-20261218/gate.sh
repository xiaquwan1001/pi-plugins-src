#!/usr/bin/env bash
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; SLUG="$ROOT/.pi/plans/plugin-review-release-20261218"; export SLUG ROOT
. "$HOME/.pi/agent/bin/gatekit.sh"; gk_cd_repo; gk_init "plugin-review-release-20261218"
GK_STEP_SECS=${GK_STEP_SECS:-900}
LANE="all"; while [ $# -gt 0 ]; do case "$1" in --lane) LANE="${2:-all}"; shift 2;; -h|--help) sed -n '2,4p' "$0"; exit 0;; *) exit 2;; esac; done
run_lane(){ [ "$LANE" = "all" ] || [ "$LANE" = "$1" ]; }
if run_lane R; then sec 1 "lane R 预发版门"; source "$SLUG/legs/r1-verify.sh"; fi
if run_lane P; then sec 2 "lane P 发布门"; source "$SLUG/legs/p1-publish.sh"; source "$SLUG/legs/p2-git.sh"; fi
finish
