#!/usr/bin/env bash
# agent-wrapper.sh —— boot-home 里 pi 的统一入口（环境兜底 + 会话钉死 + 崩溃续接）。
#
# 三件事：
#   1. PATH/TMPDIR/node 兜底（systemd 用户 manager 没有 node，pi 启动器会 127 退出）；
#   2. 会话钉死：只用确定性的 session id，绝不 `--continue`「取当前目录最近会话」。
#      2026-11-09 事故：boot agent 和你手开的交互 pi 共用 cwd 时，旧实现把用户会话续上、
#      两个进程写同一份 jsonl，历史被写乱。现在 boot agent 只认状态文件里记的
#      <会话>-<YYYYMMDD>-<HHMMSS>（run.sh 每次新起一份时换新，见 lib.boot_sid_new）。
#   3. pi-guard 包裹：本机有内存位翻转导致 pi 静默 SIGSEGV 的历史（11-07 定案），
#      guard 在信号退出时自动续接（有界），续接必带一条消息，否则 TUI 停在输入框空转。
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
export PI_GUARD_RESUME_SESSION="$BOOT_SID"

PI_BIN="${PI_BIN:-$HOME/.pi/agent/bin/pi}"
GUARD="${GUARD_BIN:-$HOME/.local/bin/pi-guard}"

# 崩溃续接参数（原 boot-agents.conf 的 GUARD_*，现在固定写死）
export PI_GUARD_PI_BIN="$PI_BIN"
export PI_GUARD_DIR="$HOME/.local/share/pi-crash-guard/boot-agents"
export PI_GUARD_MAX_RESTARTS="${PI_GUARD_MAX_RESTARTS:-3}"
export PI_GUARD_WINDOW_MIN="${PI_GUARD_WINDOW_MIN:-30}"
export PI_GUARD_DELAY="${PI_GUARD_DELAY:-10}"
# 提示语与 watchdog 共用 lib 里那一份（文档没有「按 §三」这种陈旧章节了）
export PI_GUARD_RESUME_PROMPT="${PI_GUARD_RESUME_PROMPT:-$(boot_resume_prompt)}"
# 续接否决判据（2026-11-19 统一策略）：guard 读这两个路径——今日 done / loop off 就不重启，
# 否则会与 watchdog 互相打架（watchdog 认 done，guard 不认，同一会话还是会被拉起来）。
boot_state_init "$BOOT_SESSION" "$PWD" "$BOOT_TAG"
export PI_BOOT_STATE_DIR="$BOOT_STATE_DIR"
PI_BOOT_STATE_FILE="$(boot_state_file "$BOOT_SESSION")"; export PI_BOOT_STATE_FILE
export PI_BOOT_TAG="$BOOT_TAG"
PI_BOOT_LOOP_FILE="$(boot_loop_state_path "$PWD")"; export PI_BOOT_LOOP_FILE

if [ ! -x "$GUARD" ]; then
  echo "[agent-wrapper] 未找到 pi-guard（$GUARD），直接跑 pi" >&2
  # pi-guard 目前实体在 ~/hw-stability/scripts/guard/（已被移出早间巡检范围）：断了不能静默降级
  boot_alert ALERT "pi-guard 缺失（$GUARD）：$BOOT_SESSION 无崩溃续接，已直接跑 pi"
  exec "$PI_BIN" --session-id "$BOOT_SID" "$@"
fi

echo "[agent-wrapper] $(date '+%F %T') guard=$(basename "$GUARD") session=$BOOT_SID node=$(command -v node || echo 未找到) proxy=${https_proxy:-无}" >&2
exec "$GUARD" --session-id "$BOOT_SID" "$@"
