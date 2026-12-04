#!/usr/bin/env bash
# agent-wrapper.sh —— pi-auto 拉起的会话入口（环境兜底 + 会话钉死）。
#
# 两件事：
#   1. PATH/TMPDIR/node 兜底（systemd 用户 manager 没有 node，pi 启动器会 127 退出）；
#   2. 会话钉死：只用确定性的 session id，绝不 `--continue`「取当前目录最近会话」，
#      避免把用户手开的会话续上、两个进程写同一份 jsonl。
#
# 参数原样透传给 pi（pi-auto 传 --approve --name pi-auto-<slug> "<首条指令>"）。
set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "$HERE/lib.sh"

pi_apply_runtime
pi_apply_proxy || true

pi_session_resolve "$PWD"
PI_AUTO_SID="${PI_AUTO_SESSION_ID:-$(pi_sid_current "$PI_AUTO_SESSION")}"
export PI_AUTO_SESSION_ID="$PI_AUTO_SID"
export PI_AUTO_DIR="$PWD"
export PI_AUTO_TAG="$PI_AUTO_TAG"
# 兼容层：mailbox / 旧脚本仍按 PI_BOOT_SESSION_ID / PI_RUN_DIR 判「托管会话」。
export PI_BOOT_SESSION_ID="$PI_AUTO_SID"
export PI_RUN_DIR="$PWD"
export PI_BOOT_STATE_DIR="$PI_AUTO_STATE_DIR"
export PI_BOOT_TAG="$PI_AUTO_TAG"

PI_BIN="${PI_BIN:-$HOME/.pi/agent/bin/pi}"
echo "[agent-wrapper] $(date '+%F %T') session=$PI_AUTO_SID node=$(command -v node || echo 未找到) proxy=${https_proxy:-无}" >&2
exec "$PI_BIN" --session-id "$PI_AUTO_SID" "$@"
