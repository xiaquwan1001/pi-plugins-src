#!/usr/bin/env bash
# pi-sub-view 的验收门禁入口（三态：0 过 / 1 挂 / 77 诚实 SKIP）
#
#   bash .pi/plans/pi-sub-view/gate.sh      # = 仓内 tests/gate.sh
#
# 2026-12-06（1.0.0 in-session 重写）起，旧版这个文件里的 A1–A11 / B1–B6 / D1–D6 / E1–E4
# 都在验已被删除的 CLI（view.mjs、终端 inspector 后端），所以整份删掉，只留一个转发：
# 真正的检查面在 `pi-sub-view/tests/gate.sh`（随发布包走，克隆或 npm i -g 后能复跑）。
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
GATE="$ROOT/pi-sub-view/tests/gate.sh"

if [ ! -f "$GATE" ]; then
  echo "gate: 1 FAIL —— 找不到 $GATE" >&2
  exit 1
fi

exec bash "$GATE" "$@"
