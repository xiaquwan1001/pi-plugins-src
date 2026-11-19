#!/usr/bin/env bash
# run.sh —— 早晨（开机后第一次）拉起**一个**全局管理 agent，别的什么都不管。
#
# 分工（2026-11-11 精简重构后）：
#   本脚本：门禁、用户优先探测、网络探测、模型网关保活、拉起 boot-home。
#   boot-home 里的 agent：读昨晚的活跃信号 + 待办，自己决定跑哪些项目、用 fabric 子代理去跑
#     （fabric agents.maxDepth=2 = 你下面还有 2 层：项目代理 depth1 可再派孙代理 depth2；
#      派单要带 recursive:true 且 tools 显式含 fabric_exec，否则子代理派不出孙代理）。
#   watchdog.sh：只盯 boot-home 这一个会话（死则续接；停滞才兜底提示，定时自检已于 2026-11-17 取消）。
#
# 参数：--dry-run（只打印）、--force（忽略门禁）、
#       --now（2026-11-19「日常模式」：跳过时间窗/开机时长/首次判断与用户优先，随时手动拉起；
#              日常命令入口 = ~/.local/bin/pi-run）、--request "文字"（追加【本次请求】块）。
# 要彻底停用：systemctl --user disable pi-boot-agents.service
set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "$HERE/lib.sh"

# ---- 常量（原 boot-agents.conf 里真正需要的那几项）----
WINDOW="04:00-12:00"      # 早间时间窗（左闭右开）
MAX_UPTIME=1800           # 只认开机后 30 分钟内（区分「刚开机」和「跑着的机器被手动 start」）
USER_GRACE_SEC=180        # 门禁通过后先观察 3 分钟：用户登录桌面就不拉起
USER_POLL_SEC=15
GATEWAY_WAIT=240          # 等 litellm :4000 健康的秒数
POST_LAUNCH_CHECK=15      # 拉起后多久看一次 pane 是否已死

DRY_RUN=0
FORCE=0
NOW=0            # 日常模式：用户手动唤起（pi-run），不当作「开机那一轮」
REQUEST=""       # pi-run "消息" 时追加到首条指令的【本次请求】块
# 帮助只打脚本头的注释块（旧实现 sed -n '2,14p' 会把 set -uo pipefail / HERE= 也当帮助打出来）
usage() { sed -n '2,/^set -/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run|-n) DRY_RUN=1 ;;
    --force|-f)   FORCE=1 ;;
    --now|--daily) NOW=1 ;;
    --request)    REQUEST="${2:-}"; shift || { echo "--request 需要文字" >&2; exit 2; } ;;
    -h|--help)    usage; exit 0 ;;
    *) echo "未知参数：$1（支持 --dry-run / --force / --now / --request <文字>）" >&2; exit 2 ;;
  esac
  shift
done

MARKER="$BOOT_STATE_DIR/last-run-date"
today="$(date +%F)"

minutes() { printf '%s' "$(( 10#${1%%:*} * 60 + 10#${1##*:} ))"; }

# ---- 门禁：一天只在早晨第一次开机跑一轮 ----
gate() {
  local hhmm now start end up
  if [ "$NOW" = "1" ]; then
    boot_log "NOW：日常模式，跳过时间窗/开机时长/首次判断"
    return 0
  fi
  if [ "$FORCE" = "1" ]; then
    boot_log "FORCE：跳过时间窗/开机时长/首次判断"
    return 0
  fi
  hhmm="$(date +%H:%M)"
  start="$(minutes "${WINDOW%-*}")"; end="$(minutes "${WINDOW#*-}")"; now="$(minutes "$hhmm")"
  if [ "$now" -lt "$start" ] || [ "$now" -ge "$end" ]; then
    boot_log "跳过：现在 $hhmm 不在早间窗口 $WINDOW（强制跑：--force）"
    return 1
  fi
  up="$(cut -d. -f1 /proc/uptime 2>/dev/null || echo 999999)"
  if [ "$up" -gt "$MAX_UPTIME" ]; then
    boot_log "跳过：已开机 $((up / 60)) 分钟（> $MAX_UPTIME s），不是刚开机"
    return 1
  fi
  if [ "$(cat "$MARKER" 2>/dev/null)" = "$today" ]; then
    boot_log "跳过：$today 早上已经跑过了（$MARKER；强制跑：--force）"
    return 1
  fi
  boot_log "门禁通过：$today $hhmm，开机 ${up}s，今天还没跑过"
  return 0
}

# 重新约束：网络/网关没就绪 = 这轮没意义，回滚今日标记，晚点还能补跑
abort_round() {
  boot_log "中止本轮：$*"
  # 日常模式不要把早晨那一轮的标记也删掉
  [ "$DRY_RUN" = "1" ] || [ "$NOW" = "1" ] || rm -f "$MARKER"
  boot_log "已回滚今日标记（下次开机/启动会重试）"
  exit 0
}

boot_apply_runtime || boot_log "警告：找不到 node，pi 可能起不来"
boot_log "=== boot-agents 启动（pid $$，dry_run=$DRY_RUN，network=$(boot_detect_proxy_port >/dev/null && echo proxy || echo direct)） ==="

gate || exit 0

if [ "$DRY_RUN" != "1" ] && [ "$NOW" != "1" ]; then
  date +%F > "$MARKER"
  boot_log "已锁今日标记：$MARKER"
fi

# ---- 用户优先：你几分钟内登录桌面，就不拉起后台 agent（日常模式跳过：这次就是你自己叫的）----
if [ "$NOW" = "1" ]; then
  boot_log "NOW：跳过「用户优先」观察（手动唤起，用户就在机器旁）"
elif info="$(boot_user_desktop_session)"; then
  if [ "$DRY_RUN" = "1" ]; then
    boot_log "[dry-run] 已有桌面会话（$info）→ 真跑会在这里退出"
    exit 0
  fi
  boot_log "启动时已有用户桌面会话（$info）：本轮不拉起（用户开机）"
  boot_alert NOTE "用户已登录桌面（用户开机），本轮跳过自动拉起"
  exit 0
fi
if [ "$NOW" != "1" ] && [ "$DRY_RUN" != "1" ] && [ "$USER_GRACE_SEC" -gt 0 ]; then
  boot_log "用户优先：观察 ${USER_GRACE_SEC}s（每 ${USER_POLL_SEC}s 探一次）"
  if boot_wait_for_user_desktop "$USER_GRACE_SEC" "$USER_POLL_SEC"; then
    boot_log "=== 本轮不拉起：用户已登录桌面 ==="
    boot_alert NOTE "用户已登录桌面（用户开机），本轮跳过自动拉起"
    exit 0
  fi
  boot_log "观察结束：没有桌面会话，按计划拉起"
fi

# ---- 网络探测：有代理就用；没代理但有手机 USB 共享出口则直连可用；两者皆无才按校园网-only ----
if boot_apply_proxy; then
  NET_NOTE="【本轮环境】代理已启用（${https_proxy}），外网可走代理；校园网/CERNET 域名已直连绕过。
外网任务失败先探一次，仍不通就记「阻塞：代理异常」后换下一件。"
  boot_log "网络：代理可用 HTTP(S)_PROXY=$https_proxy"
elif ip -4 route show default 2>/dev/null | grep -q 'dev enx'; then
  # 2026-11-13 起 hw-usb-tether.timer 会全天候保活手机 USB 共享（默认路由 dev enx*、metric 压过 eno1）
  NET_NOTE="【本轮环境】没有代理，但有手机 USB 网络共享出口（默认路由经 enx*；由 hw-usb-tether.timer 自动保活）：**直连外网可用**（GitHub/npm/境外 API/git push/gh 多数能通），只有「必须走代理」的站点会失败。
外网任务先探一次，失败可再试一轮（该出口偶发界面自动化失败，5 分钟内会自查修复），两轮不通才标「阻塞：需要代理」；校园网/CERNET 域名仍走 eno1 直连。"
  boot_log "网络：无代理，但有手机 USB 共享出口（直连外网可用）"
else
  NET_NOTE="【本轮环境】只有校园网直连，没有代理：外网（GitHub/npm/境外 API/git push/gh）大概率不通。
判据只认一次探测（curl -m 5 <url>、gh auth status），不通就立刻放弃这条线，不反复重试、不换镜像瞎试。
校园网内的东西是通的：模型网关(litellm)、校内核镜像、本机磁盘与源码。需要外网的任务在待办里标「阻塞：需要代理」后换下一件。"
  boot_log "网络：无代理，按校园网直连执行"
fi

# ---- 模型网关保活：踢一脚 litellm-watchdog，然后等健康 ----
if [ "$DRY_RUN" = "1" ]; then
  boot_log "[dry-run] 会执行 $HOME/litellm/watchdog.sh 并等 :4000 健康 ${GATEWAY_WAIT}s"
else
  boot_gateway_kick
  boot_log "等模型网关 127.0.0.1:4000 健康（≤${GATEWAY_WAIT}s）"
  if ! boot_wait_until "$GATEWAY_WAIT" 'litellm :4000 健康检查' boot_gateway_healthy; then
    boot_alert ALERT "模型网关 ${GATEWAY_WAIT}s 内未就绪，本轮不拉起 agent"
    abort_round "模型网关未就绪"
  fi
  boot_log "模型网关已就绪"
fi

command -v tmux >/dev/null 2>&1 || { boot_log "致命：找不到 tmux"; exit 1; }
PI_BIN="${PI_BIN:-$HOME/.pi/agent/bin/pi}"
[ -x "$PI_BIN" ] || { boot_log "致命：pi 不可执行：$PI_BIN"; exit 1; }

if tmux has-session -t "$BOOT_SESSION" 2>/dev/null; then
  boot_log "跳过：tmux 会话 $BOOT_SESSION 已存在（接管：tmux attach -t $BOOT_SESSION）"
  [ "$NOW" = "1" ] && boot_log "日常模式：会话已在跑；想给它发消息用 pi-run \"<消息>\""
  exit 0
fi

# 日志轮转：boot-home.log 一天可长到几十 MB且无上限，超过 64MB 在拉起前压缩归档（保留最近 7 份）
rotate_log() {
  local f="$BOOT_LOG_DIR/$BOOT_SESSION.log" arc="$BOOT_LOG_DIR/archive"
  [ -f "$f" ] || return 0
  [ "$(stat -c %s "$f" 2>/dev/null || echo 0)" -ge $((64 * 1024 * 1024)) ] || return 0
  mkdir -p "$arc"
  gzip -c "$f" >"$arc/$BOOT_SESSION-$(date +%F-%H%M%S).log.gz" && : >"$f"
  ls -1t "$arc"/*.log.gz 2>/dev/null | tail -n +8 | xargs -r rm -f
  boot_log "日志轮转：已归档 $BOOT_SESSION.log（保留最近 7 份）"
}
[ "$DRY_RUN" = "1" ] || rotate_log

# ---- 今日必做：must-do/<日期>.md ----
# 规则：优先今天；今天没有就顺延最近 3 天内那份（防止「写了任务但当天那轮已跑过/断电」）。
# 文件由用户或写 prompt 的会话提供，内容原样注入，不做解析。
MUST_NOTE=""
MUST_DO_FILE=""
for i in 0 1 2 3; do
  d="$(date -d "-$i day" +%F)"
  if [ -s "$HERE/must-do/$d.md" ]; then MUST_DO_FILE="$HERE/must-do/$d.md"; break; fi
done
if [ -n "$MUST_DO_FILE" ]; then
  MUST_NOTE=$'\n\n【今日必做】用户指定（来源：'"${MUST_DO_FILE#$HERE/}"$'，优先于「一 1.1 自行挑选项目」；逐条落实，做不到的必须写阻塞原因，不许静默跳过）：\n\n'"$(cat "$MUST_DO_FILE")"
  boot_log "must-do：注入 ${MUST_DO_FILE#$HERE/}（$(wc -c <"$MUST_DO_FILE") 字节）"
else
  boot_log "must-do：今天及前 3 天都没有 must-do/*.md，按 prompt.md 自行挑选"
fi

# grow-loop 是 2026-11-17 起「自续轮」的依赖：包没装就等于每轮跑完就干等。只提示，不阻断。
if [ "$DRY_RUN" = "1" ]; then
  boot_log "[dry-run] 会检查 pi 包里是否有 @llblab/pi-grow-loop"
elif ! "$PI_BIN" list 2>/dev/null | grep -q 'pi-grow-loop'; then
  boot_alert ALERT "未检测到 @llblab/pi-grow-loop：本轮 agent 无法用 grow_loop 自续（安装：pi install npm:@llblab/pi-grow-loop）"
fi

MODE_NOTE=""
[ "$NOW" = "1" ] && MODE_NOTE=$'\n\n【运行模式】日常手动唤起（不是开机自动轮）：用户就在机器旁，随时可能接管。工作量与纪律不变，但**不要**假设今天还没跑过——先看 logs/home-summary-'"$today"$'.md 与 agents.list，避免重复已完成的活。'
REQ_NOTE=""
[ -n "$REQUEST" ] && REQ_NOTE=$'\n\n【本次请求】用户手动指定（优先于自行挑选，逐条给结论）：\n\n'"$REQUEST"

PROMPT="$(cat "$HERE/prompt.md")"$'\n\n'"$NET_NOTE""$MODE_NOTE""$MUST_NOTE""$REQ_NOTE"
cmd=("$HERE/agent-wrapper.sh" --approve --name "$BOOT_SESSION" "$PROMPT")
if [ "$DRY_RUN" = "1" ]; then
  boot_log "[dry-run] tmux new-session -d -s $BOOT_SESSION -c $HOME -- ${cmd[*]:0:3} <prompt $(printf '%s' "$PROMPT" | wc -c) 字节>"
  exit 0
fi

if ! tmux new-session -d -s "$BOOT_SESSION" -c "$HOME" -- "${cmd[@]}"; then
  boot_log "失败：无法创建 tmux 会话 $BOOT_SESSION"
  boot_alert ALERT "无法创建 tmux 会话 $BOOT_SESSION"
  exit 1
fi
tmux set-option -t "$BOOT_SESSION" history-limit 50000
tmux set-option -w -t "$BOOT_SESSION:" remain-on-exit on
tmux set-option -t "$BOOT_SESSION" destroy-unattached off
# TUI 转义序列先洗掉再落盘，日志才能直接 grep/tail
tmux pipe-pane -t "$BOOT_SESSION:" "exec '$HERE/ansi-strip' >> '$BOOT_LOG_DIR/$BOOT_SESSION.log'"
: > "$BOOT_STATE_DIR/size.$BOOT_SESSION"
date +%F > "$BOOT_STATE_DIR/home.$today"      # watchdog 只认「今天真的拉起过 boot-home」
rm -f "$BOOT_STATE_DIR/done.$today"
boot_log "已启动 $BOOT_SESSION（cwd=$HOME，日志 logs/$BOOT_SESSION.log，接管：tmux attach -t $BOOT_SESSION）"

sleep "$POST_LAUNCH_CHECK"
if ! tmux list-panes -t "$BOOT_SESSION:" -F '#{pane_dead}' 2>/dev/null | grep -q '^0$'; then
  boot_log "警告：$BOOT_SESSION 的 pi 已退出，末尾输出："
  tmux capture-pane -p -t "$BOOT_SESSION:" 2>/dev/null | tail -30 | sed 's/^/    /' | tee -a "$BOOT_RUN_LOG"
  boot_alert ALERT "$BOOT_SESSION 启动后 ${POST_LAUNCH_CHECK}s 内已退出（见 runner.log）"
fi
exit 0
