#!/usr/bin/env bash
# lib.sh —— boot-agents 的公共小工具（被 run.sh / watchdog.sh / nudge.sh / agent-wrapper.sh source）。
#
# 设计（2026-11-11 精简重构）：
#   - 不再有 boot-agents.conf / 配置优先级 / 老 BOOT_AGENTS_* 兼容变量。
#   - 这里只放「环境事实」和「探测函数」；所有常量就近写在使用处的脚本顶部。
#   - systemd 用户单元不 source .bashrc，所以 PATH/TMPDIR/代理只能在这里自己还原。

BOOT_HOME="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
BOOT_LOG_DIR="$BOOT_HOME/logs"
BOOT_STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/pi-boot-agents"
BOOT_SESSION="boot-home"          # 默认会话名；项目专项会话由 boot_session_resolve 改写（boot-<slug>）
BOOT_TAG="home"                   # 会话的状态标记前缀（home / proj-<slug>）
BOOT_DIR="$HOME"                  # 该会话的工作目录（= 项目根）
BOOT_RUN_LOG="$BOOT_LOG_DIR/runner.log"
BOOT_ALERTS="$BOOT_LOG_DIR/alerts.log"

# 代理端口探测顺序（7890=mihomo/Bettbox；7897 是已停用的 clash-verge，保留兼容）
BOOT_PROXY_PORTS="7890 7897"
# 校园网/CERNET/本机一律绕过代理（出口由内核路由钉在 eno1）
BOOT_NO_PROXY="localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,ustc.edu.cn,edu.cn,114.214.0.0/16,202.38.64.0/18,nexavlinks.com"

mkdir -p "$BOOT_LOG_DIR" "$BOOT_STATE_DIR" 2>/dev/null

boot_log() { printf '[%s] [%s] %s\n' "$(date '+%F %T')" "${BOOT_SESSION:-boot-home}" "$*" | tee -a "$BOOT_RUN_LOG"; }
boot_alert() { printf '[%s] %s %s\n' "$(date '+%F %T')" "$1" "$2" >>"$BOOT_ALERTS"; }

# 桌面通知：借用 seat0 会话的环境变量，有图形会话才发。
# 2026-11-27：与 hw-stability 干净拆分——不再转调 hw-notify（那边权重已降，且这是唯一的
#   反向依赖）；本脚本自带 notify-send，正文末尾给出 alerts.log 路径，缺失就只写 alerts.log。
boot_notify() { # boot_notify <级别> <正文>
  printf '[%s] %s %s\n' "$(date '+%F %T')" "$1" "$2" >>"$BOOT_ALERTS"
  command -v notify-send >/dev/null 2>&1 || return 0
  local sid lead envs=()
  sid="$(loginctl list-sessions --no-legend 2>/dev/null | awk '$4=="seat0"{print $1; exit}')"
  [ -n "${sid:-}" ] || return 0
  lead="$(loginctl show-session "$sid" -p Leader --value 2>/dev/null)"
  [ -r "/proc/${lead:-0}/environ" ] || return 0
  mapfile -t envs < <(tr '\0' '\n' <"/proc/$lead/environ" \
    | grep -E '^(DBUS_SESSION_BUS_ADDRESS|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR)=' || true)
  [ "${#envs[@]}" -gt 0 ] || return 0
  setsid -f env "${envs[@]}" notify-send -u "$1" "pi-boot-agents" "$2" >/dev/null 2>&1 || true
}

# ---- 会话解析：一个工作目录 ↔ 一个 tmux 会话 ----
# 2026-11-19：不再只有 boot-home。$HOME = 总管会话（boot-home，跨项目）；
# 项目目录 = 项目专项会话（boot-<slug>，cwd=该项目根，自然读该项目的 AGENTS.md/.pi）。
# 输入：boot_session_resolve [目录]（缺省 PI_RUN_DIR 或 $HOME）；输出：BOOT_SESSION/BOOT_TAG/BOOT_DIR。
boot_session_resolve() {
  local raw real slug
  raw="${1:-${PI_RUN_DIR:-$HOME}}"
  real="$(realpath -m -- "$raw" 2>/dev/null || printf '%s' "$raw")"
  [ -d "$real" ] || real="$(realpath -m -- "$HOME")"
  if [ "$real" = "$HOME" ] || [ "$real" = "/" ]; then
    BOOT_SESSION="boot-home"; BOOT_TAG="home"; BOOT_DIR="$HOME"
    return 0
  fi
  # tmux 会话名只留 [A-Za-z0-9_-]（`.`/`:`/空格会破坏 -t 目标解析）；超长截断 + 哈希防撞名
  slug="$(printf '%s' "${real#$HOME/}" | sed 's/[^A-Za-z0-9_-]/-/g; s/--*/-/g; s/^-//; s/-$//')"
  [ "${#slug}" -le 36 ] || slug="$(printf '%s' "$slug" | cut -c1-30)-$(printf '%s' "$real" | md5sum | cut -c1-5)"
  BOOT_DIR="$real"
  # shellcheck disable=SC2034  # 供 source 本文件的脚本使用
  BOOT_TAG="proj-$slug"
  BOOT_SESSION="boot-$slug"
}

# 记住 会话↔目录（pi-ctl --attach / watchdog 续接 / nudge --all 要反查）
# 按会话名写的版本：watchdog 续接时手上只有会话名，没有 BOOT_* 全局
boot_session_record_named() { # <会话> <目录>
  local s="$1" dir="$2" tag
  if [ "$dir" = "$HOME" ]; then tag=home; else tag="proj-${s#boot-}"; fi
  boot_state_init "$s" "$dir" "$tag"
}

boot_session_record() { boot_session_record_named "$BOOT_SESSION" "$BOOT_DIR"; }

# ---- pi session id：每次"新起一份"就换一个新的 -------------------------------------
# 2026-11-20：以前 id 固定成 <会话>-<YYYYMMDD>，同一天无论重起几次都续上当天最早那份，
# 结果是上下文越滚越大、且期间用户/别处改动它不知道（旧结论过时）。现在：
#   - run.sh 真正新起一份会话 ⇒ boot_sid_new 生成 <会话>-<YYYYMMDD>-<HHMMSS>，落盘 sid.<会话>；
#   - 崩溃续接（watchdog / pi-guard）不换 id，boot_sid_current 读同一个文件续当前这份。
# tmux 会话名（boot-home / boot-<slug>）不变，状态标记/看管逻辑全部照旧。
boot_sid_path() { printf '%s/sid.%s' "$BOOT_STATE_DIR" "$1"; }

boot_sid_new() { # <会话>；输出新 id 并落盘（JSON sid/sidPrev），旧 id 记到 sidPrev
  local s="$1" prev sid
  prev="$(boot_sid_current "$s")"
  sid="${s}-$(date +%Y%m%d-%H%M%S)"
  # 同一秒内重起两次不能撞 id（撞了 pi 会续上刚停的那份）
  [ "$sid" = "$prev" ] && sid="${sid}-$$"
  mkdir -p "$BOOT_STATE_DIR" 2>/dev/null
  [ -n "$prev" ] && boot_state_set "$s" sidPrev "$prev"
  boot_state_set "$s" sid "$sid"
  printf '%s' "$sid"
}

boot_sid_current() { # <会话>；当前这份会话的 id（无记录时回退旧文件/旧规则，兼容老会话）
  local s="$1" sid
  sid="$(boot_state_get "$s" sid)"
  [ -n "$sid" ] || sid="$(head -1 "$(boot_sid_path "$s")" 2>/dev/null || true)"   # 迁移期回退
  [ -n "$sid" ] || sid="${s}-$(date +%Y%m%d)"
  printf '%s' "$sid"
}

boot_sid_prev() { # <会话>；上一份会话的 id（可能为空）
  local p; p="$(boot_state_get "$1" sidPrev)"
  [ -n "$p" ] || p="$(head -1 "$BOOT_STATE_DIR/sid-prev.$1" 2>/dev/null || true)"   # 迁移期回退
  printf '%s' "$p"
}

# 会话的 tag（home / proj-<slug>）：优读记录，没有就按名字推
boot_session_tag_of() { # <会话>
  local t; t="$(boot_state_get "$1" tag)"
  [ -n "$t" ] || t="$(head -1 "$BOOT_STATE_DIR/session.$1.tag" 2>/dev/null)"   # 迁移期回退
  if [ -n "$t" ]; then printf '%s' "$t"; else [ "$1" = "boot-home" ] && printf home || printf 'proj-%s' "${1#boot-}"; fi
}

# 会话名 → 目录（无记录返回 1，调用方自行回退）
boot_session_dir_of() {
  local d; d="$(boot_state_get "$1" dir)"
  [ -n "$d" ] && { printf '%s' "$d"; return 0; }
  local f="$BOOT_STATE_DIR/session.$1.dir"          # 迁移期回退
  [ -s "$f" ] || return 1
  head -1 "$f"
}

# ---- 会话状态：唯一真值 state/<会话>.json（2026-11-21 收敛 12 种标记文件）----
# 字段：session dir tag sid sidPrev launched(日期) done(日期) day(日切口)
#      reviveOk reviveFail capped skip userpiSkip size sizeTs staleTs
# 旧文件（session.*.dir/.tag、sid.*、<tag>.<日期>、done.*、revive.*、capped.*…）只在迁移期回退读取，
# 迁移脚本见 scripts/migrate-state.sh；新写入一律进 JSON。
boot_state_file() { printf '%s/%s.json' "$BOOT_STATE_DIR" "$1"; }

boot_state_get() { # <会话> <字段>
  local f; f="$(boot_state_file "$1")"
  [ -f "$f" ] || return 0
  jq -r --arg f "$2" '.[$f] // empty' "$f" 2>/dev/null
}

boot_state_set() { # <会话> <字段> <值>
  local s="$1" k="$2" v="$3" f
  f="$(boot_state_file "$s")"
  mkdir -p "$BOOT_STATE_DIR/.locks" 2>/dev/null
  (
    flock 9
    [ -f "$f" ] || printf '{}\n' >"$f"
    jq --arg k "$k" --arg v "$v" '.[$k]=$v' "$f" >"$f.tmp.$$" 2>/dev/null       && mv -f "$f.tmp.$$" "$f" || rm -f "$f.tmp.$$"
  ) 9>"$BOOT_STATE_DIR/.locks/$s.lock"
}

# 建档 + 日切：日期变了就把当天计数清零（watchdog 每轮、run/nudge 入口都调，幂等）
boot_state_init() { # <会话> <目录> <tag>
  local s="$1" dir="$2" tag="$3" f today
  f="$(boot_state_file "$s")"; today="$(date +%F)"
  mkdir -p "$BOOT_STATE_DIR/.locks" 2>/dev/null
  (
    flock 9
    [ -f "$f" ] || printf '{}\n' >"$f"
    jq --arg s "$s" --arg d "$dir" --arg t "$tag" --arg today "$today" '
      .session=$s | .dir=$d | .tag=$t |
      if ((.day // "") != $today) then
        .day=$today | .reviveOk=0 | .reviveFail=0 | .capped="" | .skip="" | .userpiSkip=""
      else . end
    ' "$f" >"$f.tmp.$$" 2>/dev/null && mv -f "$f.tmp.$$" "$f" || rm -f "$f.tmp.$$"
  ) 9>"$BOOT_STATE_DIR/.locks/$s.lock"
}

# 夜间收尾阶段去重：state/_nightly.json {"date":"YYYY-MM-DD","inventory":1,"notify":1,"finalize":1,"hardstop":1}
# inventory 也去重：扩展接手投递后，脚本在 23:00–23:55 的每次触发只该落一份快照。
boot_nightly_json() { printf '%s/_nightly.json' "$BOOT_STATE_DIR"; }
boot_nightly_done() { # <notify|finalize|hardstop>；返回 0 = 今天该阶段已做
  local f; f="$(boot_nightly_json)"
  [ -f "$f" ] || return 1
  [ "$(jq -r --arg d "$(date +%F)" --arg p "$1" 'select(.date==$d) | .[$p] // empty' "$f" 2>/dev/null)" = "1" ]
}
boot_nightly_mark() { # <阶段>
  local f; f="$(boot_nightly_json)"
  mkdir -p "$BOOT_STATE_DIR/.locks" 2>/dev/null
  (
    flock 9
    [ -f "$f" ] || printf '{}\n' >"$f"
    jq --arg d "$(date +%F)" --arg p "$1" '
      if (.date // "") != $d then .date=$d | .inventory=0 | .notify=0 | .finalize=0 | .hardstop=0 else . end
      | .[$p]=1' "$f" >"$f.tmp.$$" 2>/dev/null && mv -f "$f.tmp.$$" "$f" || rm -f "$f.tmp.$$"
  ) 9>"$BOOT_STATE_DIR/.locks/_nightly.lock"
}

# ---- 自动化条件：唯一口径（2026-11-21 统一）--------------------------------
# 以前「什么时候自动拉起 / 复活 / 收尾」的时刻与阈值散在 run.sh、watchdog.sh、wrapup.sh、
# pi-ctl 各写一份，改一处要改四处。现在只在本段定义；脚本读常量或调判据函数。
BOOT_NIGHT_FROM="${BOOT_NIGHT_FROM:-23:00}"          # 夜间窗口：不新起、不复活
BOOT_NIGHT_TO="${BOOT_NIGHT_TO:-04:00}"
# 上电窗口（2026-11-27）：自动化的本意只有「早上上电时跑」。硬件不稳重启后补拉已退役，
# 所以除了夜间窗口，还要满足「开机不久 + 落在晨窗」——晚间的登录/重启不再拉、也不再续接。
BOOT_MORNING_FROM="${BOOT_MORNING_FROM:-04:00}"
BOOT_MORNING_TO="${BOOT_MORNING_TO:-12:00}"
BOOT_UPTIME_MAX_MIN="${BOOT_UPTIME_MAX_MIN:-120}"    # 开机后多少分钟内算「刚上电」
BOOT_USER_GRACE="${BOOT_USER_GRACE:-100}"            # 自动拉起前观察用户是否登录桌面（秒）
BOOT_USER_POLL="${BOOT_USER_POLL:-10}"
# 夜间时刻表唯一来源：nightly.json（bash 与 pi-nightly 扩展共读）。
# 2026-12-04：断电由外部电源+BIOS 硬切，本地只负责在此之前收手，所以时刻改成绝对时刻、
# 不再是「断电前 N 分钟」派生（硬切没有优雅关机窗口，派生会把落盘挤到最后一秒）。
# 环境变量 BOOT_NOTIFY_AT / BOOT_FINALIZE_AT / BOOT_HARD_STOP_AT / BOOT_BREAK_AT 仍可临时覆盖。
BOOT_NIGHT_CONF="${BOOT_NIGHT_CONF:-$HOME/.pi/boot-agents/nightly.json}"
boot_night_cfg() { # <jq 路径> [默认值]：配置缺失/损坏时用默认值，绝不中断调用方
  local v
  v="$(jq -r "$1 // empty" "$BOOT_NIGHT_CONF" 2>/dev/null)"
  if [ -n "$v" ]; then printf '%s' "$v"; else printf '%s' "${2:-}"; fi
}
boot_weekend() { case "$(date +%u)" in 5|6) return 0 ;; *) return 1 ;; esac; }
BOOT_HARD_STOP_GRACE="${BOOT_HARD_STOP_GRACE:-90}"   # 硬截断消息发出后给多久落盘
BOOT_REVIVE_MAX="${BOOT_REVIVE_MAX:-3}"              # 每会话每日自动续接上限（成功/失败各算）
BOOT_STALE_ALERT_MIN="${BOOT_STALE_ALERT_MIN:-90}"   # 日志停滞多久告警（不杀）
BOOT_IDLE_STOP_MIN="${BOOT_IDLE_STOP_MIN:-10}"       # 硬截断时判定「还在干活」的窗口

boot_hm() { # "HH:MM" → 分钟（允许 24:00 = 1440）
  printf '%s' "$(( 10#${1%%:*} * 60 + 10#${1##*:} ))"
}
boot_hm_to_clock() { # 分钟 → HH:MM（1440 显示为 24:00）
  printf '%02d:%02d' "$(( ${1} / 60 ))" "$(( ${1} % 60 ))"
}
boot_notify_clock() { printf '%s' "${BOOT_NOTIFY_AT:-$(boot_night_cfg .notify 23:00)}"; }
boot_finalize_clock() {
  if [ -n "${BOOT_FINALIZE_AT:-}" ]; then printf '%s' "$BOOT_FINALIZE_AT"; return; fi
  if boot_weekend; then boot_night_cfg .weekend.finalize "$(boot_night_cfg .finalize 23:10)"
  else boot_night_cfg .finalize 23:10; fi
}
boot_hard_stop_clock() {
  if [ -n "${BOOT_HARD_STOP_AT:-}" ]; then printf '%s' "$BOOT_HARD_STOP_AT"; return; fi
  if boot_weekend; then boot_night_cfg .weekend.hardstop "$(boot_night_cfg .hardstop 23:20)"
  else boot_night_cfg .hardstop 23:20; fi
}
boot_break_clock() { # 今天断电时刻（外部执行，这里只用于文案/阶段）
  if [ -n "${BOOT_BREAK_AT:-}" ]; then printf '%s' "$BOOT_BREAK_AT"; return; fi
  if boot_weekend; then boot_night_cfg .break.weekend 24:00
  else boot_night_cfg .break.weekday 23:30; fi
}
boot_break_min() { boot_hm "$(boot_break_clock)"; }

# 夜间阶段（wrapup --auto / pi-nightly 扩展共用同一判据）：preview|notify|finalize|hardstop
boot_night_phase() {
  local n
  n="$(( 10#$(date +%H) * 60 + 10#$(date +%M) ))"
  if [ "$n" -ge "$(boot_hm "$(boot_hard_stop_clock)")" ]; then printf hardstop
  elif [ "$n" -ge "$(boot_hm "$(boot_finalize_clock)")" ]; then printf finalize
  elif [ "$n" -ge "$(boot_hm "$(boot_notify_clock)")" ]; then printf notify
  else printf preview; fi
}

# 夜间收尾的目标：**所有还活着的托管会话**（2026-12-04 P1 起不再按「日志空闲分钟」猜忙闲）。
# 判据与 pi-nightly 扩展一致：进程活着 = 该收尾；忙闲由扩展的 followUp 投递自己处理（忙就排本轮之后）。
# 夜间**绝不新起/续接会话**（watchdog 在夜间窗口也不续接）。
boot_sessions_alive() {
  local s
  for s in $(boot_sessions_today); do
    [ "$(boot_pane_state "$s")" = alive ] && printf '%s\n' "$s"
  done
}

# 夜间三段消息：文案也在 nightly.json（.messages.<阶段>），这里只做占位符替换。
# 配置缺失时的兜底只保证「有话说」，不追求与 JSON 逐字一致。
boot_night_msg() { # <notify|finalize|hardstop>
  local tpl
  tpl="$(boot_night_cfg ".messages.$1")"
  if [ -z "$tpl" ]; then
    case "$1" in
      notify) tpl="【$(boot_notify_clock) 夜间收尾】提交+推送+落盘，未完成项写 memory/plans，写 stop proof；断电 $(boot_break_clock)。" ;;
      finalize) tpl="【$(boot_finalize_clock) 收尾复核】最后一轮：提交+推送+落盘后停（$(boot_hard_stop_clock) 强制收工）。" ;;
      hardstop) tpl="【$(boot_hard_stop_clock) 硬截断】立即把当前状态落到 summary/memory 后停（$(boot_break_clock) 断电）。" ;;
    esac
  fi
  tpl="${tpl//\{notify\}/$(boot_notify_clock)}"
  tpl="${tpl//\{finalize\}/$(boot_finalize_clock)}"
  tpl="${tpl//\{hardstop\}/$(boot_hard_stop_clock)}"
  tpl="${tpl//\{break\}/$(boot_break_clock)}"
  tpl="${tpl//\{date\}/$(date +%F)}"
  printf '%s' "$tpl"
}

# 自动拉起门禁：0=允许；1=拒绝且原因在 stdout（纯判据，不写日志/不告警）
# nowait：只做瞬时判据（dry-run / 调用方自己处理观察）
boot_gate_auto() { # [nowait]
  local nowait="${1:-}" info
  if boot_in_night; then
    printf '夜间窗口 %s-%s（不新起会话；手动用 --now）' "$BOOT_NIGHT_FROM" "$BOOT_NIGHT_TO"; return 1
  fi
  if ! boot_just_booted; then
    printf '不在上电窗口（开机 %s 分钟，须 ≤%s 且落在 %s-%s；手动用 --now）' \
      "$(boot_uptime_min)" "$BOOT_UPTIME_MAX_MIN" "$BOOT_MORNING_FROM" "$BOOT_MORNING_TO"; return 1
  fi
  if info="$(boot_user_desktop_session)"; then
    printf '用户已在桌面（session %s）——用户优先' "$info"; return 1
  fi
  [ "$nowait" = "nowait" ] && return 0
  if boot_wait_for_user_desktop "$BOOT_USER_GRACE" "$BOOT_USER_POLL"; then
    printf '观察 %ss 内用户登录了桌面——用户优先' "$BOOT_USER_GRACE"; return 1
  fi
  return 0
}

# 续接门禁：唯一判据。0=拒绝（标签在 stdout），1=允许。
# 标签：night（夜间窗口）| done（今日已收工）| loop（/loop 关闭）| budget（今日次数用完）| userpi（用户手开 pi）
boot_revive_deny() { # <会话> <目录>
  local s="$1" dir="$2" why ok ff
  boot_in_night && { printf night; return 0; }
  # 续接也只在上电窗口内做：pane 白天死了就是死了，不再当天原地复活（2026-11-27 口径）
  boot_just_booted || { printf booted; return 0; }
  if why="$(boot_revive_blocked "$s" "$dir")"; then
    case "$why" in
      loop*) printf loop ;;
      *收工*) printf 'done' ;;
      *) printf 'done' ;;
    esac
    return 0
  fi
  ok="$(boot_state_get "$s" reviveOk)"; ff="$(boot_state_get "$s" reviveFail)"
  if [ "${ok:-0}" -ge "$BOOT_REVIVE_MAX" ] || [ "${ff:-0}" -ge "$BOOT_REVIVE_MAX" ]; then
    printf budget; return 0
  fi
  boot_pi_in_dir "$dir" && { printf userpi; return 0; }
  return 1
}

# 首条指令：唯一入口（prompt.md 正文 + 可选【需求】/【本次请求】）。
# 不再附【项目】行：cwd 已经是项目根，会话自己读本仓 AGENTS.md/.pi（2026-11-24 精简）。
boot_prompt_build() { # <目录> [需求] [请求]
  local req="${2:-}" extra="${3:-}" p
  p="$(cat "$BOOT_HOME/prompt.md")"
  [ -n "$req" ] && p+=$'\n\n【需求】projects.conf 里的（优先，逐条给结论，做不到写阻塞原因）：'"$req"
  [ -n "$extra" ] && p+=$'\n\n【需求】本次手动指定：'"$extra"
  printf '%s' "$p"
}

# 手动 `pi-ctl go` 的标准口令（唯一文案；纪律不在这里复述，只给「现在做什么」）
boot_go_prompt() {
  printf '%s' '【pi-run go】授权继续：按 `~/.pi/agent/AGENTS.md` 规则 15/20/23 与 `rules/session-loop.md` 自判。先摸清现状（residual.sh + git status + 本仓 memory/plans，别重复已完成的活），然后：还有 local-actionable 的活就继续推并在收尾时 grow_loop 排下一轮；只剩人工/审批/环境门就写 stop proof 停下。不要等我逐条确认。'
}

# ---- 会话运行态：唯一实现（nudge/watchdog/wrapup 原来各一份）----
# 输出：alive | dead（pane 已退出但会话还在，remain-on-exit） | missing（会话没了）
boot_pane_state() { # <会话>
  tmux has-session -t "$1" 2>/dev/null || { printf missing; return 0; }
  if [ "$(tmux list-panes -t "$1:" -F '#{pane_dead}' 2>/dev/null | head -1)" = "1" ]; then
    printf dead
  else
    printf alive
  fi
}

# 会话日志多少分钟没有增长（无日志返回 99999）
boot_log_idle_min() { # <会话>
  local f="$BOOT_LOG_DIR/$1.log"
  [ -f "$f" ] || { printf 99999; return 0; }
  printf '%s' "$(( ( $(date +%s) - $(stat -c %Y "$f" 2>/dev/null || date +%s) ) / 60 ))"
}

# 夜间窗口判定：唯一实现（run.sh 门禁、watchdog 不续接、wrapup 收尾共用）
# 起止时刻由调用方用环境变量覆盖：BOOT_NIGHT_FROM/BOOT_NIGHT_TO（缺省 23:00/04:00）。
boot_in_night() {
  boot_in_window "${BOOT_NIGHT_FROM:-23:00}" "${BOOT_NIGHT_TO:-04:00}"
}

# 时刻窗判定（支持跨午夜）：boot_in_window <HH:MM 起> <HH:MM 止>
boot_in_window() {
  local n start end from="$1" to="$2"
  n=$(( 10#$(date +%H) * 60 + 10#$(date +%M) ))
  start=$(( 10#${from%%:*} * 60 + 10#${from##*:} ))
  end=$(( 10#${to%%:*} * 60 + 10#${to##*:} ))
  if [ "$start" -gt "$end" ]; then [ "$n" -ge "$start" ] || [ "$n" -lt "$end" ]; return $?; fi
  [ "$n" -ge "$start" ] && [ "$n" -lt "$end" ]
}

boot_uptime_min() { awk '{printf "%d", $1/60}' /proc/uptime 2>/dev/null || printf 999999; }

# 「刚上电」唯一判据：开机后 ≤ BOOT_UPTIME_MAX_MIN 分钟，且此刻落在晨窗内。
# 自动拉起（run.sh）与续接（watchdog/pi-guard）共用；手动 --now/--force 不走这里。
boot_just_booted() {
  local up
  up="$(boot_uptime_min)"
  [ "${up:-999999}" -le "$BOOT_UPTIME_MAX_MIN" ] || return 1
  boot_in_window "$BOOT_MORNING_FROM" "$BOOT_MORNING_TO"
}

# 今天被拉起过、且未被 --done 标记的会话名清单（watchdog / wrapup / nudge --all 用）
# 标记文件 = $BOOT_STATE_DIR/<tag>.<日期>，内容 = 会话名；done 标记 = done.<日期>.<tag>
boot_sessions_today() {
  local today f base tag name
  today="$(date +%F)"
  # 新真值：state/<会话>.json（launched=今天 且 done≠今天）
  for f in "$BOOT_STATE_DIR"/*.json; do
    [ -f "$f" ] || continue
    case "${f##*/}" in _*) continue ;; esac
    name="$(jq -r --arg t "$today" 'select((.launched // "")==$t and (.done // "")!=$t) | .session // empty' "$f" 2>/dev/null)"
    [ -n "$name" ] && printf '%s\n' "$name"
  done
  # 迁移期回退：旧 <tag>.<日期> 标记（对应 JSON 还不存在时）
  for f in "$BOOT_STATE_DIR"/*."$today"; do
    [ -f "$f" ] || continue
    base="${f##*/}"; tag="${base%."$today"}"
    case "$tag" in home|proj-*) ;; *) continue ;; esac
    name="$(head -1 "$f" 2>/dev/null)"
    case "$name" in boot-*) ;; *) [ "$tag" = home ] && name="boot-home" || continue ;; esac
    # JSON 里已有 launched=今天的会重复列一次（sort -u 收掉）；只有 done=今天 才排除
    [ "$(boot_state_get "$name" "done")" = "$today" ] && continue
    [ -f "$BOOT_STATE_DIR/done.$today.$tag" ] && continue
    printf '%s\n' "$name"
  done | sort -u
}

# ---- 会话生命周期（唯一实现：run.sh 新建、watchdog 续接）--------------------
# 会话在 ⇒ respawn-pane -k；会话整个没了 ⇒ new-session（respawn 对不存在会话必然非 0）。
# 顺带做三件每次都必须做的事：tmux 选项、pipe-pane（respawn 后旧 pipe 会变僵尸）、会话↔目录记录。
boot_tmux_up() { # <会话> <目录> <首条消息>
  local s="$1" dir="$2" msg="$3" rc=0
  if tmux has-session -t "$s" 2>/dev/null; then
    tmux respawn-pane -k -t "$s:" -c "$dir" -- "$BOOT_HOME/agent-wrapper.sh" --approve --name "$s" "$msg" || rc=$?
  else
    tmux new-session -d -s "$s" -c "$dir" -- "$BOOT_HOME/agent-wrapper.sh" --approve --name "$s" "$msg" || rc=$?
    if [ "$rc" -eq 0 ]; then
      tmux set-option -t "$s" history-limit 50000
      tmux set-option -w -t "$s:" remain-on-exit on
      tmux set-option -t "$s" destroy-unattached off
    fi
  fi
  [ "$rc" -eq 0 ] || return "$rc"
  tmux pipe-pane -t "$s:" "exec '$BOOT_HOME/ansi-strip' >> '$BOOT_LOG_DIR/$s.log'"
  boot_session_record_named "$s" "$dir"
  boot_state_set "$s" size 0
  boot_state_set "$s" sizeTs 0
  return 0
}

# 续接提示语：唯一一份（watchdog 与 pi-guard 共用，别再各写一句）
# 2026-11-29：纪律部分改为引用（AGENTS.md 规则 15/20/21/23 + rules/session-loop.md），
#   这里只留「续接这一刻要知道的事」（上下文状态、先摸现状、别重做）。
# 注意：续接续的是**当前这一份**会话（同 sid），不是"今天最早那份"；新起由 run.sh 换 sid。
boot_resume_prompt() {
  printf '%s' '你刚被自动化续接（上下文已恢复；若上下文是空的，说明这一份是新起的，按 prompt.md 先摸现状）。按 `~/.pi/agent/AGENTS.md` 规则 15/20/21 与 `rules/session-loop.md` 办：先看现状（residual.sh / 日志 / `subagent({action:"list"})` 看后台子代理），卡住或已死的重派或自己接手，别重复已完成的活；收尾按规则 23 报备，还有 local-actionable 的活就 `auto_switch({action:"on"})` 续轮，只剩人工/审批/环境门就 `auto_switch({action:"off"})` + stop proof 停机。'
}

# 自动续接的否决判据（watchdog 与 pi-guard 共用）：返回 0 = 不要续接（原因打到 stdout）
boot_revive_blocked() { # <会话> <目录>
  local s="$1" dir="$2" tag today
  if [ -n "$dir" ] && ! boot_loop_enabled "$dir"; then
    printf 'pi-auto 续轮开关为关（agent 已收工：%s）' "$(boot_auto_state_file "$dir")"; return 0
  fi
  today="$(date +%F)"; tag="$(boot_session_tag_of "$s")"
  if [ "$(boot_state_get "$s" "done")" = "$today" ]; then
    printf '今天已标记收工（state/%s.json done=%s）' "$s" "$today"; return 0
  fi
  if [ -f "$BOOT_STATE_DIR/done.$today.$tag" ]; then printf '今天已标记收工（done.%s.%s，迁移期旧文件）' "$today" "$tag"; return 0; fi
  return 1
}

# ---- PATH / TMPDIR / node ----
# systemd user manager 的 PATH 里没有 fnm 托管的 node，pi 启动器是 #!/usr/bin/env node，
# 缺 node 就是 127 退出；runner/watchdog/wrapper 三者都要过这一关。
boot_apply_runtime() {
  # 带上 ~/.pi/agent/bin：sessfind / pi-sessions-for / mem / proj-audit 都在这里，
  # systemd 用户的 PATH 不含它（2026-11-18：prompt 里的会话判据与归档命令因此跑不起来）。
  export PATH="$HOME/.pi/agent/bin:$HOME/.local/bin:$HOME/bin:$PATH"
  # 早间 agent 不碰 GNOME keyring（2026-11-17 事故：开机后未登录图形会话时 login
  # keyring 锁定、Secret Service 调用会无限阻塞）。web-search 凭据全在
  # ~/.pi/agent/web-search.env（0600），brightdata key 已从 keyring 迁出。
  export WEBSEARCH_KEYRING=0
  # gh / glab 的 token 也改走 0600 文件（GH_TOKEN / GITLAB_TOKEN），
  # 免得 CLI 每次去 keyring 取（未登录图形会话时那条路会阻塞）。
  # shellcheck disable=SC1091
  [ -r "$HOME/.config/pi-auto/tokens.env" ] && { set -a; . "$HOME/.config/pi-auto/tokens.env"; set +a; }
  export TMPDIR="${TMPDIR:-$HOME/.cache/pi-tmp}"
  mkdir -p "$TMPDIR" 2>/dev/null
  command -v node >/dev/null 2>&1 && return 0
  if [ -x "$HOME/.local/share/pi-node/current/bin/node" ]; then
    export PATH="$HOME/.local/share/pi-node/current/bin:$PATH"
    return 0
  fi
  local fnm="$HOME/.local/share/fnm" nv
  nv="$(ls -1v "$fnm/node-versions" 2>/dev/null | tail -n 1)"
  if [ -n "$nv" ] && [ -x "$fnm/node-versions/$nv/installation/bin/node" ]; then
    export PATH="$fnm/node-versions/$nv/installation/bin:$PATH"
    return 0
  fi
  return 1
}

# ---- 代理 ----
# 2026-11-19：实现转调 ~/bin/lib-proxy.sh（代理探测唯一实现；BOOT_PROXY_PORTS 保留为兼容变量，
#   若外部覆盖了它则仍走旧逻辑）。
if [ -r "$HOME/bin/lib-proxy.sh" ]; then
  # shellcheck source=/dev/null
  . "$HOME/bin/lib-proxy.sh"
  # shellcheck disable=SC2034  # 供 lib-proxy.sh 的 proxy_detect_port 使用
  [ "${BOOT_PROXY_PORTS:-7890 7897}" = "7890 7897" ] && PROXY_PORTS="$BOOT_PROXY_PORTS"
  boot_detect_proxy_port() { proxy_detect_port; }
else
  # 单点实现缺失就是环境坏了：不再保留第二份拷贝（2026-11-21 删旧内联实现）
  boot_detect_proxy_port() { boot_alert ALERT "缺 ~/bin/lib-proxy.sh：代理探测不可用"; return 1; }
fi

boot_clear_proxy() {
  unset http_proxy https_proxy all_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY
  export no_proxy="$BOOT_NO_PROXY" NO_PROXY="$BOOT_NO_PROXY"
}

# 返回 0 = 代理可用，1 = 无代理（已清空变量）
# 注意：只看「端口在听」不够——无 GUI 时段可能是 mihomo-boot 占着 7890 而出口（手机
# USB 共享）还没就绪，或者是半死的 Bettbox。必须过一次真数据探针再宣布可用。
boot_apply_proxy() {
  local port url
  export no_proxy="$BOOT_NO_PROXY" NO_PROXY="$BOOT_NO_PROXY"
  if port="$(boot_detect_proxy_port)"; then
    url="http://127.0.0.1:${port}"
    if proxy_probe "$port"; then
      export http_proxy="$url" https_proxy="$url" all_proxy="$url"
      export HTTP_PROXY="$url" HTTPS_PROXY="$url" ALL_PROXY="$url"
      return 0
    fi
    # 端口在但探针不通：不把代理变量给 agent，交给 direct/eno1 分支判定
    boot_log "网络：${url} 在监听但探针不通（mihomo-boot 出口未就绪 / Bettbox 半死），视为无代理"
  fi
  boot_clear_proxy
  return 1
}

# ---- 用户优先：本用户是否已登录桌面会话 ----
# 判据：loginctl 里「本用户 + Class=user + State=active|online + Type=wayland|x11|mir」。
# 不看 gdm greeter（那是 gdm 用户），也不把文本控制台算作「用户来了」。
boot_user_desktop_session() {
  local sid class type state uid_me
  uid_me="$(id -u)"
  local -a sids=()
  mapfile -t sids < <(loginctl list-sessions --no-legend 2>/dev/null | awk -v u="$uid_me" '$2==u{print $1}')
  for sid in "${sids[@]}"; do
    [ -n "$sid" ] || continue
    class="$(loginctl show-session "$sid" -p Class --value 2>/dev/null)"
    [ "$class" = "user" ] || continue
    state="$(loginctl show-session "$sid" -p State --value 2>/dev/null)"
    case "$state" in active|online) ;; *) continue ;; esac
    type="$(loginctl show-session "$sid" -p Type --value 2>/dev/null)"
    case "$type" in
      wayland|x11|mir) printf '%s %s %s' "$sid" "$type" "$state"; return 0 ;;
    esac
  done
  return 1
}

# 观察 <秒>：期间用户登录了桌面就返回 0（本论别拉起）
boot_wait_for_user_desktop() {
  local deadline="$1" poll="${2:-15}" info
  deadline=$((SECONDS + deadline))
  while :; do
    if info="$(boot_user_desktop_session)"; then
      boot_log "检测到用户桌面会话（session $info）：用户自己来用机器了"
      return 0
    fi
    [ "$SECONDS" -ge "$deadline" ] && return 1
    sleep "$poll"
  done
}

# 同一目录里的 pi 分类：managed（environ 带 PI_BOOT_SESSION_ID/PI_GUARD_DIR）/ user（手开的）
# 两个方向共用一次扫描（watchdog 让路给 user，run.sh 新起前查 managed）。
boot_pi_dir_scan() { # <目录> <managed|user>；返回 0 = 存在该类 pi
  local dir="$1" want="$2" pid c found
  for pid in $(pgrep -x pi 2>/dev/null); do
    c="$(readlink "/proc/$pid/cwd" 2>/dev/null)" || continue
    [ "$c" = "$dir" ] || continue
    found=0
    tr '\0' '\n' <"/proc/$pid/environ" 2>/dev/null \
      | grep -qE '^PI_(BOOT_SESSION_ID|GUARD_DIR)=' && found=1
    if [ "$want" = managed ]; then [ "$found" = 1 ] && return 0
    else [ "$found" = 0 ] && return 0; fi
  done
  return 1
}

boot_pi_in_dir() { boot_pi_dir_scan "$1" user; }          # 让路：同目录有用户手开的 pi
boot_managed_pi_in_dir() { boot_pi_dir_scan "$1" managed; } # 新起前：同目录已有托管 pi

# ---- 续轮开关（pi-auto 扩展的状态文件，2026-12-05 起取代 loop-core）----
# 唯一真值：`<agentDir>/state/auto/session-<pid>.json` 里 `cwd` 匹配的那份（按 updatedAt 取最新）。
# 服务侧只做两件事：**读**（判要不要续接/唤醒）与**强制关**（夜间 hardstop 刹车）；
# 平时的开关归会话里的 agent 自己（`auto_switch`）——服务不替它开。
boot_auto_state_dir() { printf '%s/.pi/agent/state/auto' "$HOME"; }

boot_auto_state_file() { # <目录> → 该 cwd 最新的一份 state 文件（没有则输出空）
  local dir="$1" f best="" bestts="" ts
  for f in "$(boot_auto_state_dir)"/session-*.json; do
    [ -e "$f" ] || continue
    [ "$(jq -r '.cwd // empty' "$f" 2>/dev/null)" = "$dir" ] || continue
    ts="$(jq -r '.updatedAt // ""' "$f" 2>/dev/null)"
    if [ -z "$best" ] || [[ "$ts" > "$bestts" ]]; then best="$f"; bestts="$ts"; fi
  done
  printf '%s' "$best"
}

boot_loop_enabled() { # 返回 0 = 续轮开着；1 = agent 已收工（state 文件缺失视为开，兼容没跑插件的会话）
  local f; f="$(boot_auto_state_file "$1")"
  [ -n "$f" ] || return 0
  [ "$(jq -r '.keepAlive' "$f" 2>/dev/null)" = "true" ]
}

boot_loop_set() { # boot_loop_set <目录> <true|false> <来源> [说明]：服务侧强制写开关（只用于刹车）
  local dir="$1" val="$2" by="${3:-script}" note="${4:-}" f tmp
  f="$(boot_auto_state_file "$dir")"
  if [ -z "$f" ]; then
    boot_log "pi-auto：$dir 没有 state 文件（该会话没在跑），跳过续轮开关写入"
    return 0
  fi
  note="$(printf '%s' "$note" | tr -d '"' | tr '\n' ' ')"
  tmp="$f.tmp.$$"
  if jq --argjson v "$val" --arg by "$by" --arg note "$note" \
      '.keepAlive=$v | .switchBy=$by | .switchNote=$note | .updatedAt=(now|todate)' "$f" >"$tmp"; then
    mv "$tmp" "$f"
  else
    rm -f "$tmp"
    boot_log "pi-auto：改写 $f 失败（jq），跳过"
    return 1
  fi
}

# ---- 模型网关 ----
# 保活交给已有的 litellm-watchdog（探活/ reset-failed / 冷却告警都在里面），
# runner 只做两件事：踢一脚 + 等健康。
boot_gateway_kick() {
  [ -x "$HOME/litellm/watchdog.sh" ] && "$HOME/litellm/watchdog.sh" >/dev/null 2>&1
  return 0
}

boot_gateway_healthy() {
  curl -s --noproxy '*' -m 3 -o /dev/null -w '%{http_code}' \
    http://127.0.0.1:4000/health/liveliness | grep -q '^200$'
}

boot_wait_until() { # boot_wait_until <秒> <说明> <命令...>
  local budget="$1" what="$2"; shift 2
  local deadline=$((SECONDS + budget))
  while :; do
    "$@" >/dev/null 2>&1 && return 0
    (( SECONDS >= deadline )) && { boot_log "等待超时：$what（${budget}s）"; return 1; }
    sleep 3
  done
}

# ---- 唯一计划文件 plan.json（2026-12-05；projects.conf 仍可读，作回退）------------
# {
#   "today": { "date": "2026-12-05", "prompt": "今天额外要求（第二天自动清空）" },
#   "projects": [ { "dir": "~/y700-elden", "enabled": true, "prompt": "常驻需求（可选）" } ]
# }
# 由 `pi-orch plan` 用 $EDITOR 编辑；pi-auto 守护进程每次 tick 清掉过期的 today.prompt。
BOOT_PLAN_FILE="${BOOT_PLAN_FILE:-$HOME/.pi/agent/state/auto/plan.json}"

boot_plan_has() { [ -r "$BOOT_PLAN_FILE" ] && command -v jq >/dev/null; }

# 把 projects.conf 迁移成 plan.json（幂等；已存在就不动）
boot_plan_migrate() {
  [ -e "$BOOT_PLAN_FILE" ] && return 0
  mkdir -p "$(dirname "$BOOT_PLAN_FILE")"
  local items="" en dir req first=1
  while IFS=$'\t' read -r en dir req; do
    [ "$en" = "1" ] || continue
    [ "$first" = "1" ] || items+=","
    first=0
    items+=$(printf '{"dir":%s,"enabled":true,"prompt":%s}' "$(printf '%s' "$dir" | jq -Rs .)" "$(printf '%s' "$req" | jq -Rs .)")
  done < <(boot_projects_list_legacy)
  printf '{\n  "today": { "date": "", "prompt": "" },\n  "projects": [%s]\n}\n' "$items" >"$BOOT_PLAN_FILE"
  boot_log "已生成 $BOOT_PLAN_FILE（来源 projects.conf，$(( $(jq '.projects|length' "$BOOT_PLAN_FILE") )) 个项目）"
}

# 过期就清 today.prompt（第二天自动清除的唯一实现）
boot_plan_clear_stale_today() {
  boot_plan_has || return 0
  local today d
  today="$(date +%F)"
  d="$(jq -r '.today.date // ""' "$BOOT_PLAN_FILE" 2>/dev/null)"
  [ -n "$d" ] && [ "$d" = "$today" ] && return 0
  [ -z "$d" ] && [ -z "$(jq -r '.today.prompt // ""' "$BOOT_PLAN_FILE")" ] && return 0
  local tmp="$BOOT_PLAN_FILE.tmp.$$"
  jq '.today = {"date": "", "prompt": ""}' "$BOOT_PLAN_FILE" >"$tmp" && mv "$tmp" "$BOOT_PLAN_FILE" \
    && boot_log "plan.json：昨日（$d）的当日提示词已清空"
}

# ---- 项目清单 projects.conf：开机自动拉起哪些项目会话 -------------------------
# 格式（一行一个会话；`#` 开头与空行忽略）：
#     enabled|目录|额外需求（可选，第三段可以含 | 与空格）
# enabled 认 true/false/1/0/on/off/yes/no，缺省 false（宁可少拉，不可误拉）。
# 目录支持 ~ 前缀；同一目录出现多次只认第一条。
# 对外统一入口：plan.json 优先（当日提示词在这里注入），没有 plan 才回退旧 projects.conf。
boot_projects_list() { # [清单文件]；输出 enabled<TAB>目录<TAB>需求
  local f="${1:-}"
  if [ -n "$f" ]; then boot_projects_list_legacy "$f"; return $?; fi
  if ! boot_plan_has; then boot_projects_list_legacy; return $?; fi
  local today td tp today_req="" en dir req
  today="$(date +%F)"
  td="$(jq -r '.today.date // ""' "$BOOT_PLAN_FILE" 2>/dev/null)"
  tp="$(jq -r '.today.prompt // ""' "$BOOT_PLAN_FILE" 2>/dev/null)"
  [ "$td" = "$today" ] && today_req="$tp"
  while IFS=$'\t' read -r en dir req; do
    [ -n "$dir" ] || continue
    case "$dir" in "~"/*) dir="$HOME/${dir#\~/}" ;; "~") dir="$HOME" ;; esac
    printf '%s\t%s\t%s\n' "$en" "$dir" "$req"
  done < <(jq -r --arg tr "$today_req" '
    .projects[]?
    | select((.dir // "") != "")
    | [ (if (.enabled // false) then "1" else "0" end),
        (.dir // ""),
        ((.prompt // "")
         + (if $tr != "" then (if (.prompt // "") != "" then " | " else "" end) + "【当日】" + $tr else "" end))
      ] | @tsv' "$BOOT_PLAN_FILE" 2>/dev/null)
}

BOOT_PROJECTS_FILE="${BOOT_PROJECTS_FILE:-$BOOT_HOME/projects.conf}"

boot_projects_list_legacy() { # [清单文件]；输出 enabled<TAB>目录<TAB>需求（旧 projects.conf 格式）
  local f="${1:-$BOOT_PROJECTS_FILE}" line en dir req
  [ -r "$f" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    IFS='|' read -r en dir req <<<"$line"
    en="$(printf '%s' "${en:-}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
    dir="$(printf '%s' "${dir:-}" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
    req="$(printf '%s' "${req:-}" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
    [ -n "$dir" ] || continue
    case "$dir" in "~"/*) dir="$HOME/${dir#\~/}" ;; "~") dir="$HOME" ;; esac
    case "$en" in true|1|on|yes|y) en=1 ;; *) en=0 ;; esac
    printf '%s\t%s\t%s\n' "$en" "$dir" "$req"
  done <"$f"
}

boot_projects_enabled() { # 同上，只输出 enabled=1 的
  boot_projects_list "${1:-}" | awk -F'\t' '$1=="1"' | awk -F'\t' '!seen[$2]++'
}

# 开机环境探测的结论只落一行文件（不再往首条指令里塞整段【环境】）：
# 会话需要时 cat 一下就够，判据不靠提示词复述。
boot_env_write() { # <一句话结论>
  mkdir -p "$BOOT_LOG_DIR" 2>/dev/null
  printf '%s %s\n' "$(date '+%F %T')" "$1" >"$BOOT_LOG_DIR/env.last"
}
