#!/usr/bin/env bash
# wrapup.sh —— 夜间收尾：**落盘** + **通知各项目开始收尾**（systemd timer `pi-nightly-wrapup.timer`）。
#
# 为什么只能经 boot-home 通知项目：项目不是独立 tmux 会话，而是 boot-home 里的 fabric 子代理，
# 只有 boot-home 能 agents.steer / agents.resume 它们。本脚本负责「落盘机器态 → 叫醒总管 →
# 复核 → 截断」，不判断项目细节（那是 prompt.md §四 的活）。
#
# 三个阶段（同一个 timer 用三个 OnCalendar 拉起，脚本按当前 HH:MM 自己判断；也可显式指定）：
#   23:00  notify     ① 机器态落盘 logs/nightly-<日期>.md（uptime/磁盘/活动 pi/未收尾会话/各仓 HEAD）
#                     ② 通知 boot-home：给每个在跑的项目代理发收尾指令、提交+推送、写 summary、不排 grow_loop
#                     ③ 桌面通知 + alerts.log；没有总管会话时只提示「你自己手开的 pi 会话要落盘」
#   23:40  finalize   复核：还活着就再喊一次「最后一轮，写完 summary 就停」；已停就记一笔
#   23:59  hard-stop  仍未停 → `nudge.sh --done`（kill 会话 + 标记今天收工），并把 boot-home.log 尾部落盘
#
# 用法：
#   wrapup.sh                  # = --auto（按当前时间选阶段；手动跑一般就是 notify）
#   wrapup.sh --notify|--finalize|--hard-stop
#   wrapup.sh --inventory      # 只落盘机器态，不碰任何会话
#   wrapup.sh -n|--dry-run     # 只打印会做什么
#
# 关机时刻表改动：改本文件顶部三个阶段常量 + 同步 systemd timer 的 OnCalendar。
# 彻底停用：systemctl --user disable --now pi-nightly-wrapup.timer
set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "$HERE/lib.sh"

NOTIFY_AT="23:00"
FINALIZE_AT="23:40"
HARD_STOP_AT="23:59"
IDLE_STOP_MIN=10          # hard-stop 时「日志 10 分钟没增长」才视为可安全 kill（仍 kill 会记 ALERT）
REPO_SCAN_MAX=12          # 落盘时最多扫多少个仓库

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
NIGHTLY="$BOOT_LOG_DIR/nightly-$today.md"
STATE_NOTIFY="$BOOT_STATE_DIR/nightly.$today.notify"     # notify 时刻（epoch）
STATE_FINALIZE="$BOOT_STATE_DIR/nightly.$today.finalize"
STATE_STOP="$BOOT_STATE_DIR/nightly.$today.hardstop"

pane_state() {
  tmux has-session -t "$BOOT_SESSION" 2>/dev/null || { echo "missing"; return 0; }
  [ "$(tmux list-panes -t "$BOOT_SESSION:" -F '#{pane_dead}' 2>/dev/null | head -1)" = "1" ] \
    && echo dead || echo alive
}

# 日志最后增长时刻（活动判据）
log_idle_min() {
  local f="$BOOT_LOG_DIR/$BOOT_SESSION.log"
  [ -f "$f" ] || { echo 99999; return 0; }
  echo $(( ( $(date +%s) - $(stat -c %Y "$f" 2>/dev/null || date +%s) ) / 60 ))
}

# ---- 落盘：机器态快照（不依赖任何会话活着）----
inventory() {
  local tmp
  tmp="$(mktemp /tmp/pi-nightly.XXXXXX)"
  {
    echo
    echo "## $(date '+%F %T') 机器态快照（阶段：$MODE）"
    echo
    echo "- uptime: $(uptime -p 2>/dev/null || echo '?') / load: $(cut -d' ' -f1-3 /proc/loadavg)"
    echo "- 磁盘: $(df -h / | awk 'NR==2{print $3" used / "$2" ("$5" full)"}')"
    echo "- 模型网关 :4000: $(curl -s --noproxy '*' -m 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:4000/health/liveliness 2>/dev/null || echo 无响应)"
    echo "- tmux 会话: $(tmux ls 2>/dev/null | tr '\n' ';' || echo 无（tmux server 未运行）)"
    echo "- $BOOT_SESSION: $(pane_state)（日志 $(log_idle_min) 分钟前有增长）"
    echo
    echo "### 活动 pi 进程"
    local pid cwd n=0
    while read -r pid; do
      [ -n "${pid:-}" ] || continue
      cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || echo '?')"
      # 过滤掉本脚本/子 shell 这类非交互进程：只留真正的 pi 进程（comm=pi）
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
    echo "### 今日必做（must-do/$today.md）"
    if [ -s "$HERE/must-do/$today.md" ]; then
      sed 's/^/  /' "$HERE/must-do/$today.md" | awk 'NR<=20'
    else
      echo "  （无）"
    fi
  } >"$tmp" 2>&1
  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] 会把这些写进 $NIGHTLY："; sed 's/^/    /' "$tmp"
    rm -f "$tmp"; return 0
  fi
  cat "$tmp" >>"$NIGHTLY"
  rm -f "$tmp"
  boot_log "落盘：$NIGHTLY（$(wc -l <"$NIGHTLY") 行）"
}

# ---- 通知各项目开始收尾（经 boot-home；项目是它的 fabric 子代理）----
NOTIFY_MSG="【23:00 夜间收尾（自动）】进入落盘窗口，按顺序做且不开新摊子：① 给每个还在跑的项目代理发收尾指令（agents.steer 或重派 brief）：立刻提交+推送，并把未完成项与下一条命令写进该仓 .pi/memory|plans（或项目自己的 STATUS）；② 独立复核它们的「已提交/已推送」（git rev-parse HEAD 对 git ls-remote，硬规则 7），别听自报；③ 把本轮汇总（做了什么/卡在哪/下一步要人做什么）追加到 ~/.pi/boot-agents/logs/home-summary-$today.md，写 stop proof；④ 不排 grow_loop，做完回一句「夜间收尾完成」后停（23:59 会强制截断）。"
FINALIZE_MSG="【23:40 夜间收尾复核】还在跑：进入最后一轮——不再派新活、不再排 grow_loop；把手上这片的提交+推送、项目 memory/plans 的未完成项、home-summary-$today.md 的汇总补完，然后停下等人。"
HARD_MSG="【23:59 硬截断】夜间窗口结束：立刻把当前状态落到 summary/memory 后停。"

notify_projects() {
  local st; st="$(pane_state)"
  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] 桌面通知 + nudge.sh <23:00 收尾指令>（$BOOT_SESSION 状态=$st）"; return 0
  fi
  boot_notify normal "夜间收尾 23:00：$BOOT_SESSION 状态=$st；机器态已落盘 logs/nightly-$today.md"
  if [ "$st" = "alive" ]; then
    if "$HERE/nudge.sh" "$NOTIFY_MSG" >/dev/null 2>&1; then
      date +%s >"$STATE_NOTIFY"
      boot_log "已通知 $BOOT_SESSION：给各项目代理收尾（23:00）"
    else
      boot_alert ALERT "夜间收尾：给 $BOOT_SESSION 发收尾指令失败（pane 状态异常）"
    fi
    return 0
  fi
  # 没有总管会话：不动用户自己的交互会话，只提醒（可能正有人在用）
  boot_log "夜间收尾：$BOOT_SESSION 未运行（$st），只落盘+桌面通知"
  boot_alert NOTE "夜间收尾：无总管会话；如果你手开的 pi 会话还有未提交的活，记得自己落盘"
}

finalize() {
  local st idle; st="$(pane_state)"; idle="$(log_idle_min)"
  if [ "$st" != "alive" ]; then
    boot_log "夜间收尾复核：$BOOT_SESSION 已停（$st），不需要催"
    boot_alert NOTE "夜间收尾：总管会话已停（$st）"
    return 0
  fi
  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] 会话活着（日志 $idle 分钟前增长）→ 发复核催办"; return 0
  fi
  if "$HERE/nudge.sh" "$FINALIZE_MSG" >/dev/null 2>&1; then
    date +%s >"$STATE_FINALIZE"
    boot_log "夜间收尾复核：已催 $BOOT_SESSION 收口（日志空闲 ${idle}min）"
    boot_alert NOTE "夜间收尾 23:40：总管仍在跑（日志空闲 ${idle}min），已催最后一轮"
  else
    boot_alert ALERT "夜间收尾复核：给 $BOOT_SESSION 发催办失败"
  fi
}

hard_stop() {
  local st idle; st="$(pane_state)"; idle="$(log_idle_min)"
  if [ "$st" != "alive" ]; then
    boot_log "夜间截断：$BOOT_SESSION 已停（$st），无需处理"
    return 0
  fi
  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] 会话仍活着（日志空闲 ${idle}min）→ nudge --done（kill + 标记收工）"; return 0
  fi
  # 先把日志尾部落盘，kill 之后还能复盘
  {
    echo
    echo "## $(date '+%F %T') 23:59 硬截断前的 $BOOT_SESSION.log 尾部（各 60 行）"
    echo '```'
    tail -60 "$BOOT_LOG_DIR/$BOOT_SESSION.log" 2>/dev/null | sed 's/\x1b\[[0-9;]*[A-Za-z]//g'
    echo '```'
  } >>"$NIGHTLY"
  "$HERE/nudge.sh" "$HARD_MSG" >/dev/null 2>&1 || true
  # 给 60s 把最后一片提交/写进 summary，再真正 kill（改 HARD_STOP_GRACE_SEC 可调）
  sleep "${HARD_STOP_GRACE_SEC:-60}"
  if [ "$idle" -lt "$IDLE_STOP_MIN" ]; then
    boot_alert ALERT "夜间截断：$BOOT_SESSION 日志 ${idle} 分钟前还在增长（仍在干活）就被强制收工；明天先看 nightly-$today.md 尾部"
  fi
  "$HERE/nudge.sh" --done >/dev/null 2>&1 || true
  date +%s >"$STATE_STOP"
  boot_log "夜间截断：已 kill $BOOT_SESSION 并标记 done.$today"
  boot_notify normal "夜间收尾 23:59：总管会话已收工（日志空闲 ${idle}min）"
}

# ---- 阶段判定 ----
if [ "$MODE" = "auto" ]; then
  hm() { printf '%s' "$(( 10#${1%%:*} * 60 + 10#${1##*:} ))"; }
  n="$(hm "$now_hm")"
  if [ "$n" -ge "$(hm "$HARD_STOP_AT")" ]; then MODE=hard-stop
  elif [ "$n" -ge "$(hm "$FINALIZE_AT")" ]; then MODE=finalize
  elif [ "$n" -ge "$(hm "$NOTIFY_AT")" ]; then MODE=notify
  else MODE=preview   # 白天手动跑：只落盘，不催会话
  fi
fi

boot_log "=== 夜间收尾开始（$now_hm，mode=$MODE，dry_run=$DRY_RUN） ==="
case "$MODE" in
  inventory|preview) inventory ;;
  notify) inventory; notify_projects ;;
  finalize) inventory; finalize ;;
  hard-stop) inventory; hard_stop ;;
esac
boot_log "=== 夜间收尾结束（mode=$MODE） ==="
exit 0
