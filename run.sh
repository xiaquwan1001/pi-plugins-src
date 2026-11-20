#!/usr/bin/env bash
# run.sh —— 拉起 agent 会话。两个入口：
#
#   --all       开机入口（systemd）。读 projects.conf，把 enabled=true 的项目**逐个**拉起成
#               项目专项会话 boot-<slug>（cwd=项目根，自然读该仓 AGENTS.md/.pi）。
#               不再有「统一的总管 boot-home」自动拉起；boot-home 只保留手动 `pi-ctl`。
#   单会话      `-C <目录>`（或 PI_RUN_DIR）：只拉起这一个目录的会话（pi-ctl 手动用）。
#
# 共享前置（整批只做一次）：门禁（夜间窗口 / 用户已在桌面）→ 网络探测 → 模型网关保活。
# 每个会话：今日 done 标记 / 已在跑 / 同目录已有托管 pi / 换新 session id / 首条指令。
#
# 首条指令 = prompt.md（唯一一份，声明这是无人值守自动化）+ 可选的【需求】（来自 projects.conf
# 第三段或 --request）。环境结论不再进提示词，落在 logs/env.last 供会话现查。
#
# 参数：
#   --all         批量：projects.conf 里 enabled=true 的全部项目
#   --auto        同 --all（旧 systemd 入口名，保留兼容）
#   --now         随时手动唤起（跳过门禁/桌面观察）
#   --force       忽略门禁
#   --dry-run,-n  只打印会做什么
#   --fg          前台（当前终端跑 pi，只允许单会话）
#   --tmux        强制后台 tmux
#   -C <目录>     指定工作目录（单会话模式）
#   --request <文字>  追加【需求】块（单会话模式常用）
set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "$HERE/lib.sh"

# ---- 常量 ----
NIGHT_FROM="23:00"        # 夜间收尾窗口：这段时间不新拉会话（只允许 wrapup 的通知）
NIGHT_TO="04:00"
GATEWAY_WAIT=240          # 等 litellm :4000 健康的秒数
POST_LAUNCH_CHECK=15      # 拉起后多久看一次 pane 是否已死（整批只等一次）
USER_GRACE_SEC=100        # 门禁通过后观察窗口：期间用户登录桌面就不拉起
USER_POLL_SEC=10

DRY_RUN=0
FORCE=0
NOW=0
BATCH=0
RUN_MODE=auto           # auto = 终端里前台、无 tty 后台；fg/tmux 可强制
REQUEST=""
TARGET_DIR="${PI_RUN_DIR:-$HOME}"
usage() { sed -n '2,/^set -/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --all|--auto) BATCH=1 ;;
    --dry-run|-n) DRY_RUN=1 ;;
    --force|-f)   FORCE=1 ;;
    --now|--daily) NOW=1 ;;
    --fg|--foreground) RUN_MODE=fg ;;
    --tmux|--background) RUN_MODE=tmux ;;
    -C|--dir)     TARGET_DIR="${2:-}"; shift || { echo "-C 需要目录" >&2; exit 2; } ;;
    --request)    REQUEST="${2:-}"; shift || { echo "--request 需要文字" >&2; exit 2; } ;;
    -h|--help)    usage; exit 0 ;;
    *) echo "未知参数：$1（--all / --now / --force / --fg / --tmux / --dry-run / -C <目录> / --request <文字>）" >&2; exit 2 ;;
  esac
  shift
done

today="$(date +%F)"
minutes() { printf '%s' "$(( 10#${1%%:*} * 60 + 10#${1##*:} ))"; }
in_night() {
  local n start end
  n="$(minutes "$(date +%H:%M)")"; start="$(minutes "$NIGHT_FROM")"; end="$(minutes "$NIGHT_TO")"
  if [ "$start" -gt "$end" ]; then [ "$n" -ge "$start" ] || [ "$n" -lt "$end" ]; return $?; fi
  [ "$n" -ge "$start" ] && [ "$n" -lt "$end" ]
}

boot_apply_runtime || boot_log "警告：找不到 node，pi 可能起不来"

# 手动（--now）+ 终端 ⇒ 前台；systemd / 无 tty ⇒ tmux 后台
if [ "$RUN_MODE" = "auto" ]; then
  if [ "$NOW" = "1" ] && [ -t 0 ] && [ -t 1 ]; then RUN_MODE=fg; else RUN_MODE=tmux; fi
fi

# =====================================================================
# 共享前置：整批只做一次
# =====================================================================
preflight() { # 返回 0 = 可以拉起；1 = 本轮不拉（已写日志）
  if [ "$NOW" = "1" ]; then boot_log "NOW：手动唤起，跳过门禁"; return 0; fi
  if [ "$FORCE" = "1" ]; then boot_log "FORCE：跳过门禁"; return 0; fi
  if in_night; then
    boot_log "跳过：现在 $(date +%H:%M) 在夜间窗口 $NIGHT_FROM-$NIGHT_TO（不新起会话；手动跑用 --now）"
    return 1
  fi
  # 用户优先：登录时 user manager 先起、wayland session 晚十几秒注册，
  # 所以「启动时没桌面」还要观察一小段，期间用户登录就整批不拉。
  local info
  if [ "$DRY_RUN" = "1" ]; then
    if info="$(boot_user_desktop_session)"; then
      boot_log "[dry-run] 用户已在桌面（session $info）→ 真实运行时不拉起"
    else
      boot_log "[dry-run] 暂无桌面会话 → 真实运行时会观察 ${USER_GRACE_SEC}s"
    fi
    return 0
  fi
  if info="$(boot_user_desktop_session)"; then
    boot_log "跳过：启动时已有用户桌面会话（session $info）——用户优先，不自动拉起（手动：pi-ctl）"
    boot_alert NOTE "用户已登录桌面，本轮跳过自动拉起"
    return 1
  fi
  boot_log "用户优先：观察 ${USER_GRACE_SEC}s（每 ${USER_POLL_SEC}s 探一次桌面会话）"
  if boot_wait_for_user_desktop "$USER_GRACE_SEC" "$USER_POLL_SEC"; then
    boot_log "=== 本轮不拉起：用户已登录桌面 ==="
    boot_alert NOTE "用户已登录桌面，本轮跳过自动拉起"
    return 1
  fi
  return 0
}

# 网络结论写 logs/env.last（一行），不再拼进首条指令
probe_env() {
  local note
  if boot_apply_proxy; then
    note="代理可用（$https_proxy）；校园网/CERNET 直连绕过。外网失败先探一次，不通就标「阻塞：代理异常」换下一件。"
    boot_log "网络：代理可用 $https_proxy"
  elif ip -4 route show default 2>/dev/null | grep -q 'dev enx'; then
    note="无代理，手机 USB 共享出口可用（默认路由 enx*）：直连外网可用，必须走代理的站点会失败。"
    boot_log "网络：无代理，USB 共享出口"
  else
    note="只有校园网直连，外网（GitHub/npm/境外 API）大概率不通：一次探测不通立刻标「阻塞：需要代理」。"
    boot_log "网络：无代理，按校园网直连执行"
  fi
  [ "$DRY_RUN" = "1" ] || boot_env_write "$note"
}

gateway_ready() {
  if [ "$DRY_RUN" = "1" ]; then
    boot_log "[dry-run] 会踢 $HOME/litellm/watchdog.sh 并等 :4000 健康 ${GATEWAY_WAIT}s"
    return 0
  fi
  boot_gateway_kick
  boot_wait_until "$GATEWAY_WAIT" 'litellm :4000 健康检查' boot_gateway_healthy && return 0
  boot_alert ALERT "模型网关 ${GATEWAY_WAIT}s 内未就绪，本轮不拉起 agent"
  return 1
}

# =====================================================================
# 每会话：拉起一个项目会话
# =====================================================================
rotate_log() { # <会话>
  local f="$BOOT_LOG_DIR/$1.log" arc="$BOOT_LOG_DIR/archive"
  [ -f "$f" ] || return 0
  [ "$(stat -c %s "$f" 2>/dev/null || echo 0)" -ge $((64 * 1024 * 1024)) ] || return 0
  mkdir -p "$arc"
  gzip -c "$f" >"$arc/$1-$(date +%F-%H%M%S).log.gz" && : >"$f"
  ls -1t "$arc"/*.log.gz 2>/dev/null | tail -n +8 | xargs -r rm -f
  boot_log "日志轮转：已归档 $1.log（保留最近 7 份）"
}

# 首条指令：唯一一份 prompt.md + 【项目】一行 + 可选【需求】。
# 刻意不再拼接【环境】【上下文】【运行模式】【今日必做】等块——那些要么落文件现查，要么由
# projects.conf 的第三段表达（用户明确要求：注入越少越好）。
build_prompt() { # <目录> <需求…>
  local dir="$1" req="$2" p
  p="$(cat "$HERE/prompt.md")"
  p+=$'\n\n【项目】'"$dir"
  [ -n "$req" ] && p+=$'\n\n【需求】用户写在 projects.conf 里（优先于自行挑选，逐条给结论，做不到写阻塞原因）：'"$req"
  printf '%s' "$p"
}

launch_one() { # <目录> [需求]；返回 0=已拉起/已接管
  local dir="$1" req="${2:-}" prompt marker done_m sid prev_sid
  if [ ! -d "$dir" ]; then
    boot_log "跳过：目录不存在 $dir（清单写错？改 projects.conf）"
    boot_alert ALERT "projects.conf 里的目录不存在：$dir（已跳过）"
    return 1
  fi
  boot_session_resolve "$dir"
  dir="$BOOT_DIR"
  marker="$BOOT_STATE_DIR/$BOOT_TAG.$today"
  done_m="$BOOT_STATE_DIR/done.$today.$BOOT_TAG"

  if [ "$NOW" != "1" ] && [ "$FORCE" != "1" ] && [ -f "$done_m" ]; then
    boot_log "跳过 $BOOT_SESSION：$today 已标记收工（--force 可重跑）"
    return 1
  fi
  if tmux has-session -t "$BOOT_SESSION" 2>/dev/null; then
    if [ "$(tmux list-panes -t "$BOOT_SESSION:" -F '#{pane_dead}' 2>/dev/null | head -1)" != "1" ]; then
      boot_log "跳过 $BOOT_SESSION：正在运行（接管：tmux attach -t $BOOT_SESSION）"
      return 0
    fi
    boot_log "$BOOT_SESSION 存在但 pane 已死：按新起一份处理（换新 session id）"
  fi
  if [ "$RUN_MODE" = "fg" ] && boot_managed_pi_in_dir "$dir"; then
    boot_log "已在 $dir 跑着一个托管 pi：不再开第二份"
    return 1
  fi

  prompt="$(build_prompt "$dir" "$req")$([ -n "$REQUEST" ] && printf '\n\n【需求】另附（本次手动指定）：%s' "$REQUEST")"

  [ "$DRY_RUN" = "1" ] || boot_session_record
  [ "$DRY_RUN" = "1" ] || boot_loop_set "$dir" true "run.sh" "会话启动"
  [ "$DRY_RUN" = "1" ] || rotate_log "$BOOT_SESSION"

  prev_sid="$(boot_sid_current "$BOOT_SESSION")"
  if [ "$DRY_RUN" = "1" ]; then
    sid="${BOOT_SESSION}-${today//-/}-dryrun"
    boot_log "[dry-run] 会拉起 $BOOT_SESSION（cwd=$dir，session id $sid，首条指令 $(printf '%s' "$prompt" | wc -c) 字节，需求 $([ -n "$req" ] && wc -c <<<"$req" || echo 0) 字节）"
    [ -n "$REQUEST" ] && boot_log "[dry-run]   本次请求：$REQUEST"
    return 0
  fi
  sid="$(boot_sid_new "$BOOT_SESSION")"

  if [ "$RUN_MODE" = "fg" ]; then
    export PI_BOOT_SESSION_ID="$sid"
    tmux kill-session -t "$BOOT_SESSION" 2>/dev/null || true
    boot_log "前景模式：在 $dir 直接跑 pi（会话 $sid）"
    exec "$HERE/agent-wrapper.sh" --approve --name "$BOOT_SESSION" "$prompt"
  fi

  if ! boot_tmux_up "$BOOT_SESSION" "$dir" "$prompt"; then
    boot_log "失败：无法创建 tmux 会话 $BOOT_SESSION（$dir）"
    boot_alert ALERT "无法创建 tmux 会话 $BOOT_SESSION（$dir）"
    [ -n "$prev_sid" ] && printf '%s\n' "$prev_sid" >"$(boot_sid_path "$BOOT_SESSION")"
    return 1
  fi
  printf '%s\n' "$BOOT_SESSION" >"$marker"
  rm -f "$done_m"
  boot_log "已启动 $BOOT_SESSION（cwd=$dir，需求 $([ -n "$req" ] && echo 有 || echo 无)；日志 logs/$BOOT_SESSION.log）"
  return 0
}

# =====================================================================
# 主流程
# =====================================================================
if [ "$BATCH" = "1" ]; then
  if [ "$RUN_MODE" = "fg" ]; then echo "--all 不能配 --fg（一次只在前台跑一个会话）" >&2; exit 2; fi
  mapfile -t ENTRIES < <(boot_projects_enabled)
  if [ "${#ENTRIES[@]}" -eq 0 ]; then
    boot_log "批量模式：projects.conf 里没有 enabled=true 的项目（$BOOT_PROJECTS_FILE）"
    exit 0
  fi
  BOOT_SESSION="boot-batch"
  boot_log "=== 批量启动：${#ENTRIES[@]} 个 enabled 项目（$BOOT_PROJECTS_FILE） ==="
  preflight || exit 0
  probe_env
  gateway_ready || exit 0
  command -v tmux >/dev/null 2>&1 || { boot_log "致命：找不到 tmux"; exit 1; }
  PI_BIN="${PI_BIN:-$HOME/.pi/agent/bin/pi}"
  [ -x "$PI_BIN" ] || { boot_log "致命：pi 不可执行：$PI_BIN"; exit 1; }

  LAUNCHED=()
  for entry in "${ENTRIES[@]}"; do
    IFS=$'\t' read -r _ en_dir en_req <<<"$entry"
    if [ ! -d "$en_dir" ]; then
      boot_log "跳过：目录不存在 $en_dir（清单写错？改 projects.conf）"
      boot_alert ALERT "projects.conf 里的目录不存在：$en_dir（已跳过）"
      continue
    fi
    if launch_one "$en_dir" "$en_req"; then
      tmux has-session -t "$BOOT_SESSION" 2>/dev/null && LAUNCHED+=("$BOOT_SESSION")
    fi
  done
  [ "$DRY_RUN" = "1" ] && exit 0
  sleep "$POST_LAUNCH_CHECK"
  for s in "${LAUNCHED[@]}"; do
    tmux list-panes -t "$s:" -F '#{pane_dead}' 2>/dev/null | grep -q '^0$' && continue
    boot_log "警告：$s 的 pi 已退出，末尾输出："
    tmux capture-pane -p -t "$s:" 2>/dev/null | tail -30 | sed 's/^/    /' | tee -a "$BOOT_RUN_LOG"
    boot_alert ALERT "$s 启动后 ${POST_LAUNCH_CHECK}s 内已退出（见 runner.log）"
  done
  boot_log "=== 批量启动结束：${#LAUNCHED[@]} 个会话（pi-ctl list 查看） ==="
  exit 0
fi

# ---- 单会话 ----
boot_log "=== boot-agents 单会话启动（dir=$TARGET_DIR dry_run=$DRY_RUN） ==="
preflight || exit 0
probe_env
gateway_ready || exit 0
command -v tmux >/dev/null 2>&1 || { boot_log "致命：找不到 tmux"; exit 1; }
PI_BIN="${PI_BIN:-$HOME/.pi/agent/bin/pi}"
[ -x "$PI_BIN" ] || { boot_log "致命：pi 不可执行：$PI_BIN"; exit 1; }
launch_one "$TARGET_DIR" ""

if [ "$RUN_MODE" = "tmux" ] && [ "$DRY_RUN" != "1" ]; then
  sleep "$POST_LAUNCH_CHECK"
  if ! tmux list-panes -t "$BOOT_SESSION:" -F '#{pane_dead}' 2>/dev/null | grep -q '^0$'; then
    boot_log "警告：$BOOT_SESSION 的 pi 已退出，末尾输出："
    tmux capture-pane -p -t "$BOOT_SESSION:" 2>/dev/null | tail -30 | sed 's/^/    /' | tee -a "$BOOT_RUN_LOG"
    boot_alert ALERT "$BOOT_SESSION 启动后 ${POST_LAUNCH_CHECK}s 内已退出（见 runner.log）"
  fi
fi
exit 0
