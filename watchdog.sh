#!/usr/bin/env bash
# watchdog.sh —— 看管今天被拉起过的**所有** agent 会话（每 10 分钟，systemd timer 驱动）。
#
# 每个会话做两件事（不逐个巡检 fabric 子代理，那是会话内 agent 的活）：
#   1. pane 死了 / 会话没了 → 告警 + 有界续接（同一 session id，cwd 回到该会话的目录）；
#   2. 兜底：日志长时间不增长（STALE_ALERT_MIN）才推一条提示 + 告警一次。
# 2026-11-17：定时自检消息默认关闭（NUDGE_EVERY_MIN=0），续轮交给会话内 grow_loop。
# 想回旧行为：NUDGE_EVERY_MIN=45。
set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "$HERE/lib.sh"

# ---- 常量 ----
REVIVE_MAX=3             # 每个会话每天最多自动续接次数
NUDGE_EVERY_MIN=0        # 定期自检消息间隔（0 = 关闭；续轮由 agent 的 grow_loop 负责）
NUDGE_FALLBACK_MIN=120   # 兜底提示的最小重发间隔（仅停滞时用）
STALE_ALERT_MIN=90       # 日志这么久不增长就告警一次（不杀，避免误伤长构建）
RESUME_PROMPT="你刚被看门狗续接，上下文已恢复。先看子代理状态（agents.list({scope:\"lineage\"}) + 日志），
把卡住/已死的重派或自己接手；本轮告一段落按 §三 决定要不要 grow_loop 排下一轮
（还有 local-actionable 的活就排，只剩人工/审批/环境门就写 stop proof 停下）。"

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

# 续接：会话在就 respawn-pane；会话整个没了必须 new-session（respawn 对不存在会话必然非 0）
revive() { # revive <会话> <目录> <消息> <revive计数文件> <失败计数文件>
  local s="$1" dir="$2" msg="$3" rf="$4" ff="$5" rc=1
  if tmux has-session -t "$s" 2>/dev/null; then
    tmux respawn-pane -k -t "$s:" -c "$dir" -- "$HERE/agent-wrapper.sh" --approve --name "$s" "$msg"
    rc=$?
  else
    tmux new-session -d -s "$s" -c "$dir" -- "$HERE/agent-wrapper.sh" --approve --name "$s" "$msg"
    rc=$?
    if [ "$rc" -eq 0 ]; then
      tmux set-option -t "$s" history-limit 50000
      tmux set-option -w -t "$s:" remain-on-exit on
      tmux set-option -t "$s" destroy-unattached off
    fi
  fi
  [ "$rc" -eq 0 ] || return "$rc"
  # 记住 会话↔目录（重建后 nudge/pi-run -l 还能反查）
  printf '%s\n' "$dir" >"$BOOT_STATE_DIR/session.$s.dir"
  if [ "$s" = "boot-home" ]; then printf 'home\n' >"$BOOT_STATE_DIR/session.$s.tag"
  else printf 'proj-%s\n' "${s#boot-}" >"$BOOT_STATE_DIR/session.$s.tag"; fi
  # respawn -k 后旧 pipe-pane 变僵尸，必须重设
  tmux pipe-pane -t "$s:" "exec '$HERE/ansi-strip' >> '$BOOT_LOG_DIR/$s.log'"
  echo "$(( $(cat "$rf" 2>/dev/null || echo 0) + 1 ))" > "$rf"
  rm -f "$ff" "$BOOT_STATE_DIR/revive-failed-capped.$s"
  boot_log "已续接 $s（第 $(cat "$rf")/$REVIVE_MAX 次）"
}

check_session() { # check_session <会话>
  local s="$1" dir state now size entry prev_size prev_ts stale_min last_nudge msg="" f
  local RF="$BOOT_STATE_DIR/revive.$today.$s" FF="$BOOT_STATE_DIR/revive-fail.$today.$s"
  local SZ="$BOOT_STATE_DIR/size.$s" ND="$BOOT_STATE_DIR/nudge.$s" ST="$BOOT_STATE_DIR/stale.$s"
  dir="$(boot_session_dir_of "$s" || echo "$HOME")"
  BOOT_SESSION="$s"   # 让 boot_log 带会话名
  state="$(pane_state "$s")"; now="$(date +%s)"

  # ---- 1. 死了/没了 ----
  if [ "$state" != "alive" ]; then
    # 循环被关（/loop off 或夜间收尾写入）⇒ 不复活：否则会反复复活一个已明确收工的会话
    if ! boot_loop_enabled "$dir"; then
      local lm="$BOOT_STATE_DIR/loopoff-skip.$today.$s"
      [ -f "$lm" ] || { : >"$lm"; boot_alert NOTE "$s 已停且 loop 开关为关，不自动续接（要跑：pi-run -C $dir）"; }
      boot_log "跳过续接 $s：/loop 已关（$(boot_loop_state_path "$dir")）"
      return 0
    fi
    if [ "$(cat "$RF" 2>/dev/null || echo 0)" -ge "$REVIVE_MAX" ]; then
      [ -f "$BOOT_STATE_DIR/dead-capped.$s" ] && return 0
      : > "$BOOT_STATE_DIR/dead-capped.$s"
      boot_alert ALERT "$s 今天已续接 $REVIVE_MAX 次，不再自动拉起（手工：tmux attach -t $s / pi-run -C $dir）"
      return 0
    fi
    if user_pi_in "$dir"; then
      # 同一目录已有你手开的 pi：不抢（两个 agent 改同一批文件）——但要留一条可追溯提示
      local skipmark="$BOOT_STATE_DIR/userpi-skip.$today.$s"
      [ -f "$skipmark" ] || { : >"$skipmark"; boot_alert NOTE "$s 已停但 $dir 有你手开的 pi，让路不续接（要自动化接管：关掉那个 pi 后 $HERE/run.sh --now -C $dir）"; }
      boot_log "跳过续接 $s：用户已在 $dir 跑 pi（用户优先）"
      return 0
    fi
    if [ "$(cat "$FF" 2>/dev/null || echo 0)" -ge "$REVIVE_MAX" ]; then
      [ -f "$BOOT_STATE_DIR/revive-failed-capped.$s" ] && return 0
      : > "$BOOT_STATE_DIR/revive-failed-capped.$s"
      boot_alert ALERT "$s 连续 $REVIVE_MAX 次续接失败，今日不再自动尝试（手工：$HERE/run.sh --now -C $dir）"
      return 0
    fi
    boot_alert ALERT "$s $([ "$state" = missing ] && echo 'tmux 会话不存在' || echo 'pane 已死')，尝试续接"
    if revive "$s" "$dir" "$RESUME_PROMPT" "$RF" "$FF"; then
      rm -f "$BOOT_STATE_DIR/dead-capped.$s"
      : > "$SZ"
    else
      echo "$(( $(cat "$FF" 2>/dev/null || echo 0) + 1 ))" > "$FF"
      boot_alert ALERT "$s 续接失败（第 $(cat "$FF")/$REVIVE_MAX 次），tmux 返回非 0"
    fi
    return 0
  fi

  # ---- 2. 活着：记录输出增长 / 停滞 ----
  rm -f "$BOOT_STATE_DIR/dead-capped.$s"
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

  # ---- 3. 消息推送：默认只在「停滞」时兜底一次 ----
  last_nudge="$(cat "$ND" 2>/dev/null || echo 0)"
  if [ "${NUDGE_EVERY_MIN:-0}" -gt 0 ] && [ $(( now - last_nudge )) -ge $(( NUDGE_EVERY_MIN * 60 )) ]; then
    msg="【看门狗 · 定时自检】每 ${NUDGE_EVERY_MIN} 分钟一次：用 agents.list({scope:\"lineage\"}) 加日志核对子代理进度，处理卡住/失败的重派或接手；没有子代理在跑且任务已完成，就一两句汇报后停下等人。"
  elif [ "$stale_min" -ge "$STALE_ALERT_MIN" ] \
       && [ $(( now - last_nudge )) -ge $(( NUDGE_FALLBACK_MIN * 60 )) ]; then
    msg="【看门狗 · 停滞兜底】已 ${stale_min} 分钟没有输出。核对子代理状态（agents.list({scope:\"lineage\"}) + 日志）后二选一：① 还有能做的活 → 本轮收尾时 grow_loop({after_seconds}) 排下一轮；② 只剩人工/审批/环境门 → 写 stop proof 后停下等人。别空转。"
  else
    return 0
  fi
  if "$HERE/nudge.sh" -C "$dir" "$msg" >/dev/null 2>&1; then
    date +%s > "$ND"
    boot_log "已给 $s 发提示消息（stale=${stale_min}min）"
  else
    boot_log "$s 提示消息发送失败（下轮会走续接分支）"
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
