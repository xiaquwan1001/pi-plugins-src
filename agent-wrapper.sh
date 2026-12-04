#!/usr/bin/env bash
# agent-wrapper.sh —— boot-home 里 pi 的统一入口（环境兜底 + 会话钉死）。
#
# 两件事：
#   1. PATH/TMPDIR/node 兜底（systemd 用户 manager 没有 node，pi 启动器会 127 退出）；
#   2. 会话钉死：只用确定性的 session id，绝不 `--continue`「取当前目录最近会话」。
#      2026-11-09 事故：boot agent 和你手开的交互 pi 共用 cwd 时，旧实现把用户会话续上、
#      两个进程写同一份 jsonl，历史被写乱。现在 boot agent 只认状态文件里记的
#      <会话>-<YYYYMMDD>-<HHMMSS>（run.sh 每次新起一份时换新，见 lib.boot_sid_new）。
#
# 2026-11-27：删掉 pi-guard 包裹（它实体在 ~/hw-stability，是自动化的唯一跨仓反向依赖；
#   该崩溃自动重启本是为硬件位翻转准备的，hw-stability 权重已降，不再在自动化链路里续）。
#   pane 里 pi 退出就退出，由启动窗口决定是否重起（见 lib.boot_just_booted）。
#
# 参数原样透传给 pi（run.sh 传 --approve --name boot-home "<首条指令>"）。
set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "$HERE/lib.sh"

boot_apply_runtime
boot_apply_proxy || true   # 有代理就用；没有就只留 no_proxy

# 会话 id 按目录派生（$HOME=boot-home，项目=boot-<slug>）：不同 cwd 本来就不会互相撞，
# 但同一目录的多个会话（总管/项目同名）靠它也分开；仍然钉死，绝不用 --continue。
# 2026-11-20：id 不再是 <会话>-<日期>（那样同一天每次都续当天最早那份），
# 而是 run.sh 每次新起时写进 sid.<会话> 的新 id；这里只读当前值，
# 崩溃续接（pi-guard/watchdog）因此续的是**当前这份**，不会被换上下文。
boot_session_resolve "$PWD"
BOOT_SID="${PI_BOOT_SESSION_ID:-$(boot_sid_current "$BOOT_SESSION")}"
export PI_BOOT_SESSION_ID="$BOOT_SID"

PI_BIN="${PI_BIN:-$HOME/.pi/agent/bin/pi}"

# 状态文件路径仍导出：会话内脚本（residual.sh / wrapup 等）靠它们定位当前会话状态
boot_state_init "$BOOT_SESSION" "$PWD" "$BOOT_TAG"
export PI_BOOT_STATE_DIR="$BOOT_STATE_DIR"
PI_BOOT_STATE_FILE="$(boot_state_file "$BOOT_SESSION")"; export PI_BOOT_STATE_FILE
export PI_BOOT_TAG="$BOOT_TAG"
PI_AUTO_STATE_FILE="$(boot_auto_state_file "$PWD")"; export PI_AUTO_STATE_FILE

echo "[agent-wrapper] $(date '+%F %T') session=$BOOT_SID node=$(command -v node || echo 未找到) proxy=${https_proxy:-无}" >&2
exec "$PI_BIN" --session-id "$BOOT_SID" "$@"
