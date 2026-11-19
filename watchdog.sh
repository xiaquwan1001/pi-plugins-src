#!/usr/bin/env bash
# watchdog.sh —— 看管今天被拉起过的**所有** agent 会话（每 10 分钟，systemd timer 驱动）。
#
# 每个会话做两件事（不逐个巡检 fabric 子代理，那是会话内 agent 的活）：
#   1. pane 死了 / 会话没了 → 告警 + 有界续接（同一 session id，cwd 回到该会话的目录）；
#   2. 兜底：日志长时间不增长（STALE_ALERT_MIN）才推一条提示 + 告警一次。
# 2026-11-19：只剩两件事——死了续接、停滞告警。定时自检/停滞兜底提示已删（续轮归 grow_loop），
# 续接判据（done / loop off / 预算）与 pi-guard 共用 lib.boot_revive_blocked。
set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "$HERE/lib.sh"

# ---- 常量 ----
REVIVE_MAX=3             # 每个会话每天最多自动续接次数（成功/失败各算）
STALE_ALERT_MIN=90       # 日志这么久不增长就告警一次（不杀，避免误伤长构建）；续轮归会话内 grow_loop

# 续接提示语唯一一份在 lib（与 pi-guard 共用）
RESUME_PROMPT="$(boot_resume_prompt)"

today="$(date +%F)"

pane_state() { # pane_state <会话>
  local s="$1"
  tmux has-session -t "$s" 2>/dev/null || { echo "missing"; return 0; }
  [ "$(tmux list-panes -t "$s:" -F '#{pane_dead}' 2>/dev/null | head -1)" = "1" ] && echo dead || echo alive
}

# 同一目录已有「人手开的」pi（environ 无 PI_BOOT_SESSION_ID/PI_GUARD_DIR）就不抢
user_pi_in() { # user_pi_in <目录>
  local dir="$1" pid c
  for pid in $(pgrep -x pi 2>/dev/null); do
    c="$(readlink "/proc/$pid/cwd" 2>/dev/null)" || continue
    [ "$c" = "$dir" ] || continue
    tr '\0' '\n' <"/proc/$pid/environ" 2>/dev/null \
      | grep -qE '^PI_(BOOT_SESSION_ID|GUARD_DIR)=' || return 0
  done
  return 1
}

# 续接：唯一实现走 lib.boot_tmux_up（会话在就 respawn、没了就重建、重设 pipe-pane、记会话↔目录）
revive() { # revive <会话> <目录> <消息> <revive计数文件> <失败计数文件>
  local s="$1" dir="$2" msg="$3" rf="$4" ff="$5"
  boot_tmux_up "$s" "$dir" "$msg" || return $?
  echo "$(( $(cat "$rf" 2>/dev/null || echo 0) + 1 ))" > "$rf"
  rm -f "$ff" "$BOOT_STATE_DIR/capped.$today.$s"
  boot_log "已续接 $s（第 $(cat "$rf")/$REVIVE_MAX 次）"
}

check_session() { # check_session <会话>
  local s="$1" dir state now size entry prev_size prev_ts stale_min why lm f
  local RF="$BOOT_STATE_DIR/revive.$today.$s" FF="$BOOT_STATE_DIR/revive-fail.$today.$s"
  local SZ="$BOOT_STATE_DIR/size.$s" ST="$BOOT_STATE_DIR/stale.$s"
  dir="$(boot_session_dir_of "$s" || echo "$HOME")"
  BOOT_SESSION="$s"   # 让 boot_log 带会话名
  state="$(pane_state "$s")"; now="$(date +%s)"

  # ---- 1. 死了/没了 ----
  if [ "$state" != "alive" ]; then
    # 统一否决判据（与 pi-guard 同一份）：/loop off、今天已 --done ⇒ 不复活
    if why="$(boot_revive_blocked "$s" "$dir")"; then
      lm="$BOOT_STATE_DIR/skipped.$today.$s"
      [ -f "$lm" ] || { : >"$lm"; boot_alert NOTE "$s 已停且不续接：$why（要跑：pi-run -C $dir）"; }
      boot_log "跳过续接 $s：$why"
      return 0
    fi
    # 今日预算：成功/失败合计（原来两个上限 + 两个标记文件）
    if [ "$(cat "$RF" 2>/dev/null || echo 0)" -ge "$REVIVE_MAX" ] \
       || [ "$(cat "$FF" 2>/dev/null || echo 0)" -ge "$REVIVE_MAX" ]; then
      [ -f "$BOOT_STATE_DIR/capped.$today.$s" ] && return 0
      : > "$BOOT_STATE_DIR/capped.$today.$s"
      boot_alert ALERT "$s 今日续接已到上限（成功 $(cat "$RF" 2>/dev/null || echo 0) / 失败 $(cat "$FF" 2>/dev/null || echo 0)，上限 $REVIVE_MAX），不再自动拉起（手工：pi-run -C $dir）"
      return 0
    fi
    if user_pi_in "$dir"; then
      # 同一目录已有你手开的 pi：不抢（两个 agent 改同一批文件）——但要留一条可追溯提示
      local skipmark="$BOOT_STATE_DIR/userpi-skip.$today.$s"
      [ -f "$skipmark" ] || { : >"$skipmark"; boot_alert NOTE "$s 已停但 $dir 有你手开的 pi，让路不续接（要自动化接管：关掉那个 pi 后 $HERE/run.sh --now -C $dir）"; }
      boot_log "跳过续接 $s：用户已在 $dir 跑 pi（用户优先）"
      return 0
    fi
    boot_alert ALERT "$s $([ "$state" = missing ] && echo 'tmux 会话不存在' || echo 'pane 已死')，尝试续接"
    if revive "$s" "$dir" "$RESUME_PROMPT" "$RF" "$FF"; then
      rm -f "$BOOT_STATE_DIR/capped.$today.$s"
      : > "$SZ"
    else
      echo "$(( $(cat "$FF" 2>/dev/null || echo 0) + 1 ))" > "$FF"
      boot_alert ALERT "$s 续接失败（第 $(cat "$FF")/$REVIVE_MAX 次），tmux 返回非 0"
    fi
    return 0
  fi

  # ---- 2. 活着：记录输出增长 / 停滞告警 ----
  # 续轮由会话内 grow_loop 负责，这里只告警、不再发提示（旧 NUDGE_* 分支已删，2026-11-19）
  rm -f "$BOOT_STATE_DIR/capped.$today.$s"
  size=0
  [ -f "$BOOT_LOG_DIR/$s.log" ] && size="$(stat -c %s "$BOOT_LOG_DIR/$s.log" 2>/dev/null || echo 0)"
  entry="$(cat "$SZ" 2>/dev/null || true)"
  prev_size="${entry%% *}"; prev_ts="$(printf '%s' "$entry" | awk '{print $2}')"
  if [ "${prev_size:-}" != "$size" ] || [ -z "${prev_ts:-}" ]; then
    printf '%s %s' "$size" "$now" > "$SZ"
    rm -f "$ST"
  fi
  prev_ts="$(awk '{print $2}' "$SZ" 2>/dev/null)"
  stale_min=$(( (now - ${prev_ts:-$now}) / 60 ))
  if [ "$stale_min" -ge "$STALE_ALERT_MIN" ] && [ ! -f "$ST" ]; then
    date +%s > "$ST"
    boot_alert ALERT "$s 输出已 ${stale_min} 分钟没有增长（$size B），可能卡住"
  fi
  return 0
}

main() {
  local s names hh
  command -v tmux >/dev/null 2>&1 || { boot_alert ALERT "找不到 tmux，巡检跳过"; return 1; }
  # 夜间窗口（23:00-04:00）：会话死了不再续接 —— 那正是收尾/断电窗口，复活只会被截断
  hh="$(date +%H)"
  names="$(boot_sessions_today)"
  if [ -z "$names" ]; then
    boot_log "今天没有被拉起过的会话（无 *.$today 标记），巡检跳过"
    return 0
  fi
  if [ "$hh" -ge 23 ] || [ "$hh" -lt 4 ]; then
    for s in $names; do
      [ "$(pane_state "$s")" = alive ] || boot_log "夜间窗口：不续接已停止的 $s"
    done
    return 0
  fi
  for s in $names; do
    check_session "$s"
  done
  return 0
}

main "$@"
