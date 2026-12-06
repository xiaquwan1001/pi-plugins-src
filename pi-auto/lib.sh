#!/usr/bin/env bash
# lib.sh —— pi-auto 的共享判据库（被 pi-auto / pi-auto-daemon / agent-wrapper.sh source）。
#
# 依赖方向是单向的：
#   pi-auto-daemon → pi-auto（CLI）→ lib.sh
#   agent-wrapper.sh → lib.sh
#   extensions/pi-auto.ts 只读写 state/auto 下的文件，**不 import 任何 bash/服务代码**。
# 这里不 source 仓库里的其它脚本，也不调用 pi-auto CLI。

PI_AUTO_HOME="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PI_AUTO_STATE_DIR="${PI_AUTO_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/pi-auto}"
# 包从 npm/pi 安装时 $PI_AUTO_HOME 在 node_modules 里（不可写、也不该往里写日志）⇒ 落 state 目录；
# 仓内直跑（~/.pi/boot-agents 软链）仍用仓内 logs/。
if [ -z "${PI_AUTO_LOG_DIR:-}" ]; then
  case "$PI_AUTO_HOME" in
    */node_modules/*) PI_AUTO_LOG_DIR="$PI_AUTO_STATE_DIR/logs" ;;
    *) PI_AUTO_LOG_DIR="$PI_AUTO_HOME/logs" ;;
  esac
fi
PI_AUTO_AGENT_STATE="${PI_AUTO_AGENT_STATE:-$HOME/.pi/agent/state/auto}"
PI_AUTO_PLAN_FILE="${PI_AUTO_PLAN_FILE:-$PI_AUTO_AGENT_STATE/plan.json}"
PI_AUTO_RETIRED_DIR="$PI_AUTO_AGENT_STATE/retired"
PI_AUTO_RUN_LOG="$PI_AUTO_LOG_DIR/runner.log"
PI_AUTO_ALERTS="$PI_AUTO_LOG_DIR/alerts.log"
PI_AUTO_PROJECTS_FILE="${PI_AUTO_PROJECTS_FILE:-$PI_AUTO_HOME/projects.conf}"
PI_AUTO_MAX_LAUNCHES="${PI_AUTO_MAX_LAUNCHES:-6}"
# 预约的「迟到窗口」（分钟）：到点后超过这么久才被守护进程看到，就不算这轮的任务，只记「错过」。
# 为什么需要：recurring 原来的判据是「今天还没触发过 && 现在 >= 时点」，机器 22:00 才开机也会
# 立刻跑 07:40 的晨间任务；once 错过的条目会在几天后突然炸出来（2026-12-05 实测「莫名其妙被唤起」）。
PI_AUTO_SCHED_SLACK_MIN="${PI_AUTO_SCHED_SLACK_MIN:-90}"

# 「交棒没发生」的停滞判据（分钟）：pid 还活着，但扩展声明 phase=renew 之后「最后一次活动写盘」
# （含工具开始 tool_execution_start）距今已超过这个数（默认 10 分钟）⇒ daemon 递一条 nudge 让它重试
# handoff 或收工。0 = 关（只认 pid 已死那支）。判据是**活动时间**而不是纯写盘时间：扩展在每条工具
# 调用开始时也 touch 一次，所以跑长命令/大构建期间不会再被当成停滞。
# 残留误判：工具开始之后它自己静默跑了 >10 分钟（比如一条 `bash sleep 1800`，中途无活动）仍会命中 ⇒
# 一条错 nudge（文案已让人自行忽略）。要彻底关掉停滞支：PI_AUTO_RENEW_STALL_MIN=0（只留死 pid 兜底）。
PI_AUTO_RENEW_STALL_MIN="${PI_AUTO_RENEW_STALL_MIN:-10}"

# 代理端口探测顺序（7890=mihomo/Bettbox；7897 是已停用的 clash-verge，保留兼容）
PI_AUTO_PROXY_PORTS="7890 7897"
PI_AUTO_NO_PROXY="localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,ustc.edu.cn,edu.cn,114.214.0.0/16,202.38.64.0/18,nexavlinks.com"

mkdir -p "$PI_AUTO_LOG_DIR" "$PI_AUTO_STATE_DIR" "$PI_AUTO_AGENT_STATE" "$PI_AUTO_RETIRED_DIR" 2>/dev/null

# 「今天」的唯一口径：所有按天判定的业务逻辑都走这里，注入 PI_AUTO_TODAY（YYYY-MM-DD）即可与系统时钟解耦
# （测试用：同一轮测试里 lib 与断言各取一次日期时，跨午夜会判到两天；**生产勿导出**）。未设/格式不对则回落到 date +%F。
# 纯日志/展示行（pi_log、pi_alert、trim 快照文件名）仍直接取系统日期，保持日志可读。
pi_today() {
  case "${PI_AUTO_TODAY:-}" in
    [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) printf '%s\n' "$PI_AUTO_TODAY" ;;
    *) date +%F ;;
  esac
}

pi_log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*" | tee -a "$PI_AUTO_RUN_LOG"; }
pi_alert() { printf '[%s] %s %s\n' "$(date '+%F %T')" "$1" "$2" >>"$PI_AUTO_ALERTS"; }

# 外部必需依赖预检：plan.json / 预约 / 今日补充全靠 jq 解析。缺 jq 时 pi_plan_has 一律 false，
# 所有 pi_plan_* 静默返回空 —— 守护进程看起来正常跑、实际什么都不做。所以必须响亮失败
# （与缺 tmux 同口径：落 alerts.log + 非 0 退出）。
pi_require_jq() {
  command -v jq >/dev/null 2>&1 && return 0
  local msg="找不到 jq（plan/预约/今日补充全靠它解析），pi-auto 停止：请先安装 jq（apt install jq / brew install jq）"
  pi_alert ALERT "$msg"
  printf 'pi-auto: %s\n' "$msg" >&2
  return 1
}

# ---- slug / 会话名 ---------------------------------------------------------
# 一个工作目录 ↔ 一个 tmux 会话。slug 必须与 extensions/pi-auto.ts:slugFor 同构，
# 因为它同时用作 retired/<slug>.json 的文件名。
pi_slug_for() { # <目录>
  local dir rel slug
  dir="$(realpath -m -- "${1:-$HOME}" 2>/dev/null || printf '%s' "${1:-$HOME}")"
  [ "$dir" = "$HOME" ] && { printf home; return 0; }
  case "$dir" in "$HOME"/*) rel="${dir#"$HOME"/}" ;; *) rel="${dir#/}" ;; esac
  slug="$(printf '%s' "$rel" | sed 's/[^A-Za-z0-9_-]/-/g; s/--*/-/g; s/^-//; s/-$//')"
  printf '%s' "${slug:-root}"
}

# 输出：PI_AUTO_SESSION / PI_AUTO_TAG / PI_AUTO_DIR
pi_session_resolve() { # [目录]
  local raw real slug
  raw="${1:-${PI_AUTO_DIR:-${PI_RUN_DIR:-$PWD}}}"
  real="$(realpath -m -- "$raw" 2>/dev/null || printf '%s' "$raw")"
  [ -d "$real" ] || real="$(realpath -m -- "$HOME")"
  PI_AUTO_DIR="$real"
  slug="$(pi_slug_for "$real")"
  if [ "$real" = "$HOME" ]; then
    PI_AUTO_SESSION="pi-auto-home"; PI_AUTO_TAG="home"
  else
    # tmux 会话名只留 [A-Za-z0-9_-]；超长截断 + 哈希防撞名
    if [ "${#slug}" -le 36 ]; then
      PI_AUTO_SESSION="pi-auto-$slug"
    else
      PI_AUTO_SESSION="pi-auto-$(printf '%s' "$slug" | cut -c1-30)-$(printf '%s' "$real" | md5sum | cut -c1-5)"
    fi
    PI_AUTO_TAG="proj-$slug"
  fi
}

# 旧命名（boot-*）兼容：升级时若还有旧会话在跑，不要重复拉起。
pi_legacy_session() { printf 'boot-%s' "${PI_AUTO_SESSION#pi-auto-}"; }

# ---- 会话运行态 ------------------------------------------------------------
pi_pane_state() { # <会话> → alive | dead | missing
  tmux has-session -t "$1" 2>/dev/null || { printf missing; return 0; }
  if [ "$(tmux list-panes -t "$1:" -F '#{pane_dead}' 2>/dev/null | head -1)" = "1" ]; then
    printf dead
  else
    printf alive
  fi
}

pi_live_session() { # <目录> → 在跑的会话名（含旧名）；没有则返回 1
  pi_session_resolve "$1"
  local s
  for s in "$PI_AUTO_SESSION" "$(pi_legacy_session)"; do
    [ "$(pi_pane_state "$s")" = alive ] && { printf '%s' "$s"; return 0; }
  done
  return 1
}

# ---- 每会话状态（唯一真值 state/<会话>.json）-------------------------------
pi_state_file() { printf '%s/%s.json' "$PI_AUTO_STATE_DIR" "$1"; }

pi_state_get() { # <会话> <字段>
  local f; f="$(pi_state_file "$1")"
  [ -f "$f" ] || return 0
  jq -r --arg k "$2" '.[$k] // empty' "$f" 2>/dev/null
}

pi_state_set() { # <会话> <字段> <值>
  local s="$1" k="$2" v="$3" f
  f="$(pi_state_file "$s")"
  mkdir -p "$PI_AUTO_STATE_DIR/.locks" 2>/dev/null
  (
    flock 9
    [ -f "$f" ] || printf '{}\n' >"$f"
    jq --arg k "$k" --arg v "$v" '.[$k]=$v' "$f" >"$f.tmp.$$" 2>/dev/null && mv -f "$f.tmp.$$" "$f" || rm -f "$f.tmp.$$"
  ) 9>"$PI_AUTO_STATE_DIR/.locks/$s.lock"
}

# 建档 + 日切（launches/lastLaunchAt 每天清零）
pi_state_init() { # <会话> <目录> <tag>
  local s="$1" dir="$2" tag="$3" f today
  f="$(pi_state_file "$s")"; today="$(pi_today)"
  mkdir -p "$PI_AUTO_STATE_DIR/.locks" 2>/dev/null
  (
    flock 9
    [ -f "$f" ] || printf '{}\n' >"$f"
    jq --arg s "$s" --arg d "$dir" --arg t "$tag" --arg today "$today" '
      .session=$s | .dir=$d | .tag=$t |
      if ((.day // "") != $today) then
        .day=$today | .launches=0 | .lastLaunchAt="" | .done=""
      else . end
    ' "$f" >"$f.tmp.$$" 2>/dev/null && mv -f "$f.tmp.$$" "$f" || rm -f "$f.tmp.$$"
  ) 9>"$PI_AUTO_STATE_DIR/.locks/$s.lock"
}

pi_session_dir_of() { pi_state_get "$1" dir; }

pi_sessions_today() {
  local f name today; today="$(pi_today)"
  for f in "$PI_AUTO_STATE_DIR"/*.json; do
    [ -f "$f" ] || continue
    case "${f##*/}" in _*) continue ;; esac
    name="$(jq -r --arg t "$today" 'select((.launched // "")==$t) | .session // empty' "$f" 2>/dev/null)"
    [ -n "$name" ] && printf '%s\n' "$name"
  done | sort -u
}

# ---- 交棒兜底 ---------------------------------------------------------------
# 扩展把会话状态写 $PI_AUTO_AGENT_STATE/session-<pid>.json；phase=renew = 它已经声明
# 「本批干完 → 交棒」，keepAlive 仍 on、不写 retired。正常路径是 settle 时派 /handoff-new；
# 若进程在派发前就没了（kill/崩溃/机器重启），新会话拿不到那份 brief，那一批的「已完成」就会丢。
# 兜底：pid 已死 + 今天 + 没兜底注入过 ⇒ 用状态里的最小事实拼一段 brief，作为新会话首条 prompt。
pi_renew_match() { # <目录> <状态文件> [支]；0 = 命中。<支>：dead（默认，兜底 brief）| stall（停滞 nudge）
  # 两支共用前置：同一目录、phase=renew（扩展已声明「本批干完 → 交棒」）、当天、托管会话。
  #   dead  老支（默认）：pid 已死 ⇒ 补一份兜底 brief；注入过（renewFallbackAt 越过 lastRenewAt）不再重复。
  #   stall 新支：pid 还活着但 updatedAt 停住 ≥ PI_AUTO_RENEW_STALL_MIN 分钟 ⇒ 交棒没发生（被拒/被取消），
  #         递一条 nudge 让它重试/收工；打过 renewNudgeAt 就只做这一次；上一次投递失败过的
  #         （renewNudgeFailAt）在一个 stall 窗口内不再重试（否则每 tick 一次 ALERT）。
  local dir="$1" f="$2" branch="${3:-dead}" pid day stall upd upd_s now_s failat fail_s
  day="$(pi_today)"
  jq -e --arg d "$dir" --arg day "$day" '
    (.cwd==$d) and (.phase=="renew") and ((.renewDate//"")==$day) and ((.boot//false)==true)
  ' "$f" >/dev/null 2>&1 || return 1
  pid="$(jq -r '.pid // empty' "$f" 2>/dev/null)"
  [ -n "$pid" ] || return 1
  case "$branch" in
    dead)
      jq -e '(((.renewFallbackAt // "")) < ((.lastRenewAt // "~")))' "$f" >/dev/null 2>&1 || return 1
      kill -0 "$pid" 2>/dev/null && return 1   # 会话还活着：它自己会交棒
      return 0 ;;
    stall)
      kill -0 "$pid" 2>/dev/null || return 1   # 进程没了走 dead 支（兜底 brief）
      stall="${PI_AUTO_RENEW_STALL_MIN:-10}"
      case "$stall" in ''|*[!0-9]*) stall=10 ;; esac
      [ "$stall" -gt 0 ] || return 1           # 0 = 关（只认 pid 已死那支）
      [ -z "$(jq -r '.renewNudgeAt // empty' "$f" 2>/dev/null)" ] || return 1   # 只做一次
      now_s="$(date +%s)"
      # 投递失败的退避：失败时打了 renewNudgeFailAt，一个 stall 窗口内不重试（换来的是不再刷 ALERT）
      failat="$(jq -r '.renewNudgeFailAt // empty' "$f" 2>/dev/null)"
      if [ -n "$failat" ]; then
        fail_s="$(date -d "$failat" +%s 2>/dev/null)" || fail_s=0
        [ $((now_s - fail_s)) -ge $((stall * 60)) ] || return 1
      fi
      upd="$(jq -r '.updatedAt // empty' "$f" 2>/dev/null)"
      [ -n "$upd" ] || return 1
      upd_s="$(date -d "$upd" +%s 2>/dev/null)" || return 1
      [ $((now_s - upd_s)) -ge $((stall * 60)) ] || return 1
      return 0 ;;
    *) return 1 ;;
  esac
}

# 目录级粗筛：一次遍历（一个 grep 进程）把「同时含 "cwd": "<dir>" 与 "phase": "renew"」的状态文件
# 挑出来。判据仍然是 pi_renew_match（逐件 jq）——粗筛只省 spawn，不许改判据：命中集必须是
# pi_renew_match 前置条件的**超集**（同一目录 + phase=renew），漏一件就等于把兜底弄丢。
# 状态文件是 2 空格缩进的多行 JSON，所以用 grep -z（整份文件当一条记录，`.` 跨行）；
# 两种键序都放进来（`phase` 与 `cwd` 的先后取决于对象构造顺序）。
pi_ere_quote() { # <字面量> → ERE 安全（纯 bash，不 spawn）
  local s="$1" out="" c i
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    case "$c" in
      '\' | '.' | '[' | ']' | '^' | '$' | '*' | '+' | '?' | '(' | ')' | '{' | '}' | '|') out+="\\$c" ;;
      *) out+="$c" ;;
    esac
  done
  printf '%s' "$out"
}

pi_renew_candidates() { # <目录> → 每行一个候选状态文件；没有则返回 1
  local dir="$1" q out rc
  q="$(pi_ere_quote "$dir")"
  # grep -l -z：一个进程、一次目录遍历（GNU grep 的 -l 在 -z 下可能用 NUL 分隔，统一转成换行）
  out="$(grep -lzE -e "\"cwd\": *\"$q\".*\"phase\": *\"renew\"" \
    -e "\"phase\": *\"renew\".*\"cwd\": *\"$q\"" \
    -- "$PI_AUTO_AGENT_STATE"/session-*.json 2>/dev/null | tr '\0' '\n')"
  rc="${PIPESTATUS[0]}"
  # 2 = 出错（不认 -z 的平台/目录不可读）：退回逐件全量，判据不变，只是少了这一步省的 spawn
  if [ "$rc" -ge 2 ]; then out="$(printf '%s\n' "$PI_AUTO_AGENT_STATE"/session-*.json)"; fi
  [ -n "$out" ] || return 1
  printf '%s\n' "$out"
}

pi_renew_pointers() { # <目录> → 存在的单一出处
  local dir="$1" f out=""
  for f in AGENTS.md TODO.md PLAN.md BACKLOG.md ROADMAP.md .pi/plans; do
    [ -e "$dir/$f" ] && out+="$f "
  done
  printf '%s' "${out:-（仓内没找到 AGENTS/TODO/PLAN）}"
}

pi_renew_pending() { # <目录> → 输出兜底 brief；没有则返回 1
  local dir="$1" f found="" cands
  command -v jq >/dev/null || return 1
  cands="$(pi_renew_candidates "$dir")" || return 1
  while IFS= read -r f; do
    [ -f "$f" ] || continue
    if pi_renew_match "$dir" "$f"; then found="$f"; break; fi
  done <<<"$cands"
  [ -n "$found" ] || return 1
  local pid dones
  pid="$(jq -r '.pid // empty' "$found")"
  dones="$(jq -r '(.renewDone // []) | if length==0 then "（状态里没记，按 git log 看）" else map("- " + .) | join("\n") end' "$found")"
  printf '【pi-auto 交棒兜底】上一个会话（pid %s）宣布了「本批干完 → 交棒」，但在 /handoff-new 发出前进程就没了。这里补一次最小化交接（不是新任务书，口径仍按仓内 AGENTS.md）。\n\n目录：%s\n今天这一目录已完成的批次（**不要重做**）：\n%s\n\n先核实项目剩余是否还在（单一出处：%s）；有活就接着做，做完这批照常 `auto_switch({action:"handoff", done, todo})`；已无活就 `auto_switch({action:"off", note:"已无剩余"})`。\n' \
    "$pid" "$dir" "$dones" "$(pi_renew_pointers "$dir")"
}

pi_renew_mark() { # <目录>；给匹配的状态文件打 renewFallbackAt（下个 tick 不再注入）
  local dir="$1" f now cands
  now="$(date -Iseconds)"
  cands="$(pi_renew_candidates "$dir")" || return 0
  while IFS= read -r f; do
    [ -f "$f" ] || continue
    pi_renew_match "$dir" "$f" || continue
    jq --arg t "$now" '.renewFallbackAt=$t' "$f" >"$f.tmp.$$" 2>/dev/null && mv -f "$f.tmp.$$" "$f" || rm -f "$f.tmp.$$"
  done <<<"$cands"
  return 0
}

# 第二支兜底：pid 还在（换会话失败/交接被拒/swap 卡住），扩展却已经把本轮当成「交完棒」撤了计时器、
# 扣了信箱、撤了 idle ⇒ 没人再叫醒它。这里递一条 nudge（不是新拉会话）：要么重试 handoff，要么收工。
# 只做一次（renewNudgeAt），之后交给人/下一个 tick 的判断，不刷屏。
# 投递失败（无 mailbox-send / 名册无在线会话）同样打标记 renewNudgeFailAt，交给 pi_renew_match 的
# stall 支退避：一个 stall 窗口内不重试 ⇒ 日志/告警只在首次失败与成功时各一条，不每 tick 刷屏。
pi_renew_stall_nudge() { # <目录>；0 = 递了 nudge 并打了 renewNudgeAt
  local dir="$1" f found="" pid stall cands
  command -v jq >/dev/null || return 1
  cands="$(pi_renew_candidates "$dir")" || return 1
  while IFS= read -r f; do
    [ -f "$f" ] || continue
    if pi_renew_match "$dir" "$f" stall; then found="$f"; break; fi
  done <<<"$cands"
  [ -n "$found" ] || return 1
  pid="$(jq -r '.pid // empty' "$found")"
  stall="${PI_AUTO_RENEW_STALL_MIN:-10}"
  case "$stall" in ''|*[!0-9]*) stall=10 ;; esac
  if ! pi_mailbox_send "$dir" "【pi-auto 交棒没发生】本会话（pid $pid）宣布了「本批干完 → 交棒」，但状态已经 $stall 分钟没推进：/handoff-new 很可能被拒或被取消，而这一轮的计时器/信箱/idle 已经撤了 —— 没有人会再叫醒它。如果你正在跑一条 >10 分钟的长命令/大构建，忽略本条；要收工用 auto_switch({action:\"off\", note:\"交棒没发生，先收工\"})。否则请二选一：重试 auto_switch({action:\"handoff\", done, todo})（无人值守会话先确认 pi-subagents patch 已打，否则会卡在没有超时的 select），或者直接收工。别静默停在这里。"; then
    jq --arg t "$(date -Iseconds)" '.renewNudgeFailAt=$t' "$found" >"$found.tmp.$$" 2>/dev/null \
      && mv -f "$found.tmp.$$" "$found" || rm -f "$found.tmp.$$"
    pi_log "交棒停滞：$dir（pid $pid 已 $stall 分钟没推进）nudge 没递出去 ⇒ ${stall} 分钟内不重试"
    return 1
  fi
  jq --arg t "$(date -Iseconds)" '.renewNudgeAt=$t' "$found" >"$found.tmp.$$" 2>/dev/null \
    && mv -f "$found.tmp.$$" "$found" || rm -f "$found.tmp.$$"
  pi_log "交棒停滞：$dir（pid $pid 已 $stall 分钟没推进）⇒ 已递 nudge 让其重试/收工"
  pi_alert NOTE "交棒停滞：$dir pid $pid 宣布交棒后状态停住 $stall 分钟，已递 nudge"
  return 0
}

# ---- session id：每次真正新起一份就换新（崩溃续接不换）--------------------
pi_sid_path() { printf '%s/sid.%s' "$PI_AUTO_STATE_DIR" "$1"; }

pi_sid_new() { # <会话>；输出新 id 并落盘
  local s="$1" prev sid
  prev="$(pi_sid_current "$s")"
  sid="${s}-$(date +%Y%m%d-%H%M%S)"
  [ "$sid" = "$prev" ] && sid="${sid}-$$"
  [ -n "$prev" ] && pi_state_set "$s" sidPrev "$prev"
  pi_state_set "$s" sid "$sid"
  printf '%s' "$sid"
}

pi_sid_current() {
  local s="$1" sid
  sid="$(pi_state_get "$s" sid)"
  [ -n "$sid" ] || sid="$(head -1 "$(pi_sid_path "$s")" 2>/dev/null || true)"
  [ -n "$sid" ] || sid="${s}-$(date +%Y%m%d)"
  printf '%s' "$sid"
}

# ---- 收工标记：retired/<slug>.json {date,reason} --------------------------
# 由扩展在 auto_switch off / 正常退出时写，由本库读；服务据此当天不再拉起。
pi_retired_file() { printf '%s/%s.json' "$PI_AUTO_RETIRED_DIR" "$(pi_slug_for "$1")"; }

# 「这份工单」的指纹 = sha1(projects[].prompt + "\n" + 作用域命中的 today.prompt)。
# 与 extensions/pi-auto.ts:jobFingerprint 同口径。收工标记记的是**哪个工单收的工**：
# 需求/今日补充一变，指纹就变 ⇒ 同一目录当天还能被重新拉起（2026-12-05 用户口径：
# agent 关掉的是**本会话**，不是「这个目录今天不许再动」）。
pi_plan_project_prompt() { # <目录>
  local dir="${1:-}"
  pi_plan_has || return 0
  jq -r --arg home "$HOME" --arg d "$dir" '
    [ .projects[]? | select((.dir // "") != "")
      | (.dir as $x | (if ($x | startswith("~")) then ($home + ($x | sub("^~"; ""))) else $x end)) as $abs
      | select($abs == $d) | (.prompt // "") ] | (first // "")' "$PI_AUTO_PLAN_FILE" 2>/dev/null | head -1
}

pi_job_fingerprint() { # <目录>
  local dir prompt today
  dir="$(realpath -m -- "${1:-$PWD}" 2>/dev/null || printf '%s' "${1:-$PWD}")"
  prompt="$(pi_plan_project_prompt "$dir")"
  today="$(pi_plan_today_for "$dir")"
  pi_plan_hash "$prompt
$today"
}

pi_retired_today() { # <目录>；返回 0 = 这份工单今天已收工
  local f dir d ph
  dir="$(realpath -m -- "${1:-$PWD}" 2>/dev/null || printf '%s' "${1:-$PWD}")"
  f="$(pi_retired_file "$dir")"
  [ -f "$f" ] || return 1
  d="$(jq -r '.date // empty' "$f" 2>/dev/null)"
  [ "$d" = "$(pi_today)" ] || return 1
  ph="$(jq -r '.promptHash // empty' "$f" 2>/dev/null)"
  [ -n "$ph" ] || return 0   # legacy（升级前的收工标记）按已收工处理，避免被当成新活
  [ "$ph" = "$(pi_job_fingerprint "$dir")" ] && return 0
  pi_log "收工标记已过期（工单指纹变了）：$dir ⇒ 视为未收工，可重新拉起"
  return 1
}

pi_retired_set() { # <目录> <原因>
  local f tmp
  f="$(pi_retired_file "$1")"
  tmp="$f.tmp.$$"
  jq -n --arg d "$(pi_today)" --arg r "${2:-}" '{date:$d,reason:$r}' >"$tmp" && mv -f "$tmp" "$f"
}

pi_retired_clear() { rm -f "$(pi_retired_file "$1")"; }

# ---- 计划文件 plan.json ----------------------------------------------------
# {
#   "version": 2,
#   "today": { "date": "2026-12-05", "dir": "/abs/dir", "prompt": "今天的补充",
#              "hash": "…", "deliveredTo": ["slug"] },
#   "projects": [ { "dir": "~/repo", "enabled": true, "prompt": "长期自动化需求",
#                   "until": "", "oneoff": false, "schedRevive": false } ],
#   "schedules": [ { "id": "sch-20261205-1a2b3c", "dir": "/abs/dir", "mode": "once|recurring",
#                    "at": "2026-12-06T07:40:00+08:00", "atEpoch": 1767…, "time": null,
#                    "prompt": "预约任务", "enabled": true, "createdAt": "ISO",
#                    "firedAt": null, "lastFiredDay": null, "createdBy": "agent|cli" } ]
# }
#
# 两种 prompt 的生命周期必须分开：
#   长期（projects[].prompt，以及 mode=recurring 的 schedules[].prompt）—— 不改就不变；
#   一次性（mode=once 的 schedules[].prompt、today.prompt）—— 投递/触发即消费，随后自动清理。
#
# today.prompt 只在当天有效；跨天由 pi_plan_tick 清空。hash 变化 ⇒ deliveredTo 重置，重新投递一次。
# today.dir 是「作用域」：空 = 广播给所有 enabled 项目；非空 = 只投给这一目录（2026-12-05 前的实现
#   没有它，单个项目的简报会被当成全局补充投进所有会话 —— 别再用 today.prompt 做跨项目广播之外的事）。
#   hash 覆盖 prompt+dir，改作用域同样触发重新投递。
# schedules：mode=once 到点触发一次即删除（消费即清理）；mode=recurring 每天 time 触发一次，
#   prompt 长期保留。触发时把 dir 临时放进 projects（until=今天，一次性条目 oneoff=true，
#   到期由 tick 删除），当天崩溃仍由服务续接。
#
# 并发：daemon/CLI 与 extensions/pi-auto.ts 都会写 plan.json ⇒ 统一用同目录 <plan>.lockdir
# （mkdir 原子性 + pid 判活；TS 侧同构），写入一律临时文件 + rename。
pi_plan_has() { [ -r "$PI_AUTO_PLAN_FILE" ] && command -v jq >/dev/null; }
pi_plan_hash() { printf '%s' "$1" | sha1sum | cut -d' ' -f1; }

pi_plan_lock() {
  local d="$PI_AUTO_PLAN_FILE.lockdir" owner i=0
  mkdir -p "$(dirname -- "$PI_AUTO_PLAN_FILE")" 2>/dev/null
  while ! mkdir "$d" 2>/dev/null; do
    owner="$(cat "$d/pid" 2>/dev/null)"
    if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then rm -rf "$d"; continue; fi
    i=$((i + 1))
    # 100 × 50ms = 5s；超时按陈锁抢过来，避免一次崩溃把 plan.json 永久锁死
    if [ "$i" -ge 100 ]; then rm -rf "$d"; continue; fi
    sleep 0.05
  done
  printf '%s' "$$" >"$d/pid" 2>/dev/null || true
}

pi_plan_unlock() { rm -rf "$PI_AUTO_PLAN_FILE.lockdir" 2>/dev/null || true; }

pi_plan_apply() { # <jq 参数…>；锁内改 plan.json，失败不落盘
  local tmp rc
  pi_plan_has || return 1
  tmp="$PI_AUTO_PLAN_FILE.tmp.$$"
  pi_plan_lock
  if jq "$@" "$PI_AUTO_PLAN_FILE" >"$tmp" 2>/dev/null; then
    mv -f "$tmp" "$PI_AUTO_PLAN_FILE"; rc=0
  else
    rm -f "$tmp"; rc=1
  fi
  pi_plan_unlock
  return "$rc"
}

pi_plan_migrate() {
  [ -e "$PI_AUTO_PLAN_FILE" ] && return 0
  mkdir -p "$(dirname "$PI_AUTO_PLAN_FILE")"
  local items="" first=1 en dir req
  while IFS=$'\t' read -r en dir req; do
    [ "$en" = "1" ] || continue
    [ "$first" = "1" ] || items+=","
    first=0
    items+=$(printf '{"dir":%s,"enabled":true,"prompt":%s}' \
      "$(printf '%s' "$dir" | jq -Rs .)" "$(printf '%s' "$req" | jq -Rs .)")
  done < <(pi_projects_list_legacy)
  printf '{\n  "version": 2,\n  "today": {"date":"","prompt":"","hash":"","deliveredTo":[]},\n  "projects": [%s],\n  "schedules": []\n}\n' "$items" >"$PI_AUTO_PLAN_FILE"
  pi_log "plan.json 已生成（来源 projects.conf）"
}

# 每次 tick：跨天清空 today、归一 schedules 数组、清掉过期的临时 projects 条目、
# 并让 today.hash 与 today.prompt 一致（prompt 被手改就重置 deliveredTo）
pi_plan_tick() {
  pi_plan_has || return 0
  local today d p s h need
  today="$(pi_today)"
  d="$(jq -r '.today.date // ""' "$PI_AUTO_PLAN_FILE" 2>/dev/null)"
  p="$(jq -r '.today.prompt // ""' "$PI_AUTO_PLAN_FILE" 2>/dev/null)"
  s="$(jq -r '.today.dir // ""' "$PI_AUTO_PLAN_FILE" 2>/dev/null)"
  h="$(pi_plan_today_hash "$p" "$s")"
  need="$(jq -r --arg today "$today" --arg h "$h" '
    [ ((.version // 0) < 2),
      ((.schedules | type) != "array"),
      ([.projects[]? | select(((.until // "") != "") and (.until < $today))] | length > 0),
      (((.today.prompt // "") != "") and ((.today.date // "") != $today)),
      (((.today.prompt // "") != "") and ((.today.hash // "") != $h))
    ] | any' "$PI_AUTO_PLAN_FILE" 2>/dev/null)"
  [ "$need" = "true" ] || return 0
  if [ -n "$d" ] && [ "$d" != "$today" ]; then
    pi_log "plan.json：${d} 的当日提示词已清空（一次性 prompt 消费完毕）"
  fi
  pi_plan_apply --arg today "$today" --arg h "$h" '
    .version = 2
    | .schedules //= []
    | .projects = ((.projects // []) | map(
        if ((.until // "") != "" and (.until < $today)) then
          if (.oneoff // false) then empty
          elif (.schedRevive // false) then .enabled = false | del(.until) | del(.schedRevive)
          else .enabled = false | del(.until) end
        else . end))
    | if (((.today.date // "") != "") and ((.today.date // "") != $today))
      then .today = {date:"", dir:"", prompt:"", hash:"", deliveredTo:[]}
      elif (((.today.prompt // "") != "") and ((.today.hash // "") != $h))
      then .today.date = $today | .today.hash = $h | .today.deliveredTo = []
      elif (((.today.prompt // "") != "") and ((.today.date // "") == ""))
      then .today.date = $today
      else . end'
}

# ---- 预约（schedules）------------------------------------------------------
# once：到点触发一次；触发后条目被删除（prompt 消费即清理）。
# recurring：每天 time（本地 HH:MM）触发一次；prompt 长期保留，不改就不变。
pi_plan_sched_list() { # id<TAB>mode<TAB>启用<TAB>时点<TAB>目录<TAB>prompt
  pi_plan_has || return 0
  jq -r '(.schedules // [])[]
    | [ .id, (.mode // "once"),
        (if (.missedAt // "") != "" then "错过" elif (.enabled != false) then "on" else "off" end),
        (if (.mode // "once") == "recurring" then ("每天 " + (.time // "?")) else (.at // "") end),
        (.dir // ""), ((.prompt // "") | gsub("[\n\t]"; " ")) ] | @tsv' \
    "$PI_AUTO_PLAN_FILE" 2>/dev/null
}

# 到点判据（once / recurring 共用一份，due 与 overdue 只差最后那一截比较）：
#   due     = 该触发了，而且迟到没超过 slack（真正该跑）
#   overdue = 该触发过，但迟到超过 slack（算错过：不跑，标记 + 告警）
# 迟到按本地「分钟数」算，不依赖 jq 的时区函数。
_pi_sched_filter() { # <due|overdue>；输出 id<TAB>mode<TAB>dir<TAB>prompt
  pi_plan_has || return 0
  local want="$1"
  jq -r --argjson now "$(date +%s)" --arg hm "$(date +%H:%M)" --arg today "$(pi_today)" \
    --argjson slack "$PI_AUTO_SCHED_SLACK_MIN" --arg want "$want" '
    def mins(h): (h | split(":") | ((.[0] | tonumber) * 60) + (.[1] | tonumber));
    (mins($hm)) as $nowmin
    | (.schedules // [])[]
    | select(.enabled != false)
    | (if (.mode // "once") == "recurring"
       then (((.lastFiredDay // "") != $today) and ($nowmin >= mins(.time // "99:99")))
       else (((.firedAt // "") == "") and ((.atEpoch // 0) <= $now)) end) as $due
    | (if (.mode // "once") == "recurring"
       then ($nowmin - mins(.time // "99:99"))
       else (((($now - (.atEpoch // 0)) / 60) | floor)) end) as $late
    | select($due and (if $want == "due" then ($late >= 0 and $late <= $slack) else ($late > $slack) end))
    | [ .id, (.mode // "once"), (.dir // ""), (.prompt // "") ] | @tsv' \
    "$PI_AUTO_PLAN_FILE" 2>/dev/null
}

pi_plan_sched_due() { _pi_sched_filter due; }

pi_plan_sched_overdue() { _pi_sched_filter overdue; }

# 晚到多少分钟（给投递文案用；算不出来就 0）
pi_plan_sched_late() { # <id>
  pi_plan_has || { echo 0; return 0; }
  jq -r --argjson now "$(date +%s)" --arg hm "$(date +%H:%M)" --arg id "$1" '
    def mins(h): (h | split(":") | ((.[0] | tonumber) * 60) + (.[1] | tonumber));
    (mins($hm)) as $nowmin
    | (.schedules // [])[] | select(.id == $id)
    | (if (.mode // "once") == "recurring"
       then ($nowmin - mins(.time // "00:00"))
       else (((($now - (.atEpoch // 0)) / 60) | floor)) end)
    | if . < 0 then 0 else . end' "$PI_AUTO_PLAN_FILE" 2>/dev/null | head -1
}

# 预约的时点说法（投递文案用）：recurring = 「每天 07:40」，once = 「2026-12-06 07:40」（去掉秒/时区）
pi_plan_sched_when() { # <id>
  pi_plan_has || return 0
  jq -r --arg id "$1" '(.schedules // [])[] | select(.id == $id)
    | if (.mode // "once") == "recurring" then ("每天 " + (.time // "?"))
      else ((.at // "") | sub(":00[^0-9]*[+-][0-9:]+$"; "")) end' "$PI_AUTO_PLAN_FILE" 2>/dev/null | head -1
}

# 预约投递件的「时间语义」前缀（纯函数，可离线自测）：
# 【pi-auto 预约】2026-12-06 07:41 触发：每天 07:40 的预约（晚到 1 分钟，recurring）。以下是这次预约要干的活：
# 为什么：没有它，被拉起的会话只看到一句无头无尾的任务，不知道自己是被预约叫醒的（2026-12-05 反馈）。
pi_plan_sched_prefix() { # <id> <mode>；输出带结尾换行的一行
  local id="$1" mode="${2:-once}" late when timenote
  late="$(pi_plan_sched_late "$id")"; late="${late:-0}"
  when="$(pi_plan_sched_when "$id")"
  if [ "$late" -le 1 ]; then timenote="准点"; else timenote="晚到 ${late} 分钟"; fi
  printf '【pi-auto 预约】%s 触发：%s 的预约（%s，%s）。以下是这次预约要干的活：\n' \
    "$(pi_today) $(date +%H:%M)" "$when" "$timenote" "$mode"
}

pi_plan_sched_mark_missed() { # <id>；once=停用并留条目（人能看到「错过」），recurring=只记当天已过
  local id="$1"
  pi_plan_apply --arg id "$id" --arg now "$(date --iso-8601=seconds)" --arg today "$(pi_today)" '
    .schedules = ((.schedules // []) | map(
      if .id != $id then .
      elif (.mode // "once") == "recurring" then .lastFiredDay = $today | .missedAt = $now
      else .enabled = false | .missedAt = $now end))'
}

pi_plan_sched_mark_fired() { # <id>；once=消费即删除，recurring=只记当天已触发
  local id="$1"
  pi_plan_apply --arg id "$id" --arg now "$(date --iso-8601=seconds)" --arg today "$(pi_today)" '
    .schedules = ((.schedules // []) | map(
      if .id != $id then .
      elif (.mode // "once") == "recurring" then .firedAt = $now | .lastFiredDay = $today
      else empty end))'
}

pi_plan_sched_add() { # <once|recurring> <atISO> <atEpoch> <time|-> <dir> <prompt> [id]
  local mode="$1" at="$2" epoch="$3" time="$4" dir="$5" prompt="$6" id="${7:-}"
  pi_plan_has || return 1
  [ -n "$id" ] || id="sch-$(date +%Y%m%d)-$(printf '%s' "$dir$prompt$$" | sha1sum | cut -c1-6)"
  pi_plan_apply --arg id "$id" --arg mode "$mode" --arg at "$at" --argjson epoch "$epoch" \
    --arg time "$time" --arg dir "$dir" --arg prompt "$prompt" \
    --arg now "$(date --iso-8601=seconds)" '
    .version = 2
    | .schedules = ((.schedules // []) + [{
        id:$id, dir:$dir, mode:$mode, prompt:$prompt, enabled:true,
        at:$at, atEpoch:$epoch,
        time:(if $time == "-" then null else $time end),
        createdAt:$now, firedAt:null, lastFiredDay:null, createdBy:"cli" }])' || return 1
  printf '%s' "$id"
}

pi_plan_sched_rm() { # <id>|--all
  local id="$1"
  if [ "$id" = "--all" ]; then
    pi_plan_apply '.schedules = []'
  else
    pi_plan_apply --arg id "$id" '.schedules = ((.schedules // []) | map(select(.id != $id)))'
  fi
}

pi_plan_sched_set_enabled() { # <id> <0|1>
  local id="$1" on="$2"
  # on 时清掉「错过」；已过去的一次性条目重新起算（否则一开就又错过）
  pi_plan_apply --arg id "$id" --argjson on "$on" --argjson now "$(date +%s)" --arg nowiso "$(date --iso-8601=seconds)" '
    .schedules = ((.schedules // []) | map(
      if .id != $id then .
      elif $on != 1 then .enabled = false
      else .enabled = true | del(.missedAt)
        | (if (.mode // "once") == "once" and ((.atEpoch // 0) <= $now)
           then .atEpoch = $now | .at = $nowiso | .firedAt = null | .lastFiredDay = null
           else . end)
      end))'
}

# 预约触发：保证该目录今天在 enabled 里——缺条目就加一条到期自删的临时条目；
# 有长期条目但被关掉的，今天打开、跨天自动关回（schedRevive）。
pi_plan_project_touch() { # <目录>
  local dir="$1" today
  today="$(pi_today)"
  pi_plan_apply --arg dir "$dir" --arg today "$today" '
    .projects = ((.projects // []) as $p
      | if ([$p[] | select(.dir == $dir)] | length) > 0 then
          $p | map(
            if .dir != $dir then .
            elif (.enabled // false) then .
            else .enabled = true | .until = $today | .schedRevive = true | del(.oneoff) end)
        else
          $p + [{dir:$dir, enabled:true, prompt:"", until:$today, oneoff:true}]
        end)'
}


pi_plan_today_prompt() {
  pi_plan_has || return 0
  local d
  d="$(jq -r '.today.date // ""' "$PI_AUTO_PLAN_FILE" 2>/dev/null)"
  [ "$d" = "$(pi_today)" ] || return 0
  jq -r '.today.prompt // ""' "$PI_AUTO_PLAN_FILE" 2>/dev/null
}

pi_plan_today_scope() { # 今日补充的作用域目录；空 = 广播
  pi_plan_has || return 0
  jq -r '.today.dir // ""' "$PI_AUTO_PLAN_FILE" 2>/dev/null
}

pi_plan_today_hash() { # <prompt> [作用域目录]；hash 必须与投递口径一致（含 dir）
  # 直接管道给 sha1sum，不要用 $(...)：命令替换会剥掉结尾换行，作用域为空时
  # 「prompt\n」会变成「prompt」⇒ 与 extensions/pi-auto.ts:todayHash 不一致，
  # tick 每次重算都判脏、把 deliveredTo 重置、同一份广播补充被反复投递（2026-12-05 审计）。
  printf '%s\n%s' "${1:-}" "${2:-}" | sha1sum | cut -d' ' -f1
}

pi_plan_today_for() { # <目录> → 只有作用域为空或等于该目录时才输出今日补充
  local dir="${1:-}" scope
  scope="$(pi_plan_today_scope)"
  if [ -n "$scope" ] && [ "$(pi_slug_for "$scope")" != "$(pi_slug_for "$dir")" ]; then
    return 0
  fi
  pi_plan_today_prompt
}

pi_plan_delivered() { # <目录>；返回 0 = 今天的补充已投递
  pi_plan_has || return 1
  local slug; slug="$(pi_slug_for "$1")"
  [ "$(jq -r --arg s "$slug" '[.today.deliveredTo[]?] | index($s) != null' "$PI_AUTO_PLAN_FILE" 2>/dev/null)" = "true" ]
}

pi_plan_mark_delivered() { # <目录>
  pi_plan_has || return 0
  local slug tmp; slug="$(pi_slug_for "$1")"
  tmp="$PI_AUTO_PLAN_FILE.tmp.$$"
  jq --arg s "$slug" '.today.deliveredTo = ((.today.deliveredTo // []) + [$s] | unique)' \
    "$PI_AUTO_PLAN_FILE" >"$tmp" && mv "$tmp" "$PI_AUTO_PLAN_FILE"
}

# ---- 项目清单 --------------------------------------------------------------
pi_projects_list_legacy() { # [文件] → enabled<TAB>目录<TAB>需求
  local f="${1:-$PI_AUTO_PROJECTS_FILE}" line en dir req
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

pi_projects_list() { # 输出 enabled<TAB>目录<TAB>需求（plan.json 优先；过期 until 视为关）
  pi_plan_has || { pi_projects_list_legacy; return $?; }
  jq -r --arg today "$(pi_today)" '
    .projects[]?
    | select((.dir // "") != "")
    | [ (if ((.enabled // false) and (((.until // "") == "") or (.until >= $today))) then "1" else "0" end), (.dir // ""), (.prompt // "") ]
    | @tsv' "$PI_AUTO_PLAN_FILE" 2>/dev/null \
    | while IFS=$'\t' read -r en dir req; do
        case "$dir" in "~"/*) dir="$HOME/${dir#\~/}" ;; "~") dir="$HOME" ;; esac
        printf '%s\t%s\t%s\n' "$en" "$dir" "$req"
      done
}

pi_projects_enabled() { pi_projects_list | awk -F'\t' '$1=="1"' | awk -F'\t' '!seen[$2]++'; }

# ---- 首条指令 --------------------------------------------------------------
pi_prompt_build() { # <项目需求> [今日补充]
  local req="${1:-}" today="${2:-}" p
  p="$(cat "$PI_AUTO_HOME/prompt.md")"
  [ -n "$req" ] && p+=$'\n\n【需求】'"$req"
  [ -n "$today" ] && p+=$'\n\n【今日补充】'"$today"
  printf '%s' "$p"
}

# ---- 消息：唯一通道是 pi-mailbox（不在这里实现注入）-----------------------
pi_mailbox_send() { # <目录> <消息>；0 = 至少投给一个在线会话
  local dir="$1" msg="$2" bin="${PI_AUTO_MAILBOX_SEND:-$HOME/.pi/agent/bin/mailbox-send}" out
  [ -x "$bin" ] || { pi_alert ALERT "mailbox-send 不存在（$bin）"; return 1; }
  out="$(MAILBOX_FROM="pi-auto" timeout -k 5 20 "$bin" -C "$dir" --include-boot "$msg" 2>&1)" || {
    pi_alert ALERT "mailbox 投递失败（$dir）：$out"; return 1; }
  printf '%s\n' "$out" | grep -q '^\[mailbox\] →' || {
    pi_alert NOTE "mailbox 名册没有 $dir 的在线会话：$out"; return 1; }
  printf '[%s] MSG %s ← %s\n' "$(date '+%F %T')" "$dir" "$(printf '%s' "$msg" | head -c 160)" | tee -a "$PI_AUTO_ALERTS"
}

# ---- 拉起互斥：daemon tick 与人工 `pi-auto sync` 可能同时判「没有活会话」----
# 双检锁：先不加锁查一次活会话（快路径，绝大多数 tick 走这里），确实要拉起时才拿锁再查一次。
# 没有它时两次 sync 会同时进 pi_tmux_up：撞名的那次 rc!=0 报一堆 ALERT，respawn-pane -k 甚至会
# 杀掉刚起的新 pane。
# 锁占固定 fd 9，且 `pi_tmux_up` 起 tmux 时用 `9>&-` 把它关掉：tmux server 是常驻进程，
# 若继承这个 fd，拉起方一旦在 spawn 后暴毙，锁就会被共享的 open file description 永久占住
# （之后每次 -n 都失败 ⇒ 静默不再拉起）。
PI_AUTO_LOCK_FD=""
pi_launch_lock_acquire() { # <目录>；0 = 拿到锁（或本来就持有），1 = 别人正在拉起
  local f
  [ -n "$PI_AUTO_LOCK_FD" ] && return 0
  mkdir -p "$PI_AUTO_STATE_DIR/.locks" 2>/dev/null || return 0
  f="$PI_AUTO_STATE_DIR/.locks/launch-$(pi_slug_for "$1").lock"
  # 注意：`exec` 不带命令时重定向会**落在当前 shell**上，`exec 9>"$f" 2>/dev/null` 会把整个进程的
  # stderr 永久接到 /dev/null（之后 fail()/报错全部静默，测试只剩 rc=1 没有原因）。用命令组限定作用域。
  { exec 9>"$f"; } 2>/dev/null || return 0
  if ! flock -n 9; then
    exec 9>&-
    return 1
  fi
  PI_AUTO_LOCK_FD="9"
  return 0
}
pi_launch_lock_release() {
  [ -n "$PI_AUTO_LOCK_FD" ] || return 0
  flock -u 9 2>/dev/null || true
  exec 9>&-
  PI_AUTO_LOCK_FD=""
}

# ---- 拉起会话（唯一实现）--------------------------------------------------
pi_tmux_up() { # <会话> <目录> <首条消息>；调用方可能持有拉起锁（fd 9）⇒ 不传给 tmux
  local s="$1" dir="$2" msg="$3" rc=0
  if [ -n "${PI_AUTO_LOCK_FD:-}" ]; then
    _pi_tmux_spawn "$s" "$dir" "$msg" 9>&- || rc=$?
  else
    _pi_tmux_spawn "$s" "$dir" "$msg" || rc=$?
  fi
  [ "$rc" -eq 0 ] || return "$rc"
  tmux pipe-pane -t "$s:" "exec '$PI_AUTO_HOME/ansi-strip' >> '$PI_AUTO_LOG_DIR/$s.log'"
  pi_state_init "$s" "$dir" "$PI_AUTO_TAG"
  return 0
}

_pi_tmux_spawn() { # <会话> <目录> <首条消息>
  local s="$1" dir="$2" msg="$3"
  if tmux has-session -t "$s" 2>/dev/null; then
    tmux respawn-pane -k -t "$s:" -c "$dir" -- "$PI_AUTO_HOME/agent-wrapper.sh" --approve --name "$s" "$msg"
    return $?
  fi
  tmux new-session -d -s "$s" -c "$dir" -- "$PI_AUTO_HOME/agent-wrapper.sh" --approve --name "$s" "$msg" || return $?
  tmux set-option -t "$s" history-limit 50000
  tmux set-option -w -t "$s:" remain-on-exit on
  tmux set-option -t "$s" destroy-unattached off
  return 0
}

# ---- PATH / TMPDIR / node --------------------------------------------------
pi_apply_runtime() {
  export PATH="$HOME/.pi/agent/bin:$HOME/.local/bin:$HOME/bin:$PATH"
  export WEBSEARCH_KEYRING=0
  [ -r "$HOME/.config/pi-auto/tokens.env" ] && { set -a; . "$HOME/.config/pi-auto/tokens.env"; set +a; }
  export TMPDIR="${TMPDIR:-$HOME/.cache/pi-tmp}"
  mkdir -p "$TMPDIR" 2>/dev/null
  command -v node >/dev/null 2>&1 && return 0
  if [ -x "$HOME/.local/share/pi-node/current/bin/node" ]; then
    export PATH="$HOME/.local/share/pi-node/current/bin:$PATH"; return 0
  fi
  local fnm="$HOME/.local/share/fnm" nv
  nv="$(ls -1v "$fnm/node-versions" 2>/dev/null | tail -n 1)"
  [ -n "$nv" ] && [ -x "$fnm/node-versions/$nv/installation/bin/node" ] && {
    export PATH="$fnm/node-versions/$nv/installation/bin:$PATH"; return 0; }
  return 1
}

# ---- 代理（探测实现仍在 ~/bin/lib-proxy.sh，单向依赖）---------------------
if [ -r "$HOME/bin/lib-proxy.sh" ]; then
  # shellcheck source=/dev/null
  . "$HOME/bin/lib-proxy.sh"
  # shellcheck disable=SC2034  # lib-proxy.sh 读 PROXY_PORTS
  [ "${PI_AUTO_PROXY_PORTS:-7890 7897}" = "7890 7897" ] && PROXY_PORTS="$PI_AUTO_PROXY_PORTS"
  pi_detect_proxy_port() { proxy_detect_port; }
else
  pi_detect_proxy_port() { pi_alert ALERT "缺 ~/bin/lib-proxy.sh：代理探测不可用"; return 1; }
fi

pi_clear_proxy() {
  unset http_proxy https_proxy all_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY
  export no_proxy="$PI_AUTO_NO_PROXY" NO_PROXY="$PI_AUTO_NO_PROXY"
}

pi_apply_proxy() {
  local port url
  export no_proxy="$PI_AUTO_NO_PROXY" NO_PROXY="$PI_AUTO_NO_PROXY"
  if port="$(pi_detect_proxy_port)"; then
    url="http://127.0.0.1:${port}"
    if proxy_probe "$port"; then
      export http_proxy="$url" https_proxy="$url" all_proxy="$url"
      export HTTP_PROXY="$url" HTTPS_PROXY="$url" ALL_PROXY="$url"
      return 0
    fi
    pi_log "网络：${url} 在监听但探针不通，按直连处理"
  fi
  pi_clear_proxy
  return 1
}

# ---- 模型网关 --------------------------------------------------------------
pi_gateway_kick() {
  [ -x "$HOME/litellm/watchdog.sh" ] && timeout -k 5 60 "$HOME/litellm/watchdog.sh" >/dev/null 2>&1
  return 0
}

pi_gateway_healthy() {
  curl -s --noproxy '*' -m 3 -o /dev/null -w '%{http_code}' \
    http://127.0.0.1:4000/health/liveliness 2>/dev/null | grep -q '^200$'
}

# ---- 同目录的 pi 分类 ------------------------------------------------------
pi_pi_dir_scan() { # <目录> managed|user；0 = 存在该类 pi
  local dir="$1" want="$2" pid c found
  for pid in $(pgrep -x pi 2>/dev/null); do
    c="$(readlink "/proc/$pid/cwd" 2>/dev/null)" || continue
    [ "$c" = "$dir" ] || continue
    found=0
    tr '\0' '\n' <"/proc/$pid/environ" 2>/dev/null \
      | grep -qE '^PI_(AUTO_SESSION_ID|BOOT_SESSION_ID|RUN_DIR|GUARD_DIR)=' && found=1
    if [ "$want" = managed ]; then [ "$found" = 1 ] && return 0
    else [ "$found" = 0 ] && return 0; fi
  done
  return 1
}

pi_user_pi_in_dir() { pi_pi_dir_scan "$1" user; }
pi_managed_pi_in_dir() { pi_pi_dir_scan "$1" managed; }

# ---- 夜间提醒（只提醒 agent 收盘；不写 retired、不杀会话、不当门禁）-------
# 每个 enabled 目录每天最多一条；到点前不动作；已收工/没有托管会话/投递失败的都不记 marker（下 tick 重试）。
# 默认 23:30；`PI_AUTO_NIGHT_REMIND=`（空）/0/off 关掉。
pi_night_remind() {
  local at="${PI_AUTO_NIGHT_REMIND-23:30}" hm day en dir req marker sent=0
  case "$at" in ""|0|off|no|false) return 0 ;; esac
  hm="$(date +%H:%M)"
  [ "$hm" \< "$at" ] && return 0
  day="$(pi_today)"
  mkdir -p "$PI_AUTO_STATE_DIR/night" 2>/dev/null || return 0
  while IFS=$'\t' read -r en dir req; do
    [ "$en" = "1" ] || continue
    [ -d "$dir" ] || continue
    marker="$PI_AUTO_STATE_DIR/night/$(pi_slug_for "$dir").$day"
    [ -e "$marker" ] && continue
    if pi_retired_today "$dir"; then : >"$marker"; continue; fi
    pi_live_session "$dir" >/dev/null 2>&1 || continue
    if pi_mailbox_send "$dir" "【pi-auto 夜间提醒】到 ${hm} 了（阈值 ${at}）：把手上这单收口——写清进度/待办（产物路径+关键数字），确认没有还在跑的前台命令，然后 auto_switch({action:\"off\", note:\"夜间收口\"})。本条只是提醒：不替你落盘，也不关会话。"; then
      : >"$marker"
      sent=$((sent+1))
    fi
  done < <(pi_projects_list)
  [ "$sent" -gt 0 ] && pi_log "夜间提醒已投递 $sent 个目录"
  return 0
}

# ---- 会话内计时器（人用入口）--------------------------------------------
# 协议：**不写** timers/<pid>.json（那是会话插件独占的权威列表），只往 req/<pid>/ 丢请求文件，
# 插件 ~3s 内合并（无锁、不抢写）。会话被杀就没人收请求（跨进程用 pi-auto schedule）。
pi_timer_session_pid() { # <目录> → 本目录活着的托管会话 pid（取 updatedAt 最新）
  local dir pid f best="" bestt="" t
  dir="$(realpath -m -- "${1:-$PWD}" 2>/dev/null || printf '%s' "${1:-$PWD}")"
  for f in "$PI_AUTO_AGENT_STATE"/session-*.json; do
    [ -f "$f" ] || continue
    pid="$(jq -r '.pid // empty' "$f" 2>/dev/null)"
    [ -n "$pid" ] || continue
    kill -0 "$pid" 2>/dev/null || continue
    [ "$(jq -r '.cwd // empty' "$f" 2>/dev/null)" = "$dir" ] || continue
    t="$(jq -r '.updatedAt // ""' "$f" 2>/dev/null)"
    if [ -z "$best" ] || [[ "$t" > "$bestt" ]]; then best="$pid"; bestt="$t"; fi
  done
  [ -n "$best" ] || return 1
  printf '%s' "$best"
}

pi_parse_after() { # 25m/90s/2h/150min/25分钟 → 秒（只吃相对时长；绝对时点归 schedule）
  local s n u
  s="$(printf '%s' "${1:-}" | sed 's/^+//' | tr '[:upper:]' '[:lower:]')"
  n="$(printf '%s' "$s" | grep -oE '^[0-9]+' || true)"
  [ -n "$n" ] || return 1
  u="$(printf '%s' "$s" | sed -E 's/^[0-9]+[[:space:]]*//')"
  case "$u" in
    s|sec|secs|second|seconds|秒|秒钟) printf '%s' "$n" ;;
    m|min|mins|minute|minutes|分|分钟) printf '%s' $((n*60)) ;;
    h|hr|hrs|hour|hours|小时|钟头) printf '%s' $((n*3600)) ;;
    d|day|days|天) printf '%s' $((n*86400)) ;;
    *) return 1 ;;
  esac
}

pi_timer_req() { # <pid> <json>；原子丢请求文件
  local pid="$1" json="$2" d f
  d="$PI_AUTO_AGENT_STATE/timers/req/$pid"
  mkdir -p "$d" || return 1
  f="$d/$(date +%s%N)-$$.json"
  printf '%s\n' "$json" >"$f.tmp" && mv "$f.tmp" "$f"
}

pi_timer_list() { # <pid> → id <TAB> 到点 <TAB> 来源 <TAB> 备注
  local f="$PI_AUTO_AGENT_STATE/timers/$1.json"
  [ -f "$f" ] || return 0
  jq -r '.[] | [.id, ((.dueAt/1000|floor|localtime|strftime("%F %T")) // "?"), (.source // "?"), (.note // "")] | @tsv' "$f" 2>/dev/null
}

# ---- 清理 ------------------------------------------------------------------
# ---- 日志轮转（原 scripts/trim-logs.sh；2026-12-06 收进 lib.sh，daemon tick 每天跑一次）----
# 不用 logrotate：日志由 `tmux pipe-pane 'exec ansi-strip >> <log>'` 持有 fd 追加写（O_APPEND），
# rename+create 会把写者留在旧 inode 上；这里用「gzip 快照 → 原地截断」，写者截断后自动从新 EOF 继续。
# 判据：体量 > MAX_MB，或最后修改日不是今天。
#   pi_trim_logs [--dry-run]        直接扫日志目录；LOG_DIR 可只处理一个（测试用）
#   pi_trim_logs_daily              每天最多一次（daemon tick 调）
pi_trim_logs() {
  local dry=0 max_mb="${MAX_MB:-32}" keep_days="${KEEP_DAYS:-14}" dir dirs=() today stamp f size_mb mday dest n=0
  [ "${1:-}" = "--dry-run" ] && dry=1
  # 活动的「今天」比的是文件 mtime（墙钟）⇒ 这里必须用系统日期，不能用 pi_today 的注入值，
  # 否则测试注入 PI_AUTO_TODAY 时所有活动日志都会被判成「非今天」而全轮转。marker 仍走 pi_today。
  today="$(date +%F)"; stamp="$(date +%F_%H%M%S)"
  if [ -n "${LOG_DIR:-}" ]; then dirs=("$LOG_DIR"); else dirs=("$PI_AUTO_LOG_DIR" "$PI_AUTO_STATE_DIR/logs"); fi
  for dir in "${dirs[@]}"; do
    [ -d "$dir" ] || continue
    [ "$dry" = 1 ] || mkdir -p "$dir/archive" 2>/dev/null
    while IFS= read -r -d '' f; do
      size_mb=$(( $(stat -c %s "$f" 2>/dev/null || echo 0) / 1024 / 1024 ))
      mday="$(date -r "$f" +%F 2>/dev/null || echo missing)"
      [ "$size_mb" -lt "$max_mb" ] && [ "$mday" = "$today" ] && continue
      dest="$dir/archive/$(basename "$f" .log)-$stamp.log.gz"
      if [ "$dry" = 1 ]; then
        printf '[dry] %s %sMB last=%s → %s\n' "$f" "$size_mb" "$mday" "$(basename "$dest")"
      else
        gzip -9 -c "$f" >"$dest" 2>/dev/null && : >"$f" && printf '[trim] %s %sMB last=%s → %s\n' "$(basename "$f")" "$size_mb" "$mday" "$(basename "$dest")"
      fi
      n=$((n + 1))
    done < <(find "$dir" -maxdepth 1 -type f -name '*.log' -print0 2>/dev/null)
    [ "$dry" = 1 ] && continue
    find "$dir/archive" -maxdepth 1 -type f \( -name '*.log.gz' -o -name '*.log' \) -mtime +"$keep_days" -delete 2>/dev/null || true
    find "$dir/archive" -maxdepth 1 -type f -name '*.log' -mtime +1 -exec gzip -9 -f {} + 2>/dev/null || true
  done
  printf '[trim] 轮转 %s 个活动日志%s\n' "$n" "$([ "$dry" = 1 ] && echo '（dry-run）')"
  return 0
}

pi_trim_logs_daily() { # 每天最多一次（tick 里调；失败不阻塞 sync）
  local marker="$PI_AUTO_STATE_DIR/.trim-$(pi_today)"
  [ -e "$marker" ] && return 0
  pi_trim_logs >>"$PI_AUTO_LOG_DIR/trim.log" 2>&1 || true
  : >"$marker" 2>/dev/null
  return 0
}

# 单件清理：缺 pid ⇒ 删；活 pid ⇒ 留；死 pid ⇒ 崩溃残留保留 1 天供排查（mtime 超 1440 分钟才删）。
pi_cleanup_session_state() { # <状态文件> <pid|空>
  [ -n "${2:-}" ] || { rm -f "$1"; return 0; }
  kill -0 "$2" 2>/dev/null && return 0
  find "$1" -mmin +1440 -delete 2>/dev/null || true
}

pi_cleanup() {
  local f pid out
  # 一次 jq 拿全量「文件 → pid」（`-r` + input_filename），不再每件 spawn 一个 jq。
  out="$(
    jq -r 'input_filename + "\t" + ((.pid // "") | tostring)' \
      "$PI_AUTO_AGENT_STATE"/session-*.json 2>/dev/null
  )"
  # 前面补一个换行：下面的成员判断靠「\n<文件>\t」定位，否则 session-12 会误命中 session-112
  out=$'\n'"$out"
  while IFS=$'\t' read -r f pid; do
    [ -n "$f" ] || continue
    pi_cleanup_session_state "$f" "$pid"
  done <<<"${out#?}"
  # 坏 JSON 会让上面那一遍提前结束（jq 解析失败即退出且不再续读），没被覆盖到的件逐件兜底：
  # 坏件解析不出 pid ⇒ 按「缺 pid」删掉，与改前逐字相同。
  for f in "$PI_AUTO_AGENT_STATE"/session-*.json; do
    [ -f "$f" ] || continue
    case "$out" in *$'\n'"$f"$'\t'*) continue ;; esac
    pi_cleanup_session_state "$f" "$(jq -r '.pid // empty' "$f" 2>/dev/null)"
  done
  find "$PI_AUTO_RETIRED_DIR" -name '*.json' -mtime +7 -delete 2>/dev/null || true
}
