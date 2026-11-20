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

# 桌面通知：借用 seat0 会话的环境变量，有图形会话才发
# 2026-11-19：优先转调 hw-notify（带「点击弹窗跳转/执行动作」能力，稳定性链路的事实标准）；
#   非硬件类告警只带 open: 动作指向 alerts.log/现场文件。不可用（脚本缺失/无图形会话）降级裸 notify-send。
boot_notify() { # boot_notify <级别> <正文>
  printf '[%s] %s %s\n' "$(date '+%F %T')" "$1" "$2" >>"$BOOT_ALERTS"
  local hw="$HOME/hw-stability/scripts/heal/hw-notify.sh"
  if [ -x "$hw" ]; then
    local sev=normal
    case "$1" in normal|low) sev=normal ;; *) sev=critical ;; esac
    setsid -f bash "$hw" --title "pi-boot-agents" --body "$2" --urgency "$sev" \
      --tag pi-boot-agents --action "open:$BOOT_ALERTS" >/dev/null 2>&1 && return 0
  fi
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
  BOOT_TAG="proj-$slug"
  BOOT_SESSION="boot-$slug"
}

# 记住 会话↔目录（pi-ctl --attach / watchdog 续接 / nudge --all 要反查）
# 按会话名写的版本：watchdog 续接时手上只有会话名，没有 BOOT_* 全局
boot_session_record_named() { # <会话> <目录>
  local s="$1" dir="$2" tag
  if [ "$dir" = "$HOME" ]; then tag=home; else tag="proj-${s#boot-}"; fi
  mkdir -p "$BOOT_STATE_DIR" 2>/dev/null
  printf '%s\n' "$dir" >"$BOOT_STATE_DIR/session.$s.dir"
  printf '%s\n' "$tag" >"$BOOT_STATE_DIR/session.$s.tag"
}

boot_session_record() { boot_session_record_named "$BOOT_SESSION" "$BOOT_DIR"; }

# ---- pi session id：每次"新起一份"就换一个新的 -------------------------------------
# 2026-11-20：以前 id 固定成 <会话>-<YYYYMMDD>，同一天无论重起几次都续上当天最早那份，
# 结果是上下文越滚越大、且期间用户/别处改动它不知道（旧结论过时）。现在：
#   - run.sh 真正新起一份会话 ⇒ boot_sid_new 生成 <会话>-<YYYYMMDD>-<HHMMSS>，落盘 sid.<会话>；
#   - 崩溃续接（watchdog / pi-guard）不换 id，boot_sid_current 读同一个文件续当前这份。
# tmux 会话名（boot-home / boot-<slug>）不变，状态标记/看管逻辑全部照旧。
boot_sid_path() { printf '%s/sid.%s' "$BOOT_STATE_DIR" "$1"; }

boot_sid_new() { # <会话>；输出新 id 并落盘，旧 id 记到 sid-prev.<会话>
  local s="$1" p prev sid
  p="$(boot_sid_path "$s")"
  prev="$(head -1 "$p" 2>/dev/null || true)"
  sid="${s}-$(date +%Y%m%d-%H%M%S)"
  # 同一秒内重起两次不能撞 id（撞了 pi 会续上刚停的那份）
  [ "$sid" = "$prev" ] && sid="${sid}-$$"
  mkdir -p "$BOOT_STATE_DIR" 2>/dev/null
  [ -n "$prev" ] && printf '%s\n' "$prev" >"$BOOT_STATE_DIR/sid-prev.$s"
  printf '%s\n' "$sid" >"$p"
  printf '%s' "$sid"
}

boot_sid_current() { # <会话>；当前这份会话的 id（无记录时回退旧规则，兼容老会话）
  local s="$1" sid
  sid="$(head -1 "$(boot_sid_path "$s")" 2>/dev/null || true)"
  [ -n "$sid" ] || sid="${s}-$(date +%Y%m%d)"
  printf '%s' "$sid"
}

boot_sid_prev() { # <会话>；上一份会话的 id（可能为空）
  head -1 "$BOOT_STATE_DIR/sid-prev.$1" 2>/dev/null || true
}

# 会话的 tag（home / proj-<slug>）：优读记录，没有就按名字推
boot_session_tag_of() { # <会话>
  local t; t="$(head -1 "$BOOT_STATE_DIR/session.$1.tag" 2>/dev/null)"
  if [ -n "$t" ]; then printf '%s' "$t"; else [ "$1" = "boot-home" ] && printf home || printf 'proj-%s' "${1#boot-}"; fi
}

# 会话名 → 目录（无记录返回 1，调用方自行回退）
boot_session_dir_of() {
  local f="$BOOT_STATE_DIR/session.$1.dir"
  [ -s "$f" ] || return 1
  head -1 "$f"
}

# 今天被拉起过、且未被 --done 标记的会话名清单（watchdog / wrapup / nudge --all 用）
# 标记文件 = $BOOT_STATE_DIR/<tag>.<日期>，内容 = 会话名；done 标记 = done.<日期>.<tag>
boot_sessions_today() {
  local today f base tag name
  today="$(date +%F)"
  for f in "$BOOT_STATE_DIR"/*."$today"; do
    [ -f "$f" ] || continue
    base="${f##*/}"; tag="${base%."$today"}"
    # 只认 <tag>.<日期>：done./nightly./session./size./revive./stale./nudge. 一律排除
    case "$tag" in home|proj-*) ;; *) continue ;; esac
    name="$(head -1 "$f" 2>/dev/null)"
    case "$name" in boot-*) ;; *) [ "$tag" = home ] && name="boot-home" || continue ;; esac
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
  : > "$BOOT_STATE_DIR/size.$s"
  return 0
}

# 续接提示语：唯一一份（watchdog 与 pi-guard 共用，别再各写一句）
# 注意：续接续的是**当前这一份**会话（同 sid），不是"今天最早那份"；新起由 run.sh 换 sid。
boot_resume_prompt() {
  printf '%s' '你刚被自动化续接（若上下文是空的，说明这一份是新起的，按 prompt.md 先摸现状）。上下文已恢复。先看当前状态（residual.sh / 日志 / agents.list({scope:"lineage"})），把卡住或已死的重派或自己接手，别重复已完成的活；本轮收尾按 prompt.md「一轮怎么做」第 4 步：还有 local-actionable 的活就 grow_loop({after_seconds}) 排下一轮，只剩人工/审批/环境门就写 stop proof 停机。'
}

# 自动续接的否决判据（watchdog 与 pi-guard 共用）：返回 0 = 不要续接（原因打到 stdout）
boot_revive_blocked() { # <会话> <目录>
  local s="$1" dir="$2" tag done_m
  if [ -n "$dir" ] && ! boot_loop_enabled "$dir"; then
    printf 'loop 开关为关（%s）' "$(boot_loop_state_path "$dir")"; return 0
  fi
  tag="$(boot_session_tag_of "$s")"
  done_m="$BOOT_STATE_DIR/done.$(date +%F).$tag"
  if [ -f "$done_m" ]; then printf '今天已标记收工（%s）' "${done_m##*/}"; return 0; fi
  return 1
}

# ---- PATH / TMPDIR / node ----
# systemd user manager 的 PATH 里没有 fnm 托管的 node，pi 启动器是 #!/usr/bin/env node，
# 缺 node 就是 127 退出；runner/watchdog/wrapper 三者都要过这一关。
boot_apply_runtime() {
  # 带上 ~/.pi/agent/bin：sessfind / pi-sessions-for / pi-fabric-archive 都在这里，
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
  [ "${BOOT_PROXY_PORTS:-7890 7897}" = "7890 7897" ] && PROXY_PORTS="$BOOT_PROXY_PORTS"
  boot_detect_proxy_port() { proxy_detect_port; }
else
boot_detect_proxy_port() {
  local p
  for p in $BOOT_PROXY_PORTS; do
    if ss -ltnH 2>/dev/null | grep -qE "(127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\[::\]):${p}([[:space:]]|$)"; then
      printf '%s' "$p"; return 0
    fi
  done
  return 1
}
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

# 同一目录已有「人手开的」pi（environ 无 PI_BOOT_SESSION_ID/PI_GUARD_DIR）就不抢
boot_pi_in_dir() { # boot_pi_in_dir <目录> [session-id]；返回 0 = 有（只算托管/指定会话的 pi）
  local dir="$1" sid="${2:-}" pid c
  for pid in $(pgrep -x pi 2>/dev/null); do
    c="$(readlink "/proc/$pid/cwd" 2>/dev/null)" || continue
    [ "$c" = "$dir" ] || continue
    if [ -n "$sid" ]; then
      tr '\0' '\n' <"/proc/$pid/environ" 2>/dev/null | grep -qx "PI_BOOT_SESSION_ID=$sid" || continue
      return 0
    fi
    tr '\0' '\n' <"/proc/$pid/environ" 2>/dev/null \
      | grep -qE '^PI_(BOOT_SESSION_ID|GUARD_DIR)=' || return 0
  done
  return 1
}

# 同一目录已有一个「托管」pi（environment 带 PI_BOOT_SESSION_ID / PI_GUARD_DIR）就返回 0；
# 用户手开的交互 pi 不算（新起会话时判断“是否已有托管会话”，与上面“让路给用户”是两个方向）
boot_managed_pi_in_dir() { # <目录>
  local dir="$1" pid c
  for pid in $(pgrep -x pi 2>/dev/null); do
    c="$(readlink "/proc/$pid/cwd" 2>/dev/null)" || continue
    [ "$c" = "$dir" ] || continue
    tr '\0' '\n' <"/proc/$pid/environ" 2>/dev/null \
      | grep -qE '^PI_(BOOT_SESSION_ID|GUARD_DIR)=' && return 0
  done
  return 1
}

# ---- 循环开关（与扩展 ~/.pi/agent/extensions/pi-loop-switch.ts 共用同一个状态文件）----
# 路径规则必须与那支扩展的 statePath() 一致：cwd 里 [^\w.@-] 连续段压成 _，去首尾 _，取后 120 字符。
# 文件不存在 = 默认开启；`/loop off` 与脚本写 false 等价。
boot_loop_state_path() {
  local key
  key="$(printf '%s' "$1" | sed 's/[^A-Za-z0-9_.@-][^A-Za-z0-9_.@-]*/_/g; s/^_*//; s/_*$//')"
  [ -n "$key" ] || key=root
  [ "${#key}" -le 120 ] || key="${key: -120}"
  printf '%s/%s.json' "$HOME/.pi/agent/state/loop-switch" "$key"
}

boot_loop_set() { # boot_loop_set <目录> <true|false> <来源> [说明]
  local dir="$1" val="$2" by="${3:-script}" note="${4:-}" f
  f="$(boot_loop_state_path "$dir")"
  mkdir -p "$(dirname "$f")" 2>/dev/null
  # note 去引号/换行，保证 JSON 合法
  note="$(printf '%s' "$note" | tr -d '"' | tr '\n' ' ')"
  printf '{\n  "enabled": %s,\n  "updatedAt": "%s",\n  "by": "%s",\n  "note": "%s"\n}\n' \
    "$val" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$by" "$note" >"$f"
}

boot_loop_enabled() { # 返回 0 = 开启（或文件不存在）；1 = 已关
  local f; f="$(boot_loop_state_path "$1")"
  [ -f "$f" ] || return 0
  grep -q '"enabled"[[:space:]]*:[[:space:]]*false' "$f" && return 1
  return 0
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

# ---- 项目清单 projects.conf：开机自动拉起哪些项目会话 -------------------------
# 格式（一行一个会话；`#` 开头与空行忽略）：
#     enabled|目录|额外需求（可选，第三段可以含 | 与空格）
# enabled 认 true/false/1/0/on/off/yes/no，缺省 false（宁可少拉，不可误拉）。
# 目录支持 ~ 前缀；同一目录出现多次只认第一条。
BOOT_PROJECTS_FILE="${BOOT_PROJECTS_FILE:-$BOOT_HOME/projects.conf}"

boot_projects_list() { # [清单文件]；输出 enabled<TAB>目录<TAB>需求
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
