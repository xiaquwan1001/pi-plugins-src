#!/usr/bin/env bash
# run.sh —— 拉起/接管**一个** agent 会话（全天可用）。两种形态：
#   $HOME            → 总管会话 boot-home（跨项目，自己用 fabric 派项目子代理）
#   项目目录（-C）    → 项目专项会话 boot-<slug>（cwd=该项目，自然读它的 AGENTS.md/.pi）
#
# 分工：本脚本只做门禁/环境探测/网关保活/拉起；跑什么由 prompt.md 决定（项目会话读项目文档）。
#   watchdog.sh：今天被拉起过的会话都看管（pane 死→有界续接；日志长期不增长→一条兜底提示）。
#   wrapup.sh  ：23:00 落盘 + 通知**所有**在跑会话收尾，随后按本周断电时刻催办/硬截断。
#
# 参数：
#   --auto        开机/登录后调用（systemd）；只挡夜间窗口与今天已 --done 收工的会话
#   --now         随时手动唤起（= pi-run）：跳过门禁；在终端里默认前台跑
#   --force       忽略门禁
#   --dry-run,-n  只打印会做什么
#   --fg          强制前台（当前终端里跑 pi，不建 tmux；启动后接管该终端）
#   --tmux        强制后台 tmux（即使当前在终端里）
#   -C <目录>     指定工作目录（默认 $PI_RUN_DIR 或 $HOME）；pi-run -C <项目> 走这条
#   --request <文字>  追加【本次请求】块
# 门禁（--auto）：夜间窗口(23:00-04:00) 不新起；今天已 --done 的会话不复活；用户已在桌面则不自动拉起。
# 前景/后台：手动（--now）且 stdin/stdout 都是终端 ⇒ 前台跑（你看得见、可 Ctrl-C）；
#   systemd / 无 tty / 重定向 ⇒ tmux 后台（无人值守自动任务的形态）。
set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "$HERE/lib.sh"

# ---- 常量 ----
NIGHT_FROM="23:00"        # 夜间收尾窗口：这段时间不新拉会话（只允许 wrapup 的通知）
NIGHT_TO="04:00"
GATEWAY_WAIT=240          # 等 litellm :4000 健康的秒数
POST_LAUNCH_CHECK=15      # 拉起后多久看一次 pane 是否已死
NIGHTLY_MUST_DO=1         # 夜间之后 must-do 一律视为「明天」的（见 README）
USER_GRACE_SEC=600        # 门禁通过后观察窗口（10 分钟）：期间用户登录桌面就不拉起（登录时 manager 先于 session）
USER_POLL_SEC=15

DRY_RUN=0
FORCE=0
NOW=0
RUN_MODE=auto           # auto = 终端里前台、无 tty 后台；fg/tmux 可强制
REQUEST=""
TARGET_DIR="${PI_RUN_DIR:-$HOME}"
usage() { sed -n '2,/^set -/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run|-n) DRY_RUN=1 ;;
    --force|-f)   FORCE=1 ;;
    --now|--daily) NOW=1 ;;
    --fg|--foreground) RUN_MODE=fg ;;
    --tmux|--background) RUN_MODE=tmux ;;
    --auto)       NOW=0 ;;
    -C|--dir)     TARGET_DIR="${2:-}"; shift || { echo "-C 需要目录" >&2; exit 2; } ;;
    --request)    REQUEST="${2:-}"; shift || { echo "--request 需要文字" >&2; exit 2; } ;;
    -h|--help)    usage; exit 0 ;;
    *) echo "未知参数：$1（--auto / --now / --force / --fg / --tmux / --dry-run / -C <目录> / --request <文字>）" >&2; exit 2 ;;
  esac
  shift
done

boot_session_resolve "$TARGET_DIR"
today="$(date +%F)"
MARKER="$BOOT_STATE_DIR/$BOOT_TAG.$today"          # 「今天拉起过」（watchdog 只认这个）
DONE_MARK="$BOOT_STATE_DIR/done.$today.$BOOT_TAG"

minutes() { printf '%s' "$(( 10#${1%%:*} * 60 + 10#${1##*:} ))"; }
in_night() {
  local n start end
  n="$(minutes "$(date +%H:%M)")"; start="$(minutes "$NIGHT_FROM")"; end="$(minutes "$NIGHT_TO")"
  if [ "$start" -gt "$end" ]; then [ "$n" -ge "$start" ] || [ "$n" -lt "$end" ]; return $?; fi
  [ "$n" -ge "$start" ] && [ "$n" -lt "$end" ]
}

# 门禁：全天可用。--auto（开机/登录）只挡两件事：夜间窗口不新起；今天已 --done 收工的会话不复活。
# 同一会话已在跑由下面 has-session 分支接管；--force 覆盖一切。
gate() {
  if [ "$NOW" = "1" ]; then boot_log "NOW：手动唤起，跳过门禁"; return 0; fi
  if [ "$FORCE" = "1" ]; then boot_log "FORCE：跳过门禁"; return 0; fi
  if in_night; then
    boot_log "跳过：现在 $(date +%H:%M) 在夜间窗口 $NIGHT_FROM-$NIGHT_TO（不新起会话；手动跑用 --now）"
    return 1
  fi
  if [ -f "$DONE_MARK" ]; then
    boot_log "跳过：$today 已标记 $BOOT_SESSION 收工（--force 可重跑）"
    return 1
  fi
  boot_log "门禁通过：$today $(date +%H:%M)，next=$BOOT_SESSION"
  return 0
}

abort_round() {
  boot_log "中止本轮：$*"
  [ "$DRY_RUN" = "1" ] || [ "$NOW" = "1" ] || rm -f "$MARKER"
  exit 0
}

boot_apply_runtime || boot_log "警告：找不到 node，pi 可能起不来"
boot_log "=== boot-agents 启动（dir=$BOOT_DIR session=$BOOT_SESSION dry_run=$DRY_RUN network=$(boot_detect_proxy_port >/dev/null && echo proxy || echo direct)） ==="

gate || exit 0

# ---- 用户优先（--auto 专用）：有人用机器就不自动拉起 ----
# 2026-11-19 12:00 的「全天化」把这段删掉了，结果每次登录（user@1000  manager 先起、wayland session
# 晚几秒才注册）都会当场拉起 boot-home。恢复观察窗口：--now / pi-run / --force 一律不受影响。
if [ "$NOW" != "1" ] && [ "$FORCE" != "1" ]; then
  if [ "$DRY_RUN" = "1" ]; then
    if info="$(boot_user_desktop_session)"; then
      boot_log "[dry-run] 用户已在桌面（session $info）→ 真实运行时不拉起"
    else
      boot_log "[dry-run] 暂无桌面会话 → 真实运行时会观察 ${USER_GRACE_SEC}s 后再拉起"
    fi
  else
    if info="$(boot_user_desktop_session)"; then
      boot_log "跳过：启动时已有用户桌面会话（session $info）——用户优先，不自动拉起（手动：pi-run --now）"
      boot_alert NOTE "用户已登录桌面，本轮跳过自动拉起（$BOOT_SESSION）"
      exit 0
    fi
    boot_log "用户优先：观察 ${USER_GRACE_SEC}s（每 ${USER_POLL_SEC}s 探一次桌面会话）"
    if boot_wait_for_user_desktop "$USER_GRACE_SEC" "$USER_POLL_SEC"; then
      boot_log "=== 本轮不拉起：用户已登录桌面 ==="
      boot_alert NOTE "用户已登录桌面，本轮跳过自动拉起（$BOOT_SESSION）"
      exit 0
    fi
    boot_log "观察结束：没有桌面会话，按计划拉起"
  fi
fi
[ "$DRY_RUN" = "1" ] || boot_session_record

# ---- 环境（网络）：有代理用代理；没代理但有手机 USB 出口则直连可用；否则只校园网 ----
if boot_apply_proxy; then
  NET_NOTE="【环境】代理已启用（${https_proxy}），校园网/CERNET 直连绕过；外网任务失败先探一次，不通就标「阻塞：代理异常」换下一件。"
  boot_log "网络：代理可用 $https_proxy"
elif ip -4 route show default 2>/dev/null | grep -q 'dev enx'; then
  NET_NOTE="【环境】无代理，但手机 USB 网络共享出口可用（默认路由 enx*，hw-usb-tether.timer 保活）：直连外网可用，只有「必须走代理」的站点会失败。外网失败可再试一轮，两轮不通才标「阻塞：需要代理」。"
  boot_log "网络：无代理，USB 共享出口（直连外网可用）"
else
  NET_NOTE="【环境】只有校园网直连，外网（GitHub/npm/境外 API/push）大概率不通：判据只认一次探测（curl -m 5 / gh auth status），不通立刻标「阻塞：需要代理」换下一件。校内资源（模型网关、校内核镜像、本机源码）正常可用。"
  boot_log "网络：无代理，按校园网直连执行"
fi

if [ "$DRY_RUN" = "1" ]; then
  boot_log "[dry-run] 会执行 $HOME/litellm/watchdog.sh 并等 :4000 健康 ${GATEWAY_WAIT}s"
else
  boot_gateway_kick
  if ! boot_wait_until "$GATEWAY_WAIT" 'litellm :4000 健康检查' boot_gateway_healthy; then
    boot_alert ALERT "模型网关 ${GATEWAY_WAIT}s 内未就绪，本轮不拉起 agent（$BOOT_SESSION）"
    abort_round "模型网关未就绪"
  fi
fi

command -v tmux >/dev/null 2>&1 || { boot_log "致命：找不到 tmux"; exit 1; }
PI_BIN="${PI_BIN:-$HOME/.pi/agent/bin/pi}"
[ -x "$PI_BIN" ] || { boot_log "致命：pi 不可执行：$PI_BIN"; exit 1; }

# ---- 前景 or 后台（tmux）----
# 规则：手动（--now）+ 终端（stdin/stdout 都是 tty）⇒ 前台；其它（systemd/无 tty）⇒ tmux。
if [ "$RUN_MODE" = "auto" ]; then
  if [ "$NOW" = "1" ] && [ -t 0 ] && [ -t 1 ]; then RUN_MODE=fg; else RUN_MODE=tmux; fi
fi
if tmux has-session -t "$BOOT_SESSION" 2>/dev/null; then
  # 2026-11-20：活着 = 接管；**死了 = 按新起处理**（不再无声退出，也不再续当天旧上下文）
  if [ "$(tmux list-panes -t "$BOOT_SESSION:" -F '#{pane_dead}' 2>/dev/null | head -1)" != "1" ]; then
    boot_log "跳过：会话 $BOOT_SESSION 正在运行（接管：tmux attach -t $BOOT_SESSION；发消息：pi-run -C $BOOT_DIR \"…\"）"
    exit 0
  fi
  boot_log "会话 $BOOT_SESSION 存在但 pane 已死：按新起一份处理（换新 session id，不续旧上下文）"
fi

# 前景模式：同一目录已有托管 pi（不论哪份 sid）就不再开第二份——两个 agent 改同一批文件最坏
if [ "$RUN_MODE" = "fg" ] && boot_managed_pi_in_dir "$BOOT_DIR"; then
  boot_log "已在 $BOOT_DIR 跑着一个托管 pi：不再开第二份（要发消息就在那个终端里说，或用 --tmux）"
  exit 0
fi

# 新会话启动 = 允许续轮（与 `/loop on` 等价）；已在跑的会话不覆盖（用户可能自己 /loop off 了）
[ "$DRY_RUN" = "1" ] || boot_loop_set "$BOOT_DIR" true "run.sh" "会话启动"

# 日志轮转：>64MB 压缩归档（保留最近 7 份）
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

# ---- 今日必做：must-do/<日期>.md（今天 → 前 1/2/3 天，取第一个存在的）----
# 只注入总管会话：项目会话只做本仓的活，全局必做会跨会话重复抢同一份任务。
# 夜间之后（>=23:00 或 <04:00）一律指「明天」：那时人写的必然是给下一轮
MUST_NOTE=""; MUST_DO_FILE=""
md_shift=0
if [ "$NIGHTLY_MUST_DO" = "1" ] && in_night; then md_shift=-1; fi
for i in 0 1 2 3; do
  [ "$BOOT_TAG" = "home" ] || break
  d="$(date -d "-$(( i )) day $md_shift day" +%F)"
  if [ -s "$HERE/must-do/$d.md" ]; then MUST_DO_FILE="$HERE/must-do/$d.md"; break; fi
done
if [ -n "$MUST_DO_FILE" ]; then
  MUST_NOTE=$'\n\n【今日必做】用户指定（来源：'"${MUST_DO_FILE#$HERE/}"$'，优先于自行挑选；逐条给结论，做不到写阻塞原因，不许静默跳过）：\n\n'"$(cat "$MUST_DO_FILE")"
  boot_log "must-do：注入 ${MUST_DO_FILE#$HERE/}（$(wc -c <"$MUST_DO_FILE") 字节）"
else
  [ "$BOOT_TAG" = "home" ] && boot_log "must-do：今天及前 3 天都没有 must-do/*.md"
fi

if [ "$DRY_RUN" = "1" ]; then
  boot_log "[dry-run] 会检查 pi 包里是否有 @llblab/pi-grow-loop"
elif ! "$PI_BIN" list 2>/dev/null | grep -q 'pi-grow-loop'; then
  boot_alert ALERT "未检测到 @llblab/pi-grow-loop：本轮 agent 无法用 grow_loop 自续（安装：pi install npm:@llblab/pi-grow-loop）"
fi

MODE_NOTE=""
if [ "$NOW" = "1" ]; then
  MODE_NOTE=$'\n\n【运行模式】手动唤起：用户就在机器旁，随时可能接管。先看 logs/home-summary-'"$today"$'.md 与本会话 agents.list，别重复已完成的活。'
fi

# ---- 上下文：每次新起一份会话都换 pi session id，不继承当天早先那份 --------------
# 旧行为（当天固定 id）：主会话上下文越滚越大；用户期间在别处改过代码/文档时，
# 它还会拿过时结论往下做。现在新起就换 id，旧会话仍在会话库里可按需查。
PREV_SID="$(boot_sid_current "$BOOT_SESSION")"
if [ "$DRY_RUN" = "1" ]; then
  NEW_SID="${BOOT_SESSION}-$(date +%Y%m%d-%H%M%S)"
else
  NEW_SID="$(boot_sid_new "$BOOT_SESSION")"
fi
CONT_NOTE="

【上下文】本次是**新起的一份会话**（session id ${NEW_SID}），不是当天早先那份的续接；上一份：${PREV_SID:-无}。所以：旧结论不自动成立（用户可能已改动代码/配置/任务）。先按「一轮怎么做」第 1 步现查 reality（residual.sh --brief / pi-add / logs/home-summary-${today}.md / git status / git log --since=36.hours）。确实需要旧结论时用 sessfind <关键词> 或 pi-sessions-for 翻原文，别凭记忆复述。"

REQ_NOTE=""
[ -n "$REQUEST" ] && REQ_NOTE=$'\n\n【本次请求】用户手动指定（优先于自行挑选，逐条给结论）：\n\n'"$REQUEST"

PROMPT="$(cat "$HERE/prompt.md")"$'\n\n'"$NET_NOTE""$MODE_NOTE""$CONT_NOTE""$MUST_NOTE""$REQ_NOTE"
cmd=("$HERE/agent-wrapper.sh" --approve --name "$BOOT_SESSION" "$PROMPT")
# 前景：只用终端接管当前 shell；不建 tmux、不写托管标记（watchdog 不续接，wrapup 只提醒）
if [ "$RUN_MODE" = "fg" ]; then
  SID="$NEW_SID"
  export PI_BOOT_SESSION_ID="$SID"
  # 走到这里一定没有活着的 tmux 会话（上面的门禁已退出）；遗留的死 pane 会话先清掉
  tmux kill-session -t "$BOOT_SESSION" 2>/dev/null || true
  boot_log "前景模式：在 $BOOT_DIR 直接跑 pi（不建 tmux；会话 $SID，退出即结束）"
  if [ "$DRY_RUN" = "1" ]; then
    boot_log "[dry-run] exec agent-wrapper.sh --approve --name $BOOT_SESSION <prompt $(printf '%s' "$PROMPT" | wc -c) 字节>"
    exit 0
  fi
  exec "${cmd[@]}"
fi

if [ "$DRY_RUN" = "1" ]; then
  boot_log "[dry-run] tmux new-session -d -s $BOOT_SESSION -c $BOOT_DIR -- agent-wrapper.sh <prompt $(printf '%s' "$PROMPT" | wc -c) 字节>"
  exit 0
fi

if ! boot_tmux_up "$BOOT_SESSION" "$BOOT_DIR" "$PROMPT"; then
  boot_log "失败：无法创建 tmux 会话 $BOOT_SESSION"
  boot_alert ALERT "无法创建 tmux 会话 $BOOT_SESSION（$BOOT_DIR）"
  # 回滚 sid：别让 watchdog 把一个没起来的 id 当“当前这份”去复活
  [ -n "$PREV_SID" ] && printf '%s\n' "$PREV_SID" >"$(boot_sid_path "$BOOT_SESSION")"
  exit 1
fi
printf '%s\n' "$BOOT_SESSION" >"$MARKER"
rm -f "$DONE_MARK"
boot_log "已启动 $BOOT_SESSION（cwd=$BOOT_DIR，日志 logs/$BOOT_SESSION.log，接管：tmux attach -t $BOOT_SESSION）"

sleep "$POST_LAUNCH_CHECK"
if ! tmux list-panes -t "$BOOT_SESSION:" -F '#{pane_dead}' 2>/dev/null | grep -q '^0$'; then
  boot_log "警告：$BOOT_SESSION 的 pi 已退出，末尾输出："
  tmux capture-pane -p -t "$BOOT_SESSION:" 2>/dev/null | tail -30 | sed 's/^/    /' | tee -a "$BOOT_RUN_LOG"
  boot_alert ALERT "$BOOT_SESSION 启动后 ${POST_LAUNCH_CHECK}s 内已退出（见 runner.log）"
fi
exit 0
