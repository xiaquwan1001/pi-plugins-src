#!/usr/bin/env bash
# limbus-morning.sh —— 2026-12-05 早上的 limbus-auto 真机跑批接力（pi-auto 明早条目）。
#
# 为什么需要这个脚本而不是"直接在 plan.json 里 enabled=true"：
#   pi-auto 的 retired/<slug>.json 是**按天**失效的（跨天自动恢复），而 daemon 每 60 s 扫一次
#   enabled 项目 ⇒ 只要项目是 enabled，**跨过 00:00 就会立刻拉起**（= 今晚，不是明早）。
#   所以：今晚把项目留在 enabled=false（让 daemon 不拉），本脚本在 07:40 才把它打开 + 写当日补充 + 拉会话。
#
# 由 systemd user timer `pi-limbus-morning.timer`（OnCalendar=2026-12-05 07:40:00，Persistent=true）触发。
# 只服务 2026-12-05 早上：其它日期一律 no-op（Persistent 迟到补跑也不误伤）。
# 日志：$HOME/.local/state/pi-auto/limbus-morning.log
set -uo pipefail

REPO="/home/xuqianhui/limbus-auto"
PI_AUTO="$HOME/.pi/boot-agents/pi-auto"
PLAN="$HOME/.pi/agent/state/auto/plan.json"
BRIEF="$HOME/.pi/boot-agents/scripts/limbus-morning-brief.md"
LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/pi-auto"
LOG="$LOG_DIR/limbus-morning.log"
TARGET_DATE="2026-12-05"
TARGET_TIME=0740

mkdir -p "$LOG_DIR"
exec >>"$LOG" 2>&1

log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*"; }

log "==== limbus-morning 开始（pid=$$）"
today="$(date +%F)"
if [ "$today" != "$TARGET_DATE" ]; then
  log "跳过：只服务 $TARGET_DATE 早上（今天 $today）—— Persistent 迟到补跑不误伤"
  exit 0
fi
[ -d "$REPO" ] || { log "FAIL 目录不存在：$REPO"; exit 1; }
[ -x "$PI_AUTO" ] || { log "FAIL 找不到 pi-auto：$PI_AUTO"; exit 1; }
[ -r "$BRIEF" ] || { log "FAIL 找不到明早简报：$BRIEF"; exit 1; }
[ -r "$PLAN" ] || { log "FAIL 找不到 plan.json：$PLAN"; exit 1; }

# 1) 环境只读体检（真机前先看清态；跑完整起重由会话自己决定 —— 它会按 AGENTS/TODO 处置 need_update/维护）
cd "$REPO" || exit 1
log "--- limbus-boot.sh --status"
timeout -k 5 180 bash tools/limbus-boot.sh --status 2>&1 | sed 's/^/    /'
log "--- boot status 退出码：$?（0 全绿 / 2 需人工 / 1 未对齐 / 3 窗口未达标）"

# 2) 打开项目（plan.json；只改这一个条目，其余原样）
tmp="$PLAN.tmp.$$"
if jq --arg d "$REPO" '(.projects[] | select(.dir == $d) | .enabled) = true' "$PLAN" >"$tmp"; then
  mv "$tmp" "$PLAN"
  log "plan.json：已把 $REPO 置 enabled=true"
else
  rm -f "$tmp"
  log "FAIL plan.json 改写失败（jq 退出非 0）"
  exit 1
fi

# 3) 写当日补充（等价 `pi-auto plan today "…"`：同一 jq 形状 + sha1 hash + 清 deliveredTo，并清 retired）
if "$PI_AUTO" plan today "$(cat "$BRIEF")" >/dev/null 2>&1; then
  log "plan.json：今日补充已写入（$BRIEF，$(wc -l <"$BRIEF") 行）"
else
  log "WARN pi-auto plan today 失败，继续用项目常驻需求拉起"
fi

# 4) 拉起会话（等价 pi-auto on：清 retired + 缺会话就起，首条消息带【需求】+【今日补充】）
if "$PI_AUTO" on -C "$REPO"; then
  log "pi-auto on：已下发（会话名 pi-auto-limbus-auto）"
else
  log "FAIL pi-auto on 返回非 0"
  exit 1
fi

# 5) 留一份现场快照，便于早上核对"条目真的进了 plan"
log "--- plan.json 摘要"
jq -c '{today:{date:.today.date,len:(.today.prompt|length),hash:.today.hash,deliveredTo:.today.deliveredTo},
        limbus:(.projects[]|select(.dir=="/home/xuqianhui/limbus-auto")|{enabled,promptLen:(.prompt|length)})}' \
  "$PLAN" 2>/dev/null | sed 's/^/    /'
log "--- pi-auto list"
"$PI_AUTO" list 2>&1 | sed 's/^/    /'
log "==== limbus-morning 结束"
