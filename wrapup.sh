#!/usr/bin/env bash
# wrapup.sh —— 夜间收尾：**落盘机器态** + **通知所有在跑的 pi agent 开始收尾**（timer 驱动）。
#
# 时刻表由 lib.sh「自动化条件」段派生（2026-11-21 统一，别在本文件写死时刻）：
#   断电时刻 BOOT_BREAK_WEEKDAY(23:30)/BOOT_BREAK_WEEKEND(24:00)
#   时刻表与文案 = nightly.json（bash 与 pi-nightly 扩展共读），默认通知 23:00 / 催办 23:10 / 硬截断 23:20
#   （周末：催办 23:45 / 硬截断 23:55；断电由外部电源+BIOS 硬切，本地只管在此之前收手）
# timer 每 5 分钟触发一次（23:00–23:55），脚本按星期 + 当前时刻选阶段，并且**每阶段每天只做一次**
# （state/nightly.<日期>.<阶段> 去重），所以重复触发、手动重跑都安全。
#
# 谁被通知：今天被拉起过的所有 tmux 会话（projects.conf 拉起的项目专项 boot-<slug>，
# 以及手动 pi-ctl 起的 boot-home）→ nudge.sh 打 tmux；
# 加 2026-11-25：**用户自己手开的交互 pi 会话也直接投一条**（插件信箱
# ~/.pi/agent/extensions/pi-mailbox + bin/mailbox-send），不再只弹桌面通知让人自己落盘。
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

# ---- 时刻表：唯一来源是 nightly.json（lib.sh 的 boot_notify_clock/boot_finalize_clock/boot_hard_stop_clock）----
# 通知/催办/硬截断 = boot_notify_clock / boot_finalize_clock / boot_hard_stop_clock（读 nightly.json）。
REPO_SCAN_MAX=12

MODE="auto"
AUTO_MODE=0
DRY_RUN=0
for a in "$@"; do
  case "$a" in
    --notify) MODE="notify" ;;
    --finalize) MODE="finalize" ;;
    --hard-stop) MODE="hard-stop" ;;
    --inventory) MODE="inventory" ;;
    --auto) MODE="auto"; AUTO_MODE=1 ;;
    -n|--dry-run) DRY_RUN=1 ;;
    -h|--help) sed -n '2,/^set -/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$a（--notify/--finalize/--hard-stop/--inventory/--auto/--dry-run）" >&2; exit 2 ;;
  esac
done

boot_apply_runtime || true

today="$(date +%F)"
now_hm="$(date +%H:%M)"
dow="$(date +%u)"                       # 1=周一 … 7=周日
FINALIZE_AT="$(boot_finalize_clock)"
HARD_STOP_AT="$(boot_hard_stop_clock)"
BREAK_AT="$(boot_break_clock)"
NIGHTLY="$BOOT_LOG_DIR/nightly-$today.md"

# ---- 落盘：机器态快照（不依赖任何会话活着）----
inventory() {
  local tmp
  # 扩展接手后 timer 仍每 5 分钟触发；同一晚只落一份机器态快照（preview 不占名额）
  if [ "$MODE" != "preview" ] && boot_nightly_done inventory; then
    boot_log "夜间落盘：今日快照已写过（$NIGHTLY），跳过"
    return 0
  fi
  local tmp
  tmp="$(mktemp /tmp/pi-nightly.XXXXXX)"
  {
    echo
    echo "## $(date '+%F %T') 机器态快照（阶段：$MODE，本周断电 $BREAK_AT）"
    echo
    echo "- uptime: $(uptime -p 2>/dev/null || echo '?') / load: $(cut -d' ' -f1-3 /proc/loadavg)"
    echo "- 磁盘: $(df -h / | awk 'NR==2{print $3" used / "$2" ("$5" full)"}')"
    echo "- 全局负载: $(timeout -k 3 20 "$HERE/load.sh" --brief 2>/dev/null | head -1)"
    echo "- 模型网关 :4000: $(curl -s --noproxy '*' -m 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:4000/health/liveliness 2>/dev/null || echo 无响应)"
    echo "- tmux 会话: $(tmux ls 2>/dev/null | tr '\n' ';' || echo 无（tmux server 未运行）)"
    local s
    for s in $(boot_sessions_today); do
      echo "- $s: $(boot_pane_state "$s")（日志 $(boot_log_idle_min "$s") 分钟前有增长，cwd=$(boot_session_dir_of "$s" || echo '?')）"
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
  [ "$MODE" = "preview" ] || boot_nightly_mark inventory
  boot_log "落盘：$NIGHTLY（$(wc -l <"$NIGHTLY") 行）"
}

# ---- 阶段一：通知所有在跑的 agent 收尾 ----
NOTIFY_MSG="$(boot_night_msg notify)"
FINALIZE_MSG="$(boot_night_msg finalize)"
HARD_MSG="$(boot_night_msg hardstop)"

# ---- 交互会话投递（插件信箱）----
# tmux 托管会话走 nudge.sh 的 send-keys；用户手开的交互 pi 没有 pane，只能靠
# ~/.pi/agent/extensions/pi-mailbox（会话侧）+ 本函数调 bin/mailbox-send（投递侧）。
# 失败一律当「没人可发」处理，绝不让夜间任务因此报错退出。
mailbox_send() { # mailbox_send <消息>：逐个 pid 投递，跳过已由 pi-nightly 覆盖的会话
  local bin="$HOME/.pi/agent/bin/mailbox-send" msg="${1:-}" pid
  [ -x "$bin" ] && [ -n "$msg" ] || return 0
  while IFS= read -r pid; do
    [ -n "$pid" ] || continue
    nightly_covers_pid "$pid" && continue
    MAILBOX_FROM="nightly-wrapup" timeout -k 5 10 "$bin" --pid "$pid" "$msg" 2>/dev/null || true
  done < <("$bin" --list --json 2>/dev/null | jq -r '.[] | select(.boot == false) | .pid')
}

# pi-nightly 扩展**逐会话**覆盖判据：该 pid / 该 cwd 有 <120s 的心跳 ⇒ 这个会话的收尾由扩展
# 在场内投递，脚本不要再发给它（避免同一句话投两遍）。逐会话而不是全局，是为了兼容
# 「同一晚既有装了扩展的新会话、也有没装的旧会话」的过渡期。
# 心跳目录可用 PI_NIGHTLY_STATE_DIR 覆盖（与扩展同一变量）。
nightly_hb_dir() { printf '%s' "${PI_NIGHTLY_STATE_DIR:-$HOME/.pi/agent/state/nightly}/heartbeat"; }
nightly_fresh() { [ -f "$1" ] && [ -n "$(find "$1" -mmin -2 -print -quit 2>/dev/null)" ]; }
nightly_covers_pid() { nightly_fresh "$(nightly_hb_dir)/$1.json"; }
nightly_covers_cwd() {
  local cwd="$1" f
  [ -n "$cwd" ] || return 1
  for f in "$(nightly_hb_dir)"/*.json; do
    [ -e "$f" ] || continue
    nightly_fresh "$f" || continue
    [ "$(jq -r '.cwd // empty' "$f" 2>/dev/null)" = "$cwd" ] && return 0
  done
  return 1
}
nightly_covered_count() {
  local f n=0
  for f in "$(nightly_hb_dir)"/*.json; do
    [ -e "$f" ] || continue
    nightly_fresh "$f" && n=$((n + 1))
  done
  printf '%s' "$n"
}
# 只留「扩展没覆盖」的托管会话（扩展覆盖的已由它在会话内投递）
night_targets_unextended() {
  local s d
  for s in $(boot_night_targets); do
    d="$(boot_session_dir_of "$s" || echo "$HOME")"
    if nightly_covers_cwd "$d"; then
      boot_log "夜间收尾：$s 由 pi-nightly 在场内投递，脚本跳过"
      continue
    fi
    printf '%s\n' "$s"
  done
}

notify_projects() {
  local s t dirs=() n=0 p cwds=""
  boot_nightly_done notify && { boot_log "夜间收尾：今日 notify 已做过，跳过"; return 0; }
  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] 桌面通知 + 只给正在工作的会话发一句收尾指令：$(boot_night_targets | tr '\n' ' ')"; return 0
  fi
  # 先关掉各会话的 /loop 开关（写状态文件，比 tmux 打键稳）：收了就不该再排续轮
  for s in $(boot_sessions_today); do
    boot_loop_set "$(boot_session_dir_of "$s" || echo "$HOME")" false "nightly-wrapup" "$today 23:00 收尾：不排 grow_loop"
  done
  # 用户手开的交互 pi 会话（终端里那个）不归 tmux 管道管，走插件信箱直接注入一条收尾消息
  # （2026-11-25 起；之前只 ps 计数 + 桌面通知，人在别的窗口时等于没提醒）
  local mb_out
  mb_out="$(mailbox_send "$NOTIFY_MSG")"
  n="$(printf '%s\n' "$mb_out" | grep -c '^\[mailbox\] →' || true)"
  cwds="$(printf '%s\n' "$mb_out" | sed -n 's/^\[mailbox\] → pid [0-9]*  \(.*\)  [0-9]* 字符$/\1/p' | tr '\n' ' ')"
  # 只通知「真的在工作」的会话：活着 + 日志 BOOT_NIGHT_ACTIVE_MIN 内有增长（lib.boot_night_targets）
  mapfile -t dirs < <(night_targets_unextended)
  for s in "${dirs[@]}"; do
    [ -n "$s" ] || continue
    "$HERE/nudge.sh" -C "$(boot_session_dir_of "$s" || echo "$HOME")" "$NOTIFY_MSG" >/dev/null 2>&1 \
      || boot_log "夜间收尾：给 $s 发消息失败（跳过）"
  done
  local msg
  msg="夜间收尾 23:00：已落盘 logs/nightly-$today.md；通知了 ${#dirs[@]} 个在工作中的会话；断电 $BREAK_AT"
  if [ "$n" -gt 0 ]; then
    msg="$msg；另外直接给 $n 个手开的交互 pi 会话注入了收尾指令（$cwds）"
  else
    msg="$msg；没有在线的手开交互 pi 会话"
  fi
  boot_notify normal "$msg"
  if [ "${#dirs[@]}" -eq 0 ]; then
    boot_log "夜间收尾：没有在工作中的托管会话，只落盘+桌面通知（不新起会话）"
  else
    boot_log "夜间收尾：已通知 ${#dirs[@]} 个在工作中的会话落盘"
  fi
  boot_nightly_mark notify
}

finalize() {
  local s dirs=() mb_out n=0
  boot_nightly_done finalize && { boot_log "夜间收尾：今日 finalize 已做过，跳过"; return 0; }
  if [ "$DRY_RUN" = "1" ]; then echo "[dry-run] 给仍在工作中的会话发复核催办：$(boot_night_targets | tr '\n' ' ')"; return 0; fi
  mapfile -t dirs < <(night_targets_unextended)
  for s in $(boot_sessions_today); do
    boot_loop_set "$(boot_session_dir_of "$s" || echo "$HOME")" false "nightly-wrapup" "$today 收尾复核：不排 grow_loop"
  done
  for s in "${dirs[@]}"; do
    [ -n "$s" ] || continue
    "$HERE/nudge.sh" -C "$(boot_session_dir_of "$s" || echo "$HOME")" "$FINALIZE_MSG" >/dev/null 2>&1 \
      || boot_log "夜间收尾复核：给 $s 发消息失败（跳过）"
  done
  # 手开的交互 pi 会话也要催（信箱直投，不再只靠桌面通知）
  mb_out="$(mailbox_send "$FINALIZE_MSG")"
  n="$(printf '%s\n' "$mb_out" | grep -c '^\[mailbox\] →' || true)"
  boot_nightly_mark finalize
  boot_log "夜间收尾复核：已催最后一轮（$FINALIZE_AT，${#dirs[@]} 个托管会话 + $n 个手开交互会话）"
  boot_alert NOTE "夜间收尾 $FINALIZE_AT：仍有 ${#dirs[@]} 个托管会话 + $n 个手开交互会话在工作，已催最后一轮（硬截断 $HARD_STOP_AT）"
}

hard_stop() {
  local s st idle any=0
  local -a rest=()
  boot_nightly_done hardstop && { boot_log "夜间截断：今日已做过，跳过"; return 0; }
  for s in $(boot_sessions_today); do
    [ "$(boot_pane_state "$s")" = alive ] && any=1
  done
  if [ "$any" = "0" ]; then boot_log "夜间截断：托管会话都已停，无需处理"; [ "$DRY_RUN" = "1" ] || boot_nightly_mark hardstop; return 0; fi
  mapfile -t rest < <(night_targets_unextended)
  if [ "$DRY_RUN" = "1" ]; then echo "[dry-run] 未被扩展覆盖的会话 $(printf '%s ' "${rest[@]}")→ 先发 HARD_MSG，${BOOT_HARD_STOP_GRACE}s 后 --done"; return 0; fi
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
  for s in "${rest[@]}"; do
    [ -n "$s" ] || continue
    "$HERE/nudge.sh" -C "$(boot_session_dir_of "$s" || echo "$HOME")" "$HARD_MSG" >/dev/null 2>&1 || true
  done
  mailbox_send "$HARD_MSG" >/dev/null 2>&1 || true   # 手开交互会话也告知要断电了（已跳过扩展覆盖的）
  sleep "$BOOT_HARD_STOP_GRACE"
  for s in $(boot_sessions_today); do
    [ "$(boot_pane_state "$s")" = alive ] || continue
    idle="$(boot_log_idle_min "$s")"
    [ "$idle" -lt "$BOOT_IDLE_STOP_MIN" ] && boot_alert ALERT "夜间截断：$s 日志 ${idle} 分钟前还在增长（仍在干活）就被强制收工；明天先看 nightly-$today.md 尾部"
  done
  for s in "${rest[@]}"; do
    [ -n "$s" ] || continue
    "$HERE/nudge.sh" -C "$(boot_session_dir_of "$s" || echo "$HOME")" --done >/dev/null 2>&1 || true
  done
  boot_nightly_mark hardstop
  boot_log "夜间截断：已 stop ${#rest[@]} 个未被扩展覆盖的托管会话（扩展覆盖的由会话自己停）"
  boot_notify normal "夜间收尾 $HARD_STOP_AT：未被扩展覆盖的托管会话已收工"
}

# ---- 阶段判定（--auto）：按星期 + 当前时刻；每阶段每天只执行一次 ----
if [ "$MODE" = "auto" ]; then
  AUTO_MODE=1
  MODE="$(boot_night_phase)"
  [ "$MODE" = "hardstop" ] && MODE="hard-stop"   # 兼容下面 case 的分支名
fi

boot_log "=== 夜间收尾（$now_hm，dow=$dow，mode=$MODE，通知 $(boot_notify_clock)/催 $(boot_finalize_clock)/停 $(boot_hard_stop_clock)，扩展覆盖 $(nightly_covered_count) 个会话） ==="
case "$MODE" in
  inventory|preview) inventory ;;
  notify) inventory; notify_projects ;;
  finalize) finalize ;;
  hard-stop) hard_stop ;;
esac
boot_log "=== 夜间收尾结束（mode=$MODE） ==="
exit 0
