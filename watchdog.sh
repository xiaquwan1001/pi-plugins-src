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

# ---- 阈值：统一在 lib.sh「自动化条件」段（BOOT_REVIVE_MAX / BOOT_STALE_ALERT_MIN）----

# 续接提示语唯一一份在 lib（与 pi-guard 共用）
RESUME_PROMPT="$(boot_resume_prompt)"

today="$(date +%F)"

# 续接：唯一实现走 lib.boot_tmux_up（会话在就 respawn、没了就重建、重设 pipe-pane、记会话↔目录）
revive() { # <会话> <目录> <消息>；成功后清失败计数与 capped
  local s="$1" dir="$2" msg="$3" ok
  boot_tmux_up "$s" "$dir" "$msg" || return $?
  ok=$(( $(boot_state_get "$s" reviveOk) + 1 ))
  boot_state_set "$s" reviveOk "$ok"
  boot_state_set "$s" reviveFail 0
  boot_state_set "$s" capped ""
  boot_log "已续接 $s（第 $ok/$BOOT_REVIVE_MAX 次）"
}

check_session() { # check_session <会话>
  local s="$1" dir state now size prev_size prev_ts stale_min today deny ff
  today="$(date +%F)"
  dir="$(boot_session_dir_of "$s" || echo "$HOME")"
  # shellcheck disable=SC2034  # 让 boot_log 带会话名
  BOOT_SESSION="$s"
  boot_state_init "$s" "$dir" "$(boot_session_tag_of "$s")"
  state="$(boot_pane_state "$s")"; now="$(date +%s)"

  # ---- 1. 死了/没了：续接门禁唯一实现在 lib.boot_revive_deny ----
  if [ "$state" != "alive" ]; then
    if deny="$(boot_revive_deny "$s" "$dir")"; then
      case "$deny" in
        night)
          boot_log "夜间窗口：不续接已停止的 $s" ;;
        booted)
          boot_log "不在上电窗口（开机 $(boot_uptime_min) 分钟 / 当前不在 $BOOT_MORNING_FROM-$BOOT_MORNING_TO）：不续接已停止的 $s（要跑：pi-ctl -C $dir）" ;;
        done|loop)
          if [ "$(boot_state_get "$s" skip)" != "$today" ]; then
            boot_state_set "$s" skip "$today"
            boot_alert NOTE "$s 已停且不续接：$(boot_revive_blocked "$s" "$dir")（要跑：pi-ctl -C $dir）"
          fi
          boot_log "跳过续接 $s：$deny" ;;
        budget)
          if [ "$(boot_state_get "$s" capped)" != "$today" ]; then
            boot_state_set "$s" capped "$today"
            boot_alert ALERT "$s 今日续接已到上限（成功 $(boot_state_get "$s" reviveOk) / 失败 $(boot_state_get "$s" reviveFail)，上限 $BOOT_REVIVE_MAX），不再自动拉起（手工：pi-ctl -C $dir）"
          fi ;;
        userpi)
          if [ "$(boot_state_get "$s" userpiSkip)" != "$today" ]; then
            boot_state_set "$s" userpiSkip "$today"
            boot_alert NOTE "$s 已停但 $dir 有你手开的 pi，让路不续接（要自动化接管：关掉那个 pi 后 $HERE/run.sh --now -C $dir）"
          fi
          boot_log "跳过续接 $s：用户已在 $dir 跑 pi（用户优先）" ;;
      esac
      return 0
    fi
    boot_alert ALERT "$s $([ "$state" = missing ] && echo 'tmux 会话不存在' || echo 'pane 已死')，尝试续接"
    if revive "$s" "$dir" "$RESUME_PROMPT"; then
      boot_state_set "$s" size 0
      boot_state_set "$s" sizeTs 0
    else
      ff="$(boot_state_get "$s" reviveFail)"
      boot_state_set "$s" reviveFail "$(( ${ff:-0} + 1 ))"
      boot_alert ALERT "$s 续接失败（第 $(( ${ff:-0} + 1 ))/$BOOT_REVIVE_MAX 次），tmux 返回非 0"
    fi
    return 0
  fi

  # ---- 2. 活着：记录输出增长 / 停滞告警 ----
  # 续轮由会话内 grow_loop 负责，这里只告警、不再发提示（旧 NUDGE_* 分支已删，2026-11-19）
  [ "$(boot_state_get "$s" capped)" = "" ] || boot_state_set "$s" capped ""
  size=0
  [ -f "$BOOT_LOG_DIR/$s.log" ] && size="$(stat -c %s "$BOOT_LOG_DIR/$s.log" 2>/dev/null || echo 0)"
  prev_size="$(boot_state_get "$s" size)"; prev_ts="$(boot_state_get "$s" sizeTs)"
  if [ "${prev_size:-}" != "$size" ] || [ -z "${prev_ts:-}" ] || [ "${prev_ts:-0}" = 0 ]; then
    boot_state_set "$s" size "$size"
    boot_state_set "$s" sizeTs "$now"
    boot_state_set "$s" staleTs ""
  fi
  prev_ts=$(boot_state_get "$s" sizeTs)
  stale_min=$(( (now - ${prev_ts:-$now}) / 60 ))
  if [ "$stale_min" -ge "$BOOT_STALE_ALERT_MIN" ] && [ -z "$(boot_state_get "$s" staleTs)" ]; then
    boot_state_set "$s" staleTs "$now"
    boot_alert ALERT "$s 输出已 ${stale_min} 分钟没有增长（$size B），可能卡住"
  fi
  return 0
}

main() {
  local s names
  command -v tmux >/dev/null 2>&1 || { boot_alert ALERT "找不到 tmux，巡检跳过"; return 1; }
  # 夜间窗口（23:00-04:00）：会话死了不再续接 —— 那正是收尾/断电窗口，复活只会被截断
  names="$(boot_sessions_today)"
  if [ -z "$names" ]; then
    boot_log "今天没有被拉起过的会话（无 *.$today 标记），巡检跳过"
    return 0
  fi
  # 夜间窗口不续接（判据在 check_session → boot_revive_deny；这里只做集装箱跳过）
  if boot_in_night; then
    for s in $names; do
      [ "$(boot_pane_state "$s")" = alive ] || boot_log "夜间窗口：不续接已停止的 $s"
    done
    return 0
  fi
  for s in $names; do
    check_session "$s"
  done
  return 0
}

main "$@"
