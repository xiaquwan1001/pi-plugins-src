#!/usr/bin/env bash
# nudge.sh —— 只给 boot-home（唯一的全局管理 agent）发一条消息。
#
# 为什么只有一个目标（2026-11-11 重构）：项目不再是各自独立的 tmux 会话，而是 boot-home
# 里的 fabric 子代理。脚本不判断子代理死活、不逐个巡检 —— 它只负责把消息推给 boot-home，
# 由 agent 自己用 agents.list/status/log 去看、去续、去收尾。
#
# 2026-11-17：**定时「该自检了」的推送已取消**，续轮改由 boot-home 自己的 grow_loop 排
# （技能 pi-autonomous-loop）。本脚本现在只在三种场合被调用：watchdog 的停滞兜底、手工发言、
# 以及 --revive 续接。
#
# 用法：
#   nudge.sh <消息…>            # 给 boot-home 发（会话必须在、pane 必须活着）
#   nudge.sh --revive <消息…>   # pane 死/会话没了：respawn-pane，必要时重建会话再续接
#   nudge.sh --done             # 标记今天收工：写 done 标记并 kill boot-home（watchdog 不再复活）
#   nudge.sh --list             # 看 boot-home 当前状态
#   nudge.sh -n <消息…>         # 干跑，只打印
set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "$HERE/lib.sh"

die() { echo "nudge: $*" >&2; exit 1; }

pane_state() {
  tmux has-session -t "$BOOT_SESSION" 2>/dev/null || { echo "无会话"; return 0; }
  if [ "$(tmux list-panes -t "$BOOT_SESSION:" -F '#{pane_dead}' 2>/dev/null | head -1)" = "1" ]; then
    echo "pane 已死"
  else
    echo "活着"
  fi
}

send_msg() { # send_msg <消息> <dry>
  local msg="$1" dry="${2:-0}"
  [ "$(pane_state)" = "活着" ] || return 1
  if [ "$dry" = "1" ]; then
    printf '[dry-run] tmux send-keys -t %s: -l %q ; Enter\n' "$BOOT_SESSION" "$msg"
    return 0
  fi
  # -l 按字面发送：中文/引号/反斜杠不会被 tmux 当键名解析
  tmux send-keys -t "$BOOT_SESSION:" -l "$msg" || return 1
  sleep 0.3
  tmux send-keys -t "$BOOT_SESSION:" Enter || return 1
  printf '[%s] NUDGE %s ← %s\n' "$(date '+%F %T')" "$BOOT_SESSION" \
    "$(printf '%s' "$msg" | head -c 200)" | tee -a "$BOOT_ALERTS"
}

revive_msg() { # revive_msg <消息>
  local msg="$1"
  # 会话整个没了时 respawn-pane 必然失败，必须 new-session（同 watchdog.sh 的修法）
  if tmux has-session -t "$BOOT_SESSION" 2>/dev/null; then
    tmux respawn-pane -k -t "$BOOT_SESSION:" -c "$HOME" -- "$HERE/agent-wrapper.sh" --approve --name "$BOOT_SESSION" "$msg" \
      || die "respawn 失败：$BOOT_SESSION"
  else
    tmux new-session -d -s "$BOOT_SESSION" -c "$HOME" -- "$HERE/agent-wrapper.sh" --approve --name "$BOOT_SESSION" "$msg" \
      || die "new-session 失败：$BOOT_SESSION"
    tmux set-option -t "$BOOT_SESSION" history-limit 50000
    tmux set-option -w -t "$BOOT_SESSION:" remain-on-exit on
    tmux set-option -t "$BOOT_SESSION" destroy-unattached off
  fi
  # respawn -k 之后旧 pipe-pane 会变僵尸（ansi-strip 挂着死 socket），必须重设
  tmux pipe-pane -t "$BOOT_SESSION:" "exec '$HERE/ansi-strip' >> '$BOOT_LOG_DIR/$BOOT_SESSION.log'"
  printf '[%s] NUDGE-REVIVE %s ← %s\n' "$(date '+%F %T')" "$BOOT_SESSION" \
    "$(printf '%s' "$msg" | head -c 200)" | tee -a "$BOOT_ALERTS"
}

dry=0; mode=send
case "${1:-}" in
  --done)      date +%F > "$BOOT_STATE_DIR/done.$(date +%F)"
               printf '[%s] DONE 标记今天收工\n' "$(date '+%F %T')" | tee -a "$BOOT_ALERTS"
               tmux kill-session -t "$BOOT_SESSION" 2>/dev/null || true
               exit 0 ;;
  --list|-l)   printf '%-12s %-8s %s\n' "$BOOT_SESSION" "$(pane_state)" "$HOME"; exit 0 ;;
  --revive)    mode=revive; shift ;;
  -n|--dry-run) dry=1; shift ;;
  -h|--help|'') sed -n '2,/^set -/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
esac
[ "$#" -ge 1 ] || die "用法：nudge.sh [--revive] <消息…>"

msg="$*"
if [ "$mode" = "revive" ]; then
  revive_msg "$msg"
else
  send_msg "$msg" "$dry" || die "$BOOT_SESSION $(pane_state)（想续接用 --revive）"
fi
