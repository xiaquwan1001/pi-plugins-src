#!/usr/bin/env bash
# run.sh —— 兼容 shim（2026-12-05 起逻辑并入 pi-auto）。
# 旧参数：--all/--auto/--now/--force/--dry-run/--fg/--tmux/-C/--request 都由 pi-auto 解释。
H="$(cd -- "$(dirname -- "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
if [ "${1:-}" = "--all" ] || [ "${1:-}" = "--auto" ]; then
  shift
  exec "$H/pi-auto" sync "$@"
fi
exec "$H/pi-auto" run "$@"
