#!/usr/bin/env bash
# nudge.sh —— 给**一个或全部**已拉起的 agent 会话发一条消息（不判断子代理死活，那是会话内的事）。
#
# 目标解析（与 run.sh 同一套）：缺省 = $HOME 的总管会话 boot-home；`-C <目录>` = 该项目专项会话。
# 2026-11-17：定时「该自检了」已取消，续轮由会话内 grow_loop 负责；本脚本只在
#   watchdog 停滞兜底 / 手工发言 / 收尾通知（23:00、催办、硬截断）时被调用。
# 2026-11-19：多会话（总管 + 项目专项）；`--all` 批量、`--done` 支持按会话或全部。
#
# 用法：
#   nudge.sh [-C <目录>] <消息…>       会话必须在、pane 必须活着
#   nudge.sh [-C <目录>] --revive <消息…>   pane 死/会话没了：respawn 或重建后带消息续接
#   nudge.sh [--all] --done           标记今天收工（kill 会话，watchdog 不再复活）
#   nudge.sh [--all] --list [--json]  看会话状态
#   nudge.sh -n <消息…>               干跑，只打印
set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "$HERE/lib.sh"

die() { echo "nudge: $*" >&2; exit 1; }

pane_state() { # pane_state <会话>
  local s="$1"
  tmux has-session -t "$s" 2>/dev/null || { echo "无会话"; return 0; }
  if [ "$(tmux list-panes -t "$s:" -F '#{pane_dead}' 2>/dev/null | head -1)" = "1" ]; then
    echo "pane 已死"
  else
    echo "活着"
  fi
}

send_msg() { # send_msg <会话> <消息> <dry>
  local s="$1" msg="$2" dry="${3:-0}"
  [ "$(pane_state "$s")" = "活着" ] || return 1
  if [ "$dry" = "1" ]; then
    printf '[dry-run] tmux send-keys -t %s: -l %q ; Enter\n' "$s" "$msg"
    return 0
  fi
  # -l 按字面发送：中文/引号/反斜杠不会被 tmux 当键名解析
  tmux send-keys -t "$s:" -l "$msg" || return 1
  sleep 0.3
  tmux send-keys -t "$s:" Enter || return 1
  printf '[%s] NUDGE %s ← %s\n' "$(date '+%F %T')" "$s" \
    "$(printf '%s' "$msg" | head -c 200)" | tee -a "$BOOT_ALERTS"
}

revive_msg() { # revive_msg <会话> <目录> <消息>
  local s="$1" dir="$2" msg="$3"
  # 续接/重建也要记住 会话↔目录，否则 nudge / pi-run -l 之后反查不到
  printf '%s\n' "$dir" >"$BOOT_STATE_DIR/session.$s.dir"
  if [ "$s" = "boot-home" ]; then printf 'home\n' >"$BOOT_STATE_DIR/session.$s.tag"
  else printf 'proj-%s\n' "${s#boot-}" >"$BOOT_STATE_DIR/session.$s.tag"; fi
  # 会话整个没了时 respawn-pane 必然失败，必须 new-session（同 watchdog.sh 的修法）
  if tmux has-session -t "$s" 2>/dev/null; then
    tmux respawn-pane -k -t "$s:" -c "$dir" -- "$HERE/agent-wrapper.sh" --approve --name "$s" "$msg" \
      || die "respawn 失败：$s"
  else
    tmux new-session -d -s "$s" -c "$dir" -- "$HERE/agent-wrapper.sh" --approve --name "$s" "$msg" \
      || die "new-session 失败：$s"
    tmux set-option -t "$s" history-limit 50000
    tmux set-option -w -t "$s:" remain-on-exit on
    tmux set-option -t "$s" destroy-unattached off
  fi
  # respawn -k 之后旧 pipe-pane 会变僵尸（ansi-strip 挂着死 socket），必须重设
  tmux pipe-pane -t "$s:" "exec '$HERE/ansi-strip' >> '$BOOT_LOG_DIR/$s.log'"
  printf '[%s] NUDGE-REVIVE %s ← %s\n' "$(date '+%F %T')" "$s" \
    "$(printf '%s' "$msg" | head -c 200)" | tee -a "$BOOT_ALERTS"
}

dry=0; mode=send; all=0; dir_arg="${PI_RUN_DIR:-$HOME}"; json=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --done)       mode=done; shift ;;
    --all|-a)     all=1; shift ;;
    --revive|-r)  mode=revive; shift ;;
    --list|-l)    mode=list; shift ;;
    --json)       json=1; shift ;;
    -C|--dir)     dir_arg="${2:-}"; shift 2 || die "-C 需要目录" ;;
    -n|--dry-run) dry=1; shift ;;
    -h|--help)    sed -n '2,/^set -/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    --)           shift; break ;;
    -*)           die "未知选项：$1" ;;
    *)            break ;;
  esac
done

boot_session_resolve "$dir_arg"
today="$(date +%F)"

# 目标清单：--all → 今天被拉起过的全部会话；否则单个
targets() {
  if [ "$all" = "1" ]; then
    local names; names="$(boot_sessions_today)"
    [ -n "$names" ] || die "今天没有拉起过任何会话"
    printf '%s\n' "$names"
  else
    printf '%s\n' "$BOOT_SESSION"
  fi
}

case "$mode" in
  list)
    if [ "$json" = "1" ]; then
      printf '['
      first=1
      for s in $(targets); do
        d="$(boot_session_dir_of "$s" || echo '?')"; st="$(pane_state "$s")"
        [ "$first" = "1" ] || printf ','
        first=0
        printf '{"session":"%s","state":"%s","dir":"%s"}' "$s" "$st" "$d"
      done
      printf ']\n'
    else
      printf '%-24s %-8s %s\n' 会话 状态 目录
      for s in $(targets); do
        printf '%-24s %-8s %s\n' "$s" "$(pane_state "$s")" "$(boot_session_dir_of "$s" || echo '?')"
      done
    fi
    exit 0 ;;
  done)
    for s in $(targets); do
      tag="$(cat "$BOOT_STATE_DIR/session.$s.tag" 2>/dev/null || echo "home")"
      printf '%s\n' "$s" >"$BOOT_STATE_DIR/done.$today.$tag"
      tmux kill-session -t "$s" 2>/dev/null || true
      printf '[%s] DONE %s（done.%s.%s）\n' "$(date '+%F %T')" "$s" "$today" "$tag" | tee -a "$BOOT_ALERTS"
    done
    exit 0 ;;
esac

[ "$#" -ge 1 ] || die "用法：nudge.sh [-C 目录|--all] [--revive|--done|--list] <消息…>"
msg="$*"
for s in $(targets); do
  if [ "$s" = "$BOOT_SESSION" ] && [ "$all" = "0" ]; then d="$(boot_session_dir_of "$s" || echo "$BOOT_DIR")"; else d="$(boot_session_dir_of "$s" || echo "$HOME")"; fi
  if [ "$mode" = "revive" ]; then
    revive_msg "$s" "$d" "$msg"
  elif ! send_msg "$s" "$msg" "$dry"; then
    [ "$all" = "1" ] && { printf '[%s] SKIP %s（%s）\n' "$(date '+%F %T')" "$s" "$(pane_state "$s")" >>"$BOOT_ALERTS"; continue; }
    die "$s $(pane_state "$s")（想续接用 --revive）"
  fi
done
