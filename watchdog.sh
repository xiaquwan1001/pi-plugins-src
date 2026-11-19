#!/usr/bin/env bash
# watchdog.sh —— 只盯 boot-home 一个会话（每 10 分钟，systemd timer 驱动）。
#
# 重构要点（2026-11-11）：项目已经不是各自的 tmux 会话，而是 boot-home 里的 fabric 子代理，
# 所以这里**不再逐个巡检子代理**。它只做两件事：
#   1. boot-home 的 pane 死了 → 告警 + 有界续接（agent-wrapper.sh，同一 session id）；
#   2. 兜底：日志长时间不增长（STALE_ALERT_MIN）才推一条提示 + 告警一次。
#
# 2026-11-17 变更：**定时自检消息默认关闭**（NUDGE_EVERY_MIN=0）。续轮交给 agent 自己的
# grow_loop（技能 pi-autonomous-loop）：它每轮结束按需排下一次唤醒，不再需要外部每 45 分钟敲。
# 想回到旧行为：把 NUDGE_EVERY_MIN 改回 45（或环境变量 NUDGE_EVERY_MIN=45）。
set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "$HERE/lib.sh"

# ---- 常量 ----
REVIVE_MAX=3             # 每个会话每天最多自动续接次数
NUDGE_EVERY_MIN=0        # 定期自检消息间隔（0 = 关闭；续轮由 agent 的 grow_loop 负责）
NUDGE_FALLBACK_MIN=120   # 兜底提示的最小重发间隔（仅停滞时用）
STALE_ALERT_MIN=90       # 日志这么久不增长就告警一次（不杀，避免误伤长构建）
RESUME_PROMPT="你刚被看门狗续接，上下文已恢复。先看子代理状态（agents.list({scope:\"lineage\"}) + 各自的日志），
把卡住/已死的重新派出去或自己接手，继续完成本轮任务；本轮告一段落时按 §三 决定要不要 grow_loop 排下一轮
（还有 local-actionable 的活就排，只剩人工/审批/环境门就写 stop proof 停下）。"

today="$(date +%F)"
SIZE_FILE="$BOOT_STATE_DIR/size.$BOOT_SESSION"      # "<字节> <最后增长时刻> <已告警过>"
NUDGE_FILE="$BOOT_STATE_DIR/nudge.$BOOT_SESSION"    # 上次自检消息的时间戳
REVIVE_FILE="$BOOT_STATE_DIR/revive.$today.$BOOT_SESSION"
REVIVE_FAIL_FILE="$BOOT_STATE_DIR/revive-fail.$today.$BOOT_SESSION"
STALE_FILE="$BOOT_STATE_DIR/stale.$BOOT_SESSION"    # 本次停滞已告警的时间戳
pane_state() {
  tmux has-session -t "$BOOT_SESSION" 2>/dev/null || { echo "missing"; return 0; }
  [ "$(tmux list-panes -t "$BOOT_SESSION:" -F '#{pane_dead}' 2>/dev/null | head -1)" = "1" ] \
    && echo dead || echo alive
}
# 用户在同目录（$HOME）手开了交互 pi 时不抢：两个 pi 共用一个 cwd 会互相踩会话
user_pi_in_home() {
  local pid c
  for pid in $(pgrep -x pi 2>/dev/null); do
    c="$(readlink "/proc/$pid/cwd" 2>/dev/null)" || continue
    [ "$c" = "$HOME" ] || continue
    tr '\0' '\n' <"/proc/$pid/environ" 2>/dev/null \
      | grep -qE '^PI_(BOOT_SESSION_ID|GUARD_DIR)=' || return 0
  done
  return 1
}

count_revive() { cat "$REVIVE_FILE" 2>/dev/null || echo 0; }
bump_revive()  { echo "$(( $(count_revive) + 1 ))" > "$REVIVE_FILE"; }
count_fail()   { cat "$REVIVE_FAIL_FILE" 2>/dev/null || echo 0; }

# 续接：会话还在就 respawn-pane；会话整个没了（tmux server 重启/被 kill）必须 new-session ——
# respawn-pane 对不存在的会话必然非 0，旧实现因此整夜每 10 分钟刷一次「续接失败」却永不成功。
revive() {
  local msg="$1" rc=1
  if tmux has-session -t "$BOOT_SESSION" 2>/dev/null; then
    tmux respawn-pane -k -t "$BOOT_SESSION:" -c "$HOME" -- "$HERE/agent-wrapper.sh" --approve --name "$BOOT_SESSION" "$msg"
    rc=$?
  else
    tmux new-session -d -s "$BOOT_SESSION" -c "$HOME" -- "$HERE/agent-wrapper.sh" --approve --name "$BOOT_SESSION" "$msg"
    rc=$?
    if [ "$rc" -eq 0 ]; then
      tmux set-option -t "$BOOT_SESSION" history-limit 50000
      tmux set-option -w -t "$BOOT_SESSION:" remain-on-exit on
      tmux set-option -t "$BOOT_SESSION" destroy-unattached off
    fi
  fi
  [ "$rc" -eq 0 ] || return "$rc"
  # respawn -k 后旧 pipe-pane 变僵尸，必须重设
  tmux pipe-pane -t "$BOOT_SESSION:" "exec '$HERE/ansi-strip' >> '$BOOT_LOG_DIR/$BOOT_SESSION.log'"
  bump_revive
  rm -f "$REVIVE_FAIL_FILE" "$BOOT_STATE_DIR/revive-failed-capped.$BOOT_SESSION"
  boot_log "已续接 $BOOT_SESSION（第 $(count_revive)/$REVIVE_MAX 次）"
}

main() {
  command -v tmux >/dev/null 2>&1 || { boot_alert ALERT "找不到 tmux，巡检跳过"; return 1; }

  # 只巡「今天 run.sh 真的拉起过 boot-home」的那一轮。
  # 2026-11-19：判据从 last-run-date 改为 home.<今天> —— 日常模式（run.sh --now / pi-run）
  # 不写 last-run-date（那是「早晨那一轮已跑过」的标记），但同样写 home.<今天>，也要被看管。
  if [ ! -f "$BOOT_STATE_DIR/home.$today" ]; then
    boot_log "今天没有拉起过 $BOOT_SESSION（home.$today 缺失，last-run-date=$(cat "$BOOT_STATE_DIR/last-run-date" 2>/dev/null || echo 无)），巡检跳过"
    return 0
  fi
  # 用户已标记「做完了」（nudge.sh --done）→ 不复活、不打扰
  if [ -f "$BOOT_STATE_DIR/done.$today" ]; then
    boot_log "用户已标记今天收工（done.$today），巡检跳过"
    return 0
  fi

  local state now size entry prev_size prev_ts stale_min last_nudge
  state="$(pane_state)"
  now="$(date +%s)"

  # ---- 1. 死了/没了 ----
  if [ "$state" != "alive" ]; then
    if [ "$(count_revive)" -ge "$REVIVE_MAX" ]; then
      [ -f "$BOOT_STATE_DIR/dead-capped.$BOOT_SESSION" ] && return 0
      : > "$BOOT_STATE_DIR/dead-capped.$BOOT_SESSION"
      boot_alert ALERT "$BOOT_SESSION 今天已续接 $(count_revive) 次，不再自动拉起（手工：tmux attach -t $BOOT_SESSION）"
      return 0
    fi
    if user_pi_in_home; then
      boot_log "跳过续接 $BOOT_SESSION：用户已在 $HOME 跑 pi（用户优先）"
      return 0
    fi
    # 续接失败也计数：否则失败一次就每 10 分钟重试并刷一条 ALERT（11-14 整夜 8 连击）
    if [ "$(count_fail)" -ge "$REVIVE_MAX" ]; then
      [ -f "$BOOT_STATE_DIR/revive-failed-capped.$BOOT_SESSION" ] && return 0
      : > "$BOOT_STATE_DIR/revive-failed-capped.$BOOT_SESSION"
      boot_alert ALERT "$BOOT_SESSION 连续 $(count_fail) 次续接失败，今日不再自动尝试（手工：tmux new -s $BOOT_SESSION 或 $HERE/run.sh --force）"
      return 0
    fi
    boot_alert ALERT "$BOOT_SESSION $([ "$state" = missing ] && echo 'tmux 会话不存在' || echo 'pane 已死')，尝试续接"
    if revive "$RESUME_PROMPT"; then
      rm -f "$BOOT_STATE_DIR/dead-capped.$BOOT_SESSION"
      : > "$SIZE_FILE"
    else
      echo "$(( $(count_fail) + 1 ))" > "$REVIVE_FAIL_FILE"
      boot_alert ALERT "$BOOT_SESSION 续接失败（第 $(count_fail)/$REVIVE_MAX 次），tmux 返回非 0"
    fi
    return 0
  fi

  # ---- 2. 活着：记录输出增长 / 停滞 ----
  rm -f "$BOOT_STATE_DIR/dead-capped.$BOOT_SESSION"
  size=0
  [ -f "$BOOT_LOG_DIR/$BOOT_SESSION.log" ] && size="$(stat -c %s "$BOOT_LOG_DIR/$BOOT_SESSION.log" 2>/dev/null || echo 0)"
  entry="$(cat "$SIZE_FILE" 2>/dev/null || true)"
  prev_size="${entry%% *}"; prev_ts="$(printf '%s' "$entry" | awk '{print $2}')"
  if [ "${prev_size:-}" != "$size" ] || [ -z "${prev_ts:-}" ]; then
    printf '%s %s' "$size" "$now" > "$SIZE_FILE"
    rm -f "$STALE_FILE"
  fi
  prev_ts="$(awk '{print $2}' "$SIZE_FILE" 2>/dev/null)"
  stale_min=$(( (now - ${prev_ts:-$now}) / 60 ))
  if [ "$stale_min" -ge "$STALE_ALERT_MIN" ] && [ ! -f "$STALE_FILE" ]; then
    date +%s > "$STALE_FILE"
    boot_alert ALERT "$BOOT_SESSION 输出已 ${stale_min} 分钟没有增长（大小 $size B），可能卡住"
  fi

  # ---- 3. 消息推送：默认只在「停滞」时兜底一次（定时自检已由 grow_loop 取代）----
  local last_nudge msg=""
  last_nudge="$(cat "$NUDGE_FILE" 2>/dev/null || echo 0)"

  if [ "${NUDGE_EVERY_MIN:-0}" -gt 0 ] && [ $(( now - last_nudge )) -ge $(( NUDGE_EVERY_MIN * 60 )) ]; then
    # 应急开关：旧行为，定期自检
    if [ "$stale_min" -ge "$STALE_ALERT_MIN" ]; then
      msg="【看门狗 · 自检】你这个会话已 ${stale_min} 分钟没有输出。先看子代理状态（agents.list({scope:\"lineage\"}) 加各自日志）：谁在跑、谁卡住、谁已完成。卡住/已死的重新派或自己接手；全部完成就收尾汇报后停下。"
    else
      msg="【看门狗 · 定时自检】每 ${NUDGE_EVERY_MIN} 分钟一次：用 agents.list({scope:\"lineage\"}) 加日志核对子代理进度，处理卡住/失败的重派或接手；没有子代理在跑且任务已完成，就用一两句汇报后停下等人。"
    fi
  elif [ "$stale_min" -ge "$STALE_ALERT_MIN" ] \
       && [ $(( now - last_nudge )) -ge $(( NUDGE_FALLBACK_MIN * 60 )) ]; then
    # 正常路径：只有长时间无输出才推（说明它既没干活、也没排 grow_loop）
    msg="【看门狗 · 停滞兜底】已 ${stale_min} 分钟没有输出。核对子代理状态（agents.list({scope:\"lineage\"}) + 日志）后二选一：\n① 还有能做的活 → 本轮收尾时调 grow_loop({after_seconds}) 排下一轮（口径见技能 pi-autonomous-loop）；\n② 只剩人工/审批/环境门 → 写 stop proof 后停下等人。别空转。"
  else
    return 0
  fi

  if "$HERE/nudge.sh" "$msg" >/dev/null 2>&1; then
    date +%s > "$NUDGE_FILE"
    boot_log "已给 $BOOT_SESSION 发提示消息（stale=${stale_min}min, periodic=${NUDGE_EVERY_MIN}min）"
  else
    boot_log "提示消息发送失败（pane 状态异常，下轮会走续接分支）"
  fi
  return 0
}

main "$@"
