#!/usr/bin/env bash
# wrapup.sh —— 夜间收尾：**落盘机器态** + **通知所有在跑的 pi agent 开始收尾**（timer 驱动）。
#
# 时刻表随断电时间走（用户 2026-11-19 确认）：
#   周日至周四 23:30 断电 → 23:00 通知 / 23:15 催办 / 23:25 硬截断
#   周五周六   24:00 断电 → 23:00 通知 / 23:40 催办 / 23:55 硬截断
# timer 每 5 分钟触发一次（23:00–23:55），脚本按星期 + 当前时刻选阶段，并且**每阶段每天只做一次**
# （state/nightly.<日期>.<阶段> 去重），所以重复触发、手动重跑都安全。
#
# 谁被通知：今天被拉起过的所有 tmux 会话（projects.conf 拉起的项目专项 boot-<slug>，
# 以及手动 pi-ctl 起的 boot-home）。
#   **不动**你自己手开的交互 pi 会话（终端里那个）——只发桌面通知提醒你落盘。
#
# 用法：
#   wrapup.sh                  # = --auto
#   wrapup.sh --notify|--finalize|--hard-stop|--inventory
#   wrapup.sh -n|--dry-run
# 停用：systemctl --user disable --now pi-nightly-wrapup.timer
set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "$HERE/lib.sh"

# ---- 时刻表（改时间只改这里；timer 的 OnCalendar 覆盖 23:00–23:55 每 5 分钟）----
NOTIFY_AT="23:00"
FINALIZE_AT_WEEKDAY="23:15"   # 周日–周四（23:30 断电）
HARD_STOP_AT_WEEKDAY="23:25"
FINALIZE_AT_WEEKEND="23:40"   # 周五–周六（24:00 断电）
HARD_STOP_AT_WEEKEND="23:55"
HARD_STOP_GRACE_SEC=${HARD_STOP_GRACE_SEC:-90}   # 硬截断前给多久把最后一片提交/写 summary
IDLE_STOP_MIN=10              # 截断时日志 10 分钟没增长视为可安全 kill（仍在增长会记 ALERT）
REPO_SCAN_MAX=12

MODE=auto
DRY_RUN=0
for a in "$@"; do
  case "$a" in
    --notify) MODE=notify ;;
    --finalize) MODE=finalize ;;
    --hard-stop) MODE=hard-stop ;;
    --inventory) MODE=inventory ;;
    --auto) MODE=auto ;;
    -n|--dry-run) DRY_RUN=1 ;;
    -h|--help) sed -n '2,/^set -/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$a（--notify/--finalize/--hard-stop/--inventory/--auto/--dry-run）" >&2; exit 2 ;;
  esac
done

boot_apply_runtime || true

today="$(date +%F)"
now_hm="$(date +%H:%M)"
dow="$(date +%u)"                       # 1=周一 … 7=周日
case "$dow" in
  5|6) FINALIZE_AT="$FINALIZE_AT_WEEKEND"; HARD_STOP_AT="$HARD_STOP_AT_WEEKEND" ;;  # 周五、周六
  *)   FINALIZE_AT="$FINALIZE_AT_WEEKDAY"; HARD_STOP_AT="$HARD_STOP_AT_WEEKDAY" ;;  # 周日–周四
esac
NIGHTLY="$BOOT_LOG_DIR/nightly-$today.md"

pane_state() { local s="$1"; tmux has-session -t "$s" 2>/dev/null || { echo missing; return 0; }
  [ "$(tmux list-panes -t "$s:" -F '#{pane_dead}' 2>/dev/null | head -1)" = "1" ] && echo dead || echo alive; }
log_idle_min() { local f="$BOOT_LOG_DIR/$1.log"
  [ -f "$f" ] || { echo 99999; return 0; }
  echo $(( ( $(date +%s) - $(stat -c %Y "$f" 2>/dev/null || date +%s) ) / 60 )); }

# ---- 落盘：机器态快照（不依赖任何会话活着）----
inventory() {
  local tmp
  tmp="$(mktemp /tmp/pi-nightly.XXXXXX)"
  {
    echo
    echo "## $(date '+%F %T') 机器态快照（阶段：$MODE，本周断电 $( [ "$dow" -ge 5 ] && echo '24:00' || echo '23:30')）"
    echo
    echo "- uptime: $(uptime -p 2>/dev/null || echo '?') / load: $(cut -d' ' -f1-3 /proc/loadavg)"
    echo "- 磁盘: $(df -h / | awk 'NR==2{print $3" used / "$2" ("$5" full)"}')"
    echo "- 全局负载: $(timeout -k 3 20 "$HERE/load.sh" --brief 2>/dev/null | head -1)"
    echo "- 模型网关 :4000: $(curl -s --noproxy '*' -m 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:4000/health/liveliness 2>/dev/null || echo 无响应)"
    echo "- tmux 会话: $(tmux ls 2>/dev/null | tr '\n' ';' || echo 无（tmux server 未运行）)"
    local s
    for s in $(boot_sessions_today); do
      echo "- $s: $(pane_state "$s")（日志 $(log_idle_min "$s") 分钟前有增长，cwd=$(boot_session_dir_of "$s" || echo '?')）"
    done
    echo
    echo "### 活动 pi 进程"
    local pid cwd n=0
    while read -r pid; do
      [ -n "${pid:-}" ] || continue
      cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || echo '?')"
      [ "$(cat "/proc/$pid/comm" 2>/dev/null)" = "pi" ] || continue
      n=$((n + 1))
      echo "- pid $pid  cwd=$cwd  $(ps -o etime= -p "$pid" 2>/dev/null | tr -d ' ')"
    done < <(pgrep -x pi 2>/dev/null)
    [ "$n" -eq 0 ] && echo "- （无）"
    echo
    echo "### 各仓状态（最近活跃的 $REPO_SCAN_MAX 个）"
    local d repo head dirty branch up ab
    for d in "$HOME"/*/.pi "$HOME"/*/*/.pi; do
      [ -d "$d" ] || continue
      repo="$(dirname "$d")"
      git -C "$repo" rev-parse --is-inside-work-tree >/dev/null 2>&1 || continue
      head="$(git -C "$repo" rev-parse --short HEAD 2>/dev/null)"
      branch="$(git -C "$repo" rev-parse --abbrev-ref HEAD 2>/dev/null)"
      dirty="$(git -C "$repo" status --porcelain 2>/dev/null | wc -l)"
      up="$(git -C "$repo" rev-parse --abbrev-ref '@{u}' 2>/dev/null)"
      if [ -n "$up" ]; then
        ab="$(git -C "$repo" rev-list --left-right --count "$up...HEAD" 2>/dev/null | awk '{printf "落后%s/领先%s", $1, $2}')"
      else
        ab="无上游"
      fi
      printf -- '- `%s` %s @%s dirty=%s %s last=%s\n' \
        "${repo#$HOME/}" "$branch" "$head" "$dirty" "$ab" \
        "$(git -C "$repo" log -1 --format=%cd --date=format:'%m-%d %H:%M' 2>/dev/null)"
    done | awk -v max="$REPO_SCAN_MAX" 'NR<=max'
    echo
    echo "### 未收尾会话（residual.sh --brief，最多 15 行）"
    if [ -x "$HERE/residual.sh" ]; then
      timeout -k 2 45 "$HERE/residual.sh" --brief 2>/dev/null | awk 'NR<=15{print "- "$0} END{if(NR==0) print "- （无）"}'
    else
      echo "- （residual.sh 缺失）"
    fi
    echo
    echo "### 自动拉起清单（projects.conf 里 enabled=true）"
    if boot_projects_enabled | grep -q .; then
      boot_projects_enabled | awk -F'\t' '{printf "  - %s%s\n", $2, ($3==""?"":"  【需求】"$3)}'
    else
      echo "  （无 enabled 项目；boot-home 只手动 pi-ctl）"
    fi
  } >"$tmp" 2>&1
  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] 会把这些写进 $NIGHTLY："; sed 's/^/    /' "$tmp"; rm -f "$tmp"; return 0
  fi
  cat "$tmp" >>"$NIGHTLY"; rm -f "$tmp"
  boot_log "落盘：$NIGHTLY（$(wc -l <"$NIGHTLY") 行）"
}

# ---- 阶段一：通知所有在跑的 agent 收尾 ----
NOTIFY_MSG="【23:00 夜间收尾（自动）】进入落盘窗口（本周断电 $( [ "$dow" -ge 5 ] && echo '24:00' || echo '23:30')，硬截断 $HARD_STOP_AT）。按顺序做且不开新摊子：① 手上这片的活立刻提交+推送；若派了子代理，先 agents.steer 让它们同样提交+推送；② 独立复核「已提交/已推送」（git rev-parse HEAD 对 git ls-remote，硬规则 7），别听自报；③ 把本轮汇总（做了什么/卡在哪/下一步要人做什么）追加一节到 ~/.pi/boot-agents/logs/summary-$today.md，未完成项写进本仓 .pi/memory|plans，写 stop proof；④ 不排 grow_loop，做完回一句「夜间收尾完成」后停。"
FINALIZE_MSG="【$FINALIZE_AT 夜间收尾复核】还在跑：进入最后一轮——不再派新活、不再排 grow_loop；把手上这片的提交+推送、项目 memory/plans 的未完成项、summary 补完，然后停下（$HARD_STOP_AT 会强制收工）。"
HARD_MSG="【$HARD_STOP_AT 硬截断】夜间窗口结束，$( [ "$dow" -ge 5 ] && echo '24:00' || echo '23:30') 断电：立刻把当前状态落到 summary/memory 后停。"

marker() { printf '%s\n' "$BOOT_STATE_DIR/nightly.$today.$1"; }

notify_projects() {
  local s st any=0
  [ -f "$(marker notify)" ] && { boot_log "夜间收尾：今日 notify 已做过，跳过"; return 0; }
  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] 桌面通知 + nudge.sh --all <23:00 收尾指令>"; return 0
  fi
  for s in $(boot_sessions_today); do
    st="$(pane_state "$s")"
    [ "$st" = alive ] || { boot_log "夜间收尾：$s 未运行（$st），跳过通知"; continue; }
    any=1
  done
  # 你手开的交互 pi 不归脚本管，但至少要提醒到人
  local inter n=0 p cwds=""
  for p in $(pgrep -x pi 2>/dev/null); do
    tr '\0' '\n' <"/proc/$p/environ" 2>/dev/null | grep -qE '^PI_(BOOT_SESSION_ID|GUARD_DIR)=' && continue
    n=$((n + 1)); cwds="$cwds $(readlink "/proc/$p/cwd" 2>/dev/null | sed "s|$HOME|~|")"
  done
  [ "$n" -gt 0 ] && boot_alert NOTE "夜间收尾：另有 $n 个手开的交互 pi 会话（$cwds ）不归脚本管，记得自己提交/落盘"
  # 先关掉各会话的 /loop 开关（写状态文件，比 tmux 打键稳）：收了就不该再排续轮
  for s in $(boot_sessions_today); do
    boot_loop_set "$(boot_session_dir_of "$s" || echo "$HOME")" false "nightly-wrapup" "$today 23:00 收尾：不排 grow_loop"
  done
  local msg="夜间收尾 23:00：已落盘 logs/nightly-$today.md；断电 $( [ "$dow" -ge 5 ] && echo '24:00' || echo '23:30')"
  [ "$n" -gt 0 ] && msg="$msg；另有 $n 个交互 pi 会话需你自己落盘"
  boot_notify normal "$msg"
  if [ "$any" = "1" ]; then
    if "$HERE/nudge.sh" --all "$NOTIFY_MSG" >/dev/null 2>&1; then
      date +%s >"$(marker notify)"
      boot_log "已通知所有在跑的会话收尾（23:00）"
    else
      boot_alert ALERT "夜间收尾：给会话发收尾指令失败"
    fi
  else
    date +%s >"$(marker notify)"
    boot_log "夜间收尾：没有在跑的托管会话，只落盘+桌面通知"
    boot_alert NOTE "夜间收尾：无托管会话；如果你手开的 pi 会话还有未提交的活，记得自己落盘"
  fi
}

finalize() {
  local s idle any=0
  [ -f "$(marker finalize)" ] && { boot_log "夜间收尾：今日 finalize 已做过，跳过"; return 0; }
  if [ "$DRY_RUN" = "1" ]; then echo "[dry-run] 给仍在跑的会话发复核催办"; return 0; fi
  for s in $(boot_sessions_today); do
    [ "$(pane_state "$s")" = alive ] && any=1
  done
  [ "$any" = "1" ] || { boot_log "夜间收尾复核：托管会话都已停"; date +%s >"$(marker finalize)"; return 0; }
  for s in $(boot_sessions_today); do
    boot_loop_set "$(boot_session_dir_of "$s" || echo "$HOME")" false "nightly-wrapup" "$today 收尾复核：不排 grow_loop"
  done
  if "$HERE/nudge.sh" --all "$FINALIZE_MSG" >/dev/null 2>&1; then
    date +%s >"$(marker finalize)"
    boot_log "夜间收尾复核：已催最后一轮（$FINALIZE_AT）"
    boot_alert NOTE "夜间收尾 $FINALIZE_AT：仍有托管会话在跑，已催最后一轮（硬截断 $HARD_STOP_AT）"
  else
    boot_alert ALERT "夜间收尾复核：催办失败"
  fi
}

hard_stop() {
  local s st idle any=0
  [ -f "$(marker hardstop)" ] && { boot_log "夜间截断：今日已做过，跳过"; return 0; }
  for s in $(boot_sessions_today); do
    [ "$(pane_state "$s")" = alive ] && any=1
  done
  if [ "$any" = "0" ]; then boot_log "夜间截断：托管会话都已停，无需处理"; [ "$DRY_RUN" = "1" ] || date +%s >"$(marker hardstop)"; return 0; fi
  if [ "$DRY_RUN" = "1" ]; then echo "[dry-run] 仍在跑 → 先发 HARD_MSG，${HARD_STOP_GRACE_SEC}s 后 nudge --all --done"; return 0; fi
  {
    echo
    echo "## $(date '+%F %T') 硬截断前的日志尾部（各 40 行）"
    for s in $(boot_sessions_today); do
      echo "### $s"; echo '```'
      tail -40 "$BOOT_LOG_DIR/$s.log" 2>/dev/null | sed 's/\x1b\[[0-9;]*[A-Za-z]//g'
      echo '```'
    done
  } >>"$NIGHTLY"
  for s in $(boot_sessions_today); do
    boot_loop_set "$(boot_session_dir_of "$s" || echo "$HOME")" false "nightly-wrapup" "$today 硬截断：不排 grow_loop"
  done
  "$HERE/nudge.sh" --all "$HARD_MSG" >/dev/null 2>&1 || true
  sleep "$HARD_STOP_GRACE_SEC"
  for s in $(boot_sessions_today); do
    [ "$(pane_state "$s")" = alive ] || continue
    idle="$(log_idle_min "$s")"
    [ "$idle" -lt "$IDLE_STOP_MIN" ] && boot_alert ALERT "夜间截断：$s 日志 ${idle} 分钟前还在增长（仍在干活）就被强制收工；明天先看 nightly-$today.md 尾部"
  done
  "$HERE/nudge.sh" --all --done >/dev/null 2>&1 || true
  date +%s >"$(marker hardstop)"
  boot_log "夜间截断：已 kill 所有托管会话并写 done 标记"
  boot_notify normal "夜间收尾 $HARD_STOP_AT：托管会话已收工"
}

# ---- 阶段判定（--auto）：按星期 + 当前时刻；每阶段每天只执行一次 ----
if [ "$MODE" = "auto" ]; then
  hm() { printf '%s' "$(( 10#${1%%:*} * 60 + 10#${1##*:} ))"; }
  n="$(hm "$now_hm")"
  if [ "$n" -ge "$(hm "$HARD_STOP_AT")" ]; then MODE=hard-stop
  elif [ "$n" -ge "$(hm "$FINALIZE_AT")" ]; then MODE=finalize
  elif [ "$n" -ge "$(hm "$NOTIFY_AT")" ]; then MODE=notify
  else MODE=preview
  fi
fi

boot_log "=== 夜间收尾（$now_hm，dow=$dow，mode=$MODE，通知 $NOTIFY_AT/催 $FINALIZE_AT/停 $HARD_STOP_AT） ==="
case "$MODE" in
  inventory|preview) inventory ;;
  notify) inventory; notify_projects ;;
  finalize) finalize ;;
  hard-stop) hard_stop ;;
esac
boot_log "=== 夜间收尾结束（mode=$MODE） ==="
exit 0
