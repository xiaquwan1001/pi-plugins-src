#!/usr/bin/env bash
# nudge.sh —— 兼容 shim（2026-12-05 起实体并入 pi-auto）。
# 旧参数 --done/--all/--list/-C/消息 由 pi-auto msg|done|list 解释。
H="$(cd -- "$(dirname -- "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
case "${1:-}" in
  --done) shift; exec "$H/pi-auto" "done" "$@" ;;
  --list|-l) exec "$H/pi-auto" list ;;
  *) exec "$H/pi-auto" msg "$@" ;;
esac
