#!/usr/bin/env bash
# lib.sh 的 shell 门禁：plan.json 跨天清理/变更重投、retired 当天语义、slug 与 TS 同构、prompt 拼装。
set -uo pipefail
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

export HOME="$TMP/home"
mkdir -p "$HOME"
export PI_AUTO_AGENT_STATE="$TMP/state"
export PI_AUTO_LOG_DIR="$TMP/logs"
export PI_AUTO_PLAN_FILE="$TMP/state/plan.json"
export PI_AUTO_PROJECTS_FILE="$TMP/projects.conf"
# 固定「今天」：lib 的按天口径走 PI_AUTO_TODAY，测试与 lib 不再各取一次系统日期（跨午夜窗口）。
# 其余仍依赖墙钟的地方（预约迟到判据的「同一天」开关）用 $wall_day。
TODAY="2026-06-15"
export PI_AUTO_TODAY="$TODAY"
wall_day="$(date +%F)"
# shellcheck source=../lib.sh
. "$HERE/../lib.sh"

fail() { echo "FAIL: $*" >&2; exit 1; }

# 日期口径：注入值优先；未注入/格式不对回落系统 date +%F（否则所有按天判定会锁死在常量上）
[ "$(pi_today)" = "$TODAY" ] || fail "pi_today 应返回 PI_AUTO_TODAY"
d1="$(date +%F)"; got_fallback="$(PI_AUTO_TODAY= pi_today)"; d2="$(date +%F)"
case "$got_fallback" in
  "$d1" | "$d2") : ;;
  *) fail "未注入时 pi_today 应返回 date +%F（实际：$got_fallback）" ;;
esac
case "$(PI_AUTO_TODAY=2026-6-1 pi_today)" in
  "$d1" | "$d2") : ;;
  *) fail "PI_AUTO_TODAY 格式不对时应回落 date +%F" ;;
esac

# slug
[ "$(pi_slug_for "$HOME")" = home ] || fail "home slug"
[ "$(pi_slug_for "$HOME/a/b")" = a-b ] || fail "nested slug"
[ "$(pi_slug_for /tmp/a.b@c)" = tmp-a-b-c ] || fail "punct slug"

# plan: 跨天清空
cat >"$PI_AUTO_PLAN_FILE" <<'JSON'
{"today":{"date":"2020-01-01","prompt":"old","hash":"x","deliveredTo":["a"]},"projects":[{"dir":"~/repo","enabled":true,"prompt":"常驻"}]}
JSON
pi_plan_tick >/dev/null
[ "$(jq -r '.today.prompt' "$PI_AUTO_PLAN_FILE")" = "" ] || fail "stale today not cleared"
[ "$(jq -r '.today.deliveredTo|length' "$PI_AUTO_PLAN_FILE")" = 0 ] || fail "deliveredTo not reset"

# plan: 设置今天的补充 → hash 落盘、未投递
today="$TODAY"
jq --arg d "$today" --arg p "今天补一件事" --arg h "$(pi_plan_today_hash "今天补一件事")" \
  '.today={date:$d,dir:"",prompt:$p,hash:$h,deliveredTo:[]}' "$PI_AUTO_PLAN_FILE" >"$PI_AUTO_PLAN_FILE.t" && mv "$PI_AUTO_PLAN_FILE.t" "$PI_AUTO_PLAN_FILE"
pi_plan_tick
[ "$(pi_plan_today_prompt)" = "今天补一件事" ] || fail "today prompt"
pi_plan_delivered "$HOME/repo" && fail "should not be delivered yet"
pi_plan_mark_delivered "$HOME/repo"
pi_plan_delivered "$HOME/repo" || fail "mark delivered"
# 改文案 → hash 变 → 重新投递
jq '.today.prompt="换了一件事"' "$PI_AUTO_PLAN_FILE" >"$PI_AUTO_PLAN_FILE.t" && mv "$PI_AUTO_PLAN_FILE.t" "$PI_AUTO_PLAN_FILE"
pi_plan_tick
pi_plan_delivered "$HOME/repo" && fail "prompt change should reset deliveredTo"

# ---- 今日补充作用域：单个项目的简报不许投给别的会话（2026-12-05 误投事故回归） ----
today="$TODAY"
set_today() { # <作用域目录|空字符串> <文本>
  jq --arg d "$today" --arg dir "$1" --arg p "$2" --arg h "$(pi_plan_today_hash "$2" "$1")" \
    '.today={date:$d,dir:$dir,prompt:$p,hash:$h,deliveredTo:[]}' "$PI_AUTO_PLAN_FILE" >"$PI_AUTO_PLAN_FILE.t" \
    && mv "$PI_AUTO_PLAN_FILE.t" "$PI_AUTO_PLAN_FILE"
}
set_today "$HOME/repo" "只给 repo 的简报"
pi_plan_tick
[ "$(pi_plan_today_scope)" = "$HOME/repo" ] || fail "today.dir 应落盘"
[ "$(pi_plan_today_for "$HOME/repo")" = "只给 repo 的简报" ] || fail "作用域内应拿到今日补充"
[ -z "$(pi_plan_today_for "$HOME/other")" ] || fail "作用域外的目录不许拿到今日补充"
# 作用域改动 = 重新授权（hash 覆盖 dir）
pi_plan_mark_delivered "$HOME/repo"
set_today "$HOME/other" "改投 other"
pi_plan_tick
[ "$(jq -r '.today.deliveredTo|length' "$PI_AUTO_PLAN_FILE")" = 0 ] || fail "改作用域应重置 deliveredTo"
[ -z "$(pi_plan_today_for "$HOME/repo")" ] || fail "改作用域后 repo 不应再收到"
set_today "" "广播补充"
pi_plan_tick
[ "$(pi_plan_today_for "$HOME/repo")" = "广播补充" ] || fail "广播应投给 repo"
[ "$(pi_plan_today_for "$HOME/other")" = "广播补充" ] || fail "广播应投给 other"

# projects 解析（~/ 展开 + enabled 过滤；plan.json 优先，这里直接测 legacy 解析器）
printf 'true|~/repo|常驻\ntrue|~/other|B\nfalse|~/off|C\n' >"$PI_AUTO_PROJECTS_FILE"
out="$(pi_projects_list_legacy)"
printf '%s\n' "$out" | grep -q "^1	$HOME/repo	常驻$" || fail "projects list ~ expansion"
[ "$(pi_projects_list_legacy | awk -F'\t' '$1=="1"' | wc -l)" = 2 ] || fail "enabled count"

# retired
pi_retired_set "$HOME/repo" "做完了"
pi_retired_today "$HOME/repo" || fail "retired today"
jq -e --arg d "$today" '.date==$d' "$(pi_retired_file "$HOME/repo")" >/dev/null || fail "retired date"
pi_retired_clear "$HOME/repo"
pi_retired_today "$HOME/repo" && fail "retired clear"

# prompt 拼装：base + 常驻 + 今日补充（顺序固定）
p="$(pi_prompt_build "常驻需求" "今日需求")"
printf '%s' "$p" | grep -q '【需求】常驻需求' || fail "prompt project block"
printf '%s' "$p" | grep -q '【今日补充】今日需求' || fail "prompt today block"
[ "$(printf '%s' "$p" | grep -c 'pi 无人值守')" -ge 1 ] || fail "prompt base"

# ---- 预约（schedules）：一次性消费即清理 / 长期不变 / 临时项目条目到期自清 ----
now="$(date +%s)"
past="$((now - 60))"
future="$((now + 3600))"
pi_plan_sched_add once "$(date -d "@$past" --iso-8601=seconds)" "$past" - "$HOME/repo" "一次性任务" >/dev/null \
  || fail "sched add once"
pi_plan_sched_due | grep -q "一次性任务" || fail "once due after atEpoch"
[ "$(pi_plan_sched_list | awk -F'\t' '{print $2" "$3" "$4}')" = "once on $(date -d "@$past" --iso-8601=seconds)" ] || fail "sched list once shape"
id_once="$(pi_plan_sched_list | awk -F'\t' '{print $1}' | head -1)"
pi_plan_sched_mark_fired "$id_once"
[ -z "$(pi_plan_sched_list)" ] || fail "once 触发后应被删除（prompt 消费即清理）"
[ "$(jq -r '.schedules|length' "$PI_AUTO_PLAN_FILE")" = 0 ] || fail "once 删除后 schedules 应为空"

# 未到点不触发
pi_plan_sched_add once "$(date -d "@$future" --iso-8601=seconds)" "$future" - "$HOME/repo" "未来任务" >/dev/null \
  || fail "sched add future"
[ -z "$(pi_plan_sched_due)" ] || fail "未到点不应 due"
pi_plan_sched_rm --all >/dev/null || fail "sched rm --all"

# recurring：到点触发一次；跨天后同一天不重复；prompt 长期保留
hm_now="$(date +%H:%M)"
pi_plan_sched_add recurring "$(date --iso-8601=seconds)" "$now" "$hm_now" "$HOME/repo" "长期需求" >/dev/null \
  || fail "sched add recurring"
id_rec="$(pi_plan_sched_list | awk -F'\t' '{print $1}' | head -1)"
pi_plan_sched_due | grep -q "长期需求" || fail "recurring due when hm == time"
pi_plan_sched_mark_fired "$id_rec"
[ "$(jq -r '.schedules[0].lastFiredDay' "$PI_AUTO_PLAN_FILE")" = "$today" ] || fail "recurring lastFiredDay"
[ "$(jq -r '.schedules[0].prompt' "$PI_AUTO_PLAN_FILE")" = "长期需求" ] || fail "recurring prompt 必须保留"
[ -z "$(pi_plan_sched_due)" ] || fail "recurring 当天不重复触发"
pi_plan_sched_set_enabled "$id_rec" 0 >/dev/null || fail "sched off"
[ "$(pi_plan_sched_list | awk -F'\t' '{print $3}')" = off ] || fail "sched off 未生效"
pi_plan_sched_rm --all >/dev/null || fail "sched cleanup"

# ---- 预约的「迟到窗口」：迟到超过 slack 的不跑，标成错过（时间语义）----
# 2026-12-05 问题：recurring 只看「现在 >= 时点」，晚上开机也会立刻跑早上的任务；once 错过的会在
# 几天后突然炸出来。现在有了迟到窗口（PI_AUTO_SCHED_SLACK_MIN，默认 90 分钟）。
slack="$PI_AUTO_SCHED_SLACK_MIN"
old="$((now - (slack + 5) * 60))"
pi_plan_sched_add once "$(date -d "@$old" --iso-8601=seconds)" "$old" - "$HOME/repo" "几天前就该跑的任务" >/dev/null \
  || fail "sched add overdue"
id_overdue="$(pi_plan_sched_list | awk -F'\t' '{print $1}' | head -1)"
[ -z "$(pi_plan_sched_due)" ] || fail "迟到超过窗口的一次性预约不应 due"
pi_plan_sched_overdue | grep -q "几天前就该跑的任务" || fail "迟到超过窗口的应出现在 overdue"
[ "$(pi_plan_sched_late "$id_overdue")" -ge "$slack" ] || fail "late 分钟数应 >= slack"
[ "$(pi_plan_sched_when "$id_overdue")" != "" ] || fail "when 说法不能为空"
pi_plan_sched_mark_missed "$id_overdue"
[ "$(pi_plan_sched_list | awk -F'\t' '{print $3}' | head -1)" = "错过" ] || fail "错过要在 list 里可见"
jq -e '.schedules[0] | (.enabled|not) and (.missedAt != null) and (.prompt == "几天前就该跑的任务")' \
  "$PI_AUTO_PLAN_FILE" >/dev/null || fail "once 错过 = 停用 + 留条目（prompt 不能丢）"
[ -z "$(pi_plan_sched_due)" ] || fail "标成错过之后不该再 due"
# 重新打开：清 missedAt，并把已经过去的一次性条目重新起算（否则一开就又错过）
pi_plan_sched_set_enabled "$id_overdue" 1 >/dev/null || fail "sched re-on"
jq -e --argjson now "$(date +%s)" '.schedules[0] | (.missedAt == null) and .enabled and (.atEpoch >= $now - 2)' \
  "$PI_AUTO_PLAN_FILE" >/dev/null || fail "重新打开应清 missedAt 并重新起算 atEpoch"
pi_plan_sched_due | grep -q "几天前就该跑的任务" || fail "重新起算后应立刻 due"
pi_plan_sched_rm --all >/dev/null || fail "sched cleanup (overdue)"

# recurring 迟到超过窗口：同样只记错过（跨午夜就跳过：那是另一个日期）
past_day="$(date -d "@$old" +%F)"
hm_old="$(date -d "@$old" +%H:%M)"
# 开关看墙钟（本段判据是「当天的墙钟时分」），不参与断言；$TODAY 是注入的业务日
if [ "$past_day" = "$wall_day" ]; then
  pi_plan_sched_add recurring "$(date --iso-8601=seconds)" "$now" "$hm_old" "$HOME/repo" "晨间长期任务" >/dev/null \
    || fail "sched add recurring overdue"
  [ -z "$(pi_plan_sched_due)" ] || fail "recurring 迟到超过窗口不应 due"
  pi_plan_sched_overdue | grep -q "晨间长期任务" || fail "recurring 迟到应进 overdue"
  pi_plan_sched_mark_missed "$(pi_plan_sched_list | awk -F'\t' '{print $1}' | head -1)"
  [ "$(jq -r '.schedules[0].lastFiredDay' "$PI_AUTO_PLAN_FILE")" = "$today" ] || fail "recurring 错过要记 lastFiredDay"
  [ "$(jq -r '.schedules[0].prompt' "$PI_AUTO_PLAN_FILE")" = "晨间长期任务" ] || fail "recurring 错过要保留 prompt"
  [ -z "$(pi_plan_sched_due)" ] || fail "错过当天不该再触发"
  pi_plan_sched_rm --all >/dev/null || fail "sched cleanup (recurring overdue)"
fi

# 投递文案必须带时间语义（被拉起的会话要知道「这是哪条预约、几点、准点还是晚到」）
# 前缀是纯函数，直接断：晚到分钟、每天/一次性说法、以及后面接原任务文本的说明。
pi_plan_sched_add once "$(date -d "@$old" --iso-8601=seconds)" "$old" - "$HOME/repo" "旧任务正文" >/dev/null \
  || fail "sched add for prefix"
pid_prefix="$(pi_plan_sched_list | awk -F'\t' '{print $1}' | head -1)"
pfx="$(pi_plan_sched_prefix "$pid_prefix" once)"
printf '%s' "$pfx" | grep -q '^【pi-auto 预约】' || fail "前缀应以【pi-auto 预约】开头"
printf '%s' "$pfx" | grep -qE '晚到 [0-9]+ 分钟' || fail "前缀应说明晚到多少分钟"
printf '%s' "$pfx" | grep -q '以下是这次预约要干的活' || fail "前缀应交代这是预约带来的活"
# 触发日期/时分：日期走 pi_today（$TODAY），时分只取一次（跨午夜不再判到两天）
prefix_day="$TODAY"
printf '%s' "$pfx" | grep -q "$prefix_day" || fail "前缀应带触发日期"
# 准点（atEpoch=now）：不应说成晚到
pi_plan_sched_rm --all >/dev/null
pi_plan_sched_add once "$(date --iso-8601=seconds)" "$now" - "$HOME/repo" "准点任务" >/dev/null \
  || fail "sched add for prefix (on time)"
pfx2="$(pi_plan_sched_prefix "$(pi_plan_sched_list | awk -F'\t' '{print $1}' | head -1)" once)"
printf '%s' "$pfx2" | grep -q '准点' || fail "准点预约应说准点"
printf '%s' "$pfx2" | grep -q '晚到' && fail "准点预约不许说晚到"
# 每天（recurring）：说法用「每天 HH:MM」（时分只取一次，避免跨分钟边界竞态）
pi_plan_sched_rm --all >/dev/null
prefix_hm="$(date +%H:%M)"
pi_plan_sched_add recurring "$(date --iso-8601=seconds)" "$now" "$prefix_hm" "$HOME/repo" "长期任务" >/dev/null \
  || fail "sched add for prefix (recurring)"
pfx3="$(pi_plan_sched_prefix "$(pi_plan_sched_list | awk -F'\t' '{print $1}' | head -1)" recurring)"
printf '%s' "$pfx3" | grep -q "每天 $prefix_hm" || fail "recurring 前缀应用「每天 HH:MM」"
pi_plan_sched_rm --all >/dev/null || fail "sched cleanup (prefix)"

# 投递件由 fire_schedules 拼：源码里必须真的用上前缀（防回退到光秃任务文本）
grep -q 'pi_plan_sched_prefix' "$HERE/../pi-auto" || fail "fire_schedules 应使用 pi_plan_sched_prefix"

# 预约触发：缺条目 → 加今天到期自删的临时条目
pi_plan_project_touch "$HOME/sched-new"
jq -e --arg d "$today" --arg p "$HOME/sched-new" \
  '.projects[]|select(.dir==$p)|.enabled and .oneoff and (.until==$d)' "$PI_AUTO_PLAN_FILE" >/dev/null \
  || fail "project touch 应建临时条目"
[ "$(pi_projects_list | awk -F'\t' -v d="$HOME/sched-new" '$2==d{print $1}')" = 1 ] || fail "临时条目今天应 enabled"
# 跨天：临时条目删除；长期条目关回去
jq '.projects += [{"dir":"'"$HOME"'/longterm","enabled":true,"prompt":"长期"},
                      {"dir":"'"$HOME"'/longterm-disabled","enabled":false,"prompt":"off 长期"}]' \
  "$PI_AUTO_PLAN_FILE" >"$PI_AUTO_PLAN_FILE.t" && mv "$PI_AUTO_PLAN_FILE.t" "$PI_AUTO_PLAN_FILE"
pi_plan_project_touch "$HOME/longterm-disabled"
jq -e --arg p "$HOME/longterm-disabled" '.projects[]|select(.dir==$p)|.enabled and .schedRevive' "$PI_AUTO_PLAN_FILE" >/dev/null \
  || fail "长期条目预约触发应临时打开并记 schedRevive"
jq '.projects |= map(if .dir|test("(sched-new|longterm-disabled)$") then .until="2020-01-01" else . end)' \
  "$PI_AUTO_PLAN_FILE" >"$PI_AUTO_PLAN_FILE.t" && mv "$PI_AUTO_PLAN_FILE.t" "$PI_AUTO_PLAN_FILE"
pi_plan_tick
jq -e --arg p "$HOME/sched-new" '[.projects[]|select(.dir==$p)]|length==0' "$PI_AUTO_PLAN_FILE" >/dev/null \
  || fail "到期临时条目应被删除"
jq -e --arg p "$HOME/longterm-disabled" '.projects[]|select(.dir==$p)|(.enabled|not) and (.until==null) and (.schedRevive==null)' \
  "$PI_AUTO_PLAN_FILE" >/dev/null || fail "长期条目到期应关回去"
# 过期 until 在项目清单里也视为关
jq '.projects += [{"dir":"'"$HOME"'/expired","enabled":true,"prompt":"","until":"2020-01-01","oneoff":false}]' \
  "$PI_AUTO_PLAN_FILE" >"$PI_AUTO_PLAN_FILE.t" && mv "$PI_AUTO_PLAN_FILE.t" "$PI_AUTO_PLAN_FILE"
[ "$(pi_projects_list | awk -F'\t' -v d="$HOME/expired" '$2==d{print $1}')" = 0 ] || fail "过期 until 应视为关"
# 锁用后不留痕迹
[ ! -e "$PI_AUTO_PLAN_FILE.lockdir" ] || fail "plan.json 锁未释放"


# 收工标记绑定「这份工单」：指纹变了（projects[].prompt 或作用域内 today.prompt 变）⇒ 视为未收工
mkdir -p "$HOME/job"
# 这一段的 fixture 与断言都指「今天」：日期只取一次（前面已取的 $today），
# 否则跨午夜时 fixture 与 pi_retired_today 各取一次 date +%F，同一条断言会判到两天
cat >"$PI_AUTO_PLAN_FILE" <<JSON
{"version":2,"today":{"date":"$today","dir":"","prompt":"今日补充A","hash":"x","deliveredTo":[]},
 "projects":[{"dir":"$HOME/job","enabled":true,"prompt":"需求A"}],"schedules":[]}
JSON
fp="$(pi_job_fingerprint "$HOME/job")"
[ "${#fp}" = 40 ] || fail "job 指纹应是 sha1"
pi_retired_write() { # <promptHash|空>
  mkdir -p "$PI_AUTO_RETIRED_DIR"
  jq -n --arg d "$today" --arg h "$1" --arg s "pi-auto-job-1"     '{date:$d,reason:"agent off",scope:"session",sessionId:$s,pid:123,boot:true,promptHash:$h}' \
    >"$(pi_retired_file "$HOME/job")"
}
pi_retired_write "$fp"
pi_retired_today "$HOME/job" || fail "指纹一致 ⇒ 应判已收工"
# legacy（没有 promptHash）仍按已收工处理
pi_retired_write ""
pi_retired_today "$HOME/job" || fail "legacy 收工标记应仍算已收工"
# 需求变了 ⇒ 视为未收工（同一目录当天要能重新拉起）
pi_retired_write "$fp"
jq '.projects[0].prompt="需求B"' "$PI_AUTO_PLAN_FILE" >"$PI_AUTO_PLAN_FILE.t" && mv "$PI_AUTO_PLAN_FILE.t" "$PI_AUTO_PLAN_FILE"
if pi_retired_today "$HOME/job"; then fail "projects[].prompt 变了仍判已收工"; fi
# 今日补充变了同样唤醒
cat >"$PI_AUTO_PLAN_FILE" <<JSON
{"version":2,"today":{"date":"$today","dir":"$HOME/job","prompt":"今日补充A","hash":"x","deliveredTo":[]},
 "projects":[{"dir":"$HOME/job","enabled":true,"prompt":"需求A"}],"schedules":[]}
JSON
pi_retired_write "$(pi_job_fingerprint "$HOME/job")"
pi_retired_today "$HOME/job" || fail "补充未变 ⇒ 已收工"
jq '.today.prompt="今日补充B"' "$PI_AUTO_PLAN_FILE" >"$PI_AUTO_PLAN_FILE.t" && mv "$PI_AUTO_PLAN_FILE.t" "$PI_AUTO_PLAN_FILE"
if pi_retired_today "$HOME/job"; then fail "今日补充变了仍判已收工"; fi
rm -f "$(pi_retired_file "$HOME/job")"

# ---- 相对时长解析（人侧 CLI 与 agent 工具同口径）----------------------------
[ "$(pi_parse_after 25m)" = 1500 ] || fail "25m"
[ "$(pi_parse_after 90s)" = 90 ] || fail "90s"
[ "$(pi_parse_after 2h)" = 7200 ] || fail "2h"
[ "$(pi_parse_after 150分钟)" = 9000 ] || fail "150分钟"
[ "$(pi_parse_after 1天)" = 86400 ] || fail "1天"
if pi_parse_after bad >/dev/null 2>&1; then fail "bad 应被拒"; fi

# ---- 会话内计时器：CLI 只丢请求文件，不抢写插件独占的权威列表 ----------------
night_dir="$HOME/nightrepo"
mkdir -p "$night_dir" "$PI_AUTO_AGENT_STATE"
printf '{"pid":%s,"cwd":"%s","updatedAt":"2026-12-05T01:00:00Z"}\n' "$$" "$night_dir" >"$PI_AUTO_AGENT_STATE/session-$$.json"
[ "$(pi_timer_session_pid "$night_dir")" = "$$" ] || fail "应认到本目录活着的会话 pid"
if [ -n "$(pi_timer_session_pid "$HOME/elsewhere")" ]; then fail "别的目录不该认到会话"; fi
pi_timer_req "$$" '{"action":"set","dueAt":1,"note":"t","source":"cli"}' || fail "写请求失败"
f="$(ls "$PI_AUTO_AGENT_STATE/timers/req/$$/"*.json 2>/dev/null | head -1)"
[ -n "$f" ] || fail "请求文件应落盘"
[ "$(jq -r .note "$f")" = t ] || fail "请求内容不对"
if [ -e "$PI_AUTO_AGENT_STATE/timers/$$.json" ]; then fail "CLI 不许直接写权威列表"; fi
rm -f "$PI_AUTO_AGENT_STATE/session-$$.json"

# ---- 夜间提醒：只提醒，不写 retired、不当门禁 -------------------------------
mkdir -p "$night_dir"
cat >"$PI_AUTO_PLAN_FILE" <<JSON
{"version":2,"today":{"date":"","dir":"","prompt":"","hash":"","deliveredTo":[]},
 "projects":[{"dir":"$night_dir","enabled":true,"prompt":"夜间"}],"schedules":[]}
JSON
PI_AUTO_NIGHT_REMIND=0 pi_night_remind
[ -z "$(ls -A "$PI_AUTO_STATE_DIR/night" 2>/dev/null)" ] || fail "PI_AUTO_NIGHT_REMIND=0 应该完全不动"
# 已收工 ⇒ 只记 marker（明天不再重复提醒），不动 retired/会话
# marker 的日期只取一次再复用：lib 与断言各取一次 date +%F，跨午夜时同一条会判到两天（夜间偶发 rc=1）
night_marker="$PI_AUTO_STATE_DIR/night/$(pi_slug_for "$night_dir").$TODAY"
pi_retired_set "$night_dir" "test"
PI_AUTO_NIGHT_REMIND=00:00 pi_night_remind
[ -e "$night_marker" ] || fail "已收工的目录应记 marker 防重复"
[ -e "$(pi_retired_file "$night_dir")" ] || fail "夜间提醒不许清 retired"
# 没有活着的托管会话 ⇒ 不记 marker（等它真在跑的那个 tick 再提醒）
pi_retired_clear "$night_dir"
rm -f "$night_marker"
PI_AUTO_NIGHT_REMIND=00:00 pi_night_remind
if [ -e "$night_marker" ]; then fail "没有托管会话时不该记 marker"; fi

# ---- 交棒兜底：宣布了 handoff 但进程在派发前就没了 --------------------------
renew_dir="$HOME/renew-repo"
mkdir -p "$renew_dir/.pi/plans"
touch "$renew_dir/AGENTS.md" "$renew_dir/TODO.md"
dead_pid=999997          # 不可能存在的 pid（kill -0 必失败）
day="$TODAY"
now="$(date -Iseconds)"
mk_state() { # <pid> <phase> <day> <boot> <file> [updatedAt]
  jq -n --arg pid "$1" --arg dir "$renew_dir" --arg ph "$2" --arg d "$3" --argjson boot "$4" \
    --arg t "$now" --arg u "${6:-$now}" '{pid:($pid|tonumber),cwd:$dir,slug:"renew-repo",sessionId:"s",boot:$boot,
      keepAlive:($ph=="renew"),rounds:3,outcome:"completed",phase:$ph,startedAt:$t,updatedAt:$u,
      renewDate:$d,renewCount:1,renewDone:["完成批次一：lane A/B 收口"],lastRenewAt:$t}' > "$5"
}
mk_state "$dead_pid" renew "$day" true "$PI_AUTO_AGENT_STATE/session-$dead_pid.json"
brief="$(pi_renew_pending "$renew_dir" || true)"
case "$brief" in *交棒兜底*) : ;; *) fail "待兜底的交棒状态应产出 brief（实际：$brief）" ;; esac
case "$brief" in *"完成批次一：lane A/B 收口"*) : ;; *) fail "brief 必须带「已完成（不要重做）」清单" ;; esac
case "$brief" in *AGENTS.md*) : ;; *) fail "brief 应给单一出处指针" ;; esac

pi_renew_mark "$renew_dir"
[ "$(jq -r '.renewFallbackAt // empty' "$PI_AUTO_AGENT_STATE/session-$dead_pid.json")" != "" ] || fail "兜底后要打 renewFallbackAt"
pi_renew_pending "$renew_dir" >/dev/null && fail "同一份状态不该被兜底注入两次"

# 活着 / 非 renew / 不是今天 / 非托管：都不兜底
alive_pid=$$
mk_state "$alive_pid" renew "$day" true "$PI_AUTO_AGENT_STATE/session-$alive_pid.json"
pi_renew_pending "$renew_dir" >/dev/null && fail "活着的会话自己会交棒，不许兜底"
rm -f "$PI_AUTO_AGENT_STATE/session-$alive_pid.json"
mk_state 999998 settle "$day" true "$PI_AUTO_AGENT_STATE/session-999998.json"
pi_renew_pending "$renew_dir" >/dev/null && fail "phase=settle 不是待交棒"
rm -f "$PI_AUTO_AGENT_STATE/session-999998.json"
mk_state 999999 renew "2020-01-01" true "$PI_AUTO_AGENT_STATE/session-999999.json"
pi_renew_pending "$renew_dir" >/dev/null && fail "跨天的旧交棒状态不该兜底"
rm -f "$PI_AUTO_AGENT_STATE/session-999999.json"
mk_state 999996 renew "$day" false "$PI_AUTO_AGENT_STATE/session-999996.json"
pi_renew_pending "$renew_dir" >/dev/null && fail "手开会话不归 daemon 兜底"
rm -f "$PI_AUTO_AGENT_STATE/session-999996.json"

# ---- 交棒停滞（第二支）：pid 还活着，但宣布 phase=renew 后 updatedAt 再不推进 ------
# 场景：handoff 被拒/被取消，插件已撤计时器、扣信箱、撤 idle ⇒ 没人再叫醒它（P1-2）。
stale_at="$(date -Iseconds -d '1 hour ago')"
nudge_log="$TMP/nudge.log"; : >"$nudge_log"
cat >"$TMP/mailbox-send" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$NUDGE_OUT"
printf '[mailbox] → 1 条\n'
SH
chmod +x "$TMP/mailbox-send"
export NUDGE_OUT="$nudge_log"
export PI_AUTO_MAILBOX_SEND="$TMP/mailbox-send"
sleep 300 &
sleeper=$!
stall_file="$PI_AUTO_AGENT_STATE/session-$sleeper.json"
mk_state "$sleeper" renew "$day" true "$stall_file" "$stale_at"
pi_renew_pending "$renew_dir" >/dev/null && fail "活着的会话不许吃兜底 brief（那是 pid 已死才补的）"
pi_renew_match "$renew_dir" "$stall_file" stall || fail "活着但停滞应命中 stall 支"
pi_renew_stall_nudge "$renew_dir" || fail "第一次停滞应递 nudge"
[ "$(wc -l <"$nudge_log")" = 1 ] || fail "停滞 nudge 第一次应投递（实际 $(wc -l <"$nudge_log") 条）"
grep -q '交棒没发生' "$nudge_log" || fail "nudge 文案要说明「交棒没发生」"
jq -e '.renewNudgeAt' "$stall_file" >/dev/null || fail "递过 nudge 要打 renewNudgeAt"
pi_renew_stall_nudge "$renew_dir" && fail "第二次不该再递（renewNudgeAt 已记，只做一次）"
[ "$(wc -l <"$nudge_log")" = 1 ] || fail "第二次不许重复投递"
# updatedAt 是新的（真的在推进）⇒ 不是在停滞，不许打扰
jq 'del(.renewNudgeAt)' "$stall_file" >"$stall_file.t" && mv "$stall_file.t" "$stall_file"
mk_state "$sleeper" renew "$day" true "$stall_file" "$now"
pi_renew_stall_nudge "$renew_dir" && fail "状态在推进的活会话不该收停滞 nudge"
# PI_AUTO_RENEW_STALL_MIN=0 = 关（只认 pid 已死那支）
mk_state "$sleeper" renew "$day" true "$stall_file" "$stale_at"
PI_AUTO_RENEW_STALL_MIN=0 pi_renew_stall_nudge "$renew_dir" && fail "STALL_MIN=0 应关闭停滞支"
[ "$(wc -l <"$nudge_log")" = 1 ] || fail "关闭时不该投递"
# 杀掉 sleeper：pid 已死 ⇒ stall 不命中、老支照旧给 brief（旧分支不回退）
kill "$sleeper" 2>/dev/null || true
wait "$sleeper" 2>/dev/null || true
pi_renew_match "$renew_dir" "$stall_file" stall && fail "pid 已死不该命中 stall 支"
pi_renew_stall_nudge "$renew_dir" && fail "pid 已死不归停滞支管（走兜底 brief）"
dead_file="$PI_AUTO_AGENT_STATE/session-999993.json"
mk_state 999993 renew "$day" true "$dead_file" "$stale_at"
[ -n "$(pi_renew_pending "$renew_dir" || true)" ] || fail "pid 已死的兜底 brief 不许因为新支失效"
case "$(pi_renew_pending "$renew_dir" || true)" in *交棒兜底*) : ;; *) fail "老支文案仍在" ;; esac
rm -f "$dead_file" "$stall_file"

# ---- 停滞 nudge 投递失败：打 renewNudgeFailAt + 一个 stall 窗口内不重试（不每 tick 刷 ALERT）----
cat >"$TMP/mailbox-send-fail" <<'SH'
#!/usr/bin/env bash
# 必然失败：没有 mailbox-send / 名册无在线会话都是这一种
printf 'no such session\n' >&2
exit 1
SH
chmod +x "$TMP/mailbox-send-fail"
sleep 300 &
failer=$!
fail_file="$PI_AUTO_AGENT_STATE/session-$failer.json"
mk_state "$failer" renew "$day" true "$fail_file" "$stale_at"
alerts_before=0; [ -f "$PI_AUTO_ALERTS" ] && alerts_before=$(wc -l <"$PI_AUTO_ALERTS")
if PI_AUTO_MAILBOX_SEND="$TMP/mailbox-send-fail" pi_renew_stall_nudge "$renew_dir"; then
  fail "nudge 没递出去时必须非 0（否则 tick 里当成已处理）"
fi
[ -n "$(jq -r '.renewNudgeFailAt // empty' "$fail_file")" ] || fail "递失败要打 renewNudgeFailAt"
[ -z "$(jq -r '.renewNudgeAt // empty' "$fail_file")" ] || fail "递失败不能算「已递过」"
alerts_after_fail=0; [ -f "$PI_AUTO_ALERTS" ] && alerts_after_fail=$(wc -l <"$PI_AUTO_ALERTS")
[ "$alerts_after_fail" -gt "$alerts_before" ] || fail "首次失败要留一条告警"
# 紧接着下一次（无新事件）：退避窗口内不重试，不刷告警
if PI_AUTO_MAILBOX_SEND="$TMP/mailbox-send-fail" pi_renew_stall_nudge "$renew_dir"; then
  fail "退避窗口内不该重试（rc 仍应非 0）"
fi
[ "$(wc -l <"$PI_AUTO_ALERTS")" = "$alerts_after_fail" ] || fail "退避窗口内不许再刷 ALERT（每 tick 一条）"
[ "$(jq -r '.renewNudgeFailAt // empty' "$fail_file")" != "" ] || fail "退避标记不许被重试抹掉"
kill "$failer" 2>/dev/null || true
wait "$failer" 2>/dev/null || true
rm -f "$fail_file"

# 外部依赖预检：jq 在 ⇒ 通过；jq 不在 ⇒ 非 0 + 落 alerts.log（不许像以前那样静默空转）
pi_require_jq || fail "有 jq 时 pi_require_jq 必须通过"
before=0; [ -f "$PI_AUTO_ALERTS" ] && before=$(wc -l <"$PI_AUTO_ALERTS")
PATH=/nonexistent pi_require_jq >/dev/null 2>&1 && fail "缺 jq 时 pi_require_jq 必须失败"
after=0; [ -f "$PI_AUTO_ALERTS" ] && after=$(wc -l <"$PI_AUTO_ALERTS")
[ "$after" -gt "$before" ] || fail "缺 jq 要落 alerts.log（响亮失败，不是静默降级）"
case "$(tail -1 "$PI_AUTO_ALERTS")" in *jq*) : ;; *) fail "alerts.log 要写明缺 jq（实际：$(tail -1 "$PI_AUTO_ALERTS"))" ;; esac

# 拉起锁：同目录互斥（防 daemon tick 与人工 sync 双拉起）、释放后可重拿、不串目录
lock_dir="$TMP/lockproj"; mkdir -p "$lock_dir"
pi_launch_lock_acquire "$lock_dir" || fail "第一次拿拉起锁"
[ "$PI_AUTO_LOCK_FD" = 9 ] || fail "拉起锁要固定 fd 9（tmux 靠 9>&- 不继承）"
# 另一个进程模拟并发 sync：必须拿不到
bash -c '. "$1"; pi_launch_lock_acquire "$2"' _ "$HERE/../lib.sh" "$lock_dir" && fail "并发进程不该拿到同目录拉起锁"
pi_launch_lock_release
[ -z "$PI_AUTO_LOCK_FD" ] || fail "释放后要清空锁标记"
bash -c '. "$1"; pi_launch_lock_acquire "$2"' _ "$HERE/../lib.sh" "$lock_dir" || fail "释放后应能重拿"
mkdir -p "$TMP/lockproj2"
pi_launch_lock_acquire "$TMP/lockproj2" || fail "不同目录的锁不该互相阻塞"
pi_launch_lock_acquire "$TMP/lockproj2" || fail "持有锁时重复 acquire 要幂等"
pi_launch_lock_release

# pi_cleanup：一次 jq 取全量 + 坏 JSON 逐件兜底（2026-12-07 重写）——五态行为与旧逐件 jq 相同
cl="$PI_AUTO_AGENT_STATE"; mkdir -p "$cl"
mk_state_file() { printf '%s' "$2" >"$cl/$1"; }
state_day="$(date +%F)"
live_pid="$$"                                   # 本测试进程：一定活着
dead_pid="999997"                               # 不可能存在的 pid
mk_state_file session-live.json "{\"pid\":$live_pid}"
mk_state_file session-dead-old.json "{\"pid\":$dead_pid}"
mk_state_file session-dead-fresh.json "{\"pid\":$dead_pid}"
mk_state_file session-nopid.json '{"cwd":"/x"}'
mk_state_file session-bad.json '{not json'
touch -d "$(date -d "$state_day -2 days" +%F) 12:00" "$cl/session-dead-old.json"
pi_cleanup
[ -f "$cl/session-live.json" ] || fail "活 pid 的状态文件必须保留"
[ -f "$cl/session-dead-fresh.json" ] || fail "死 pid 的崩溃残留当天要留（供排查）"
[ -e "$cl/session-dead-old.json" ] && fail "死 pid 且超过 1440 分钟的状态文件要删"
[ -e "$cl/session-nopid.json" ] && fail "缺 pid 的状态文件要删"
[ -e "$cl/session-bad.json" ] && fail "坏 JSON（解析不出 pid）要删"
rm -f "$cl"/session-*.json

# 日志轮转：跨天文件必须被 gzip 快照 + 原地截断（写者 fd 不被 rename 掉），当日小文件不动
logdir="$TMP/rotlogs"; mkdir -p "$logdir"
# mtime 是墙钟事实（lib 用它跟系统日期比），所以固定值要挂在墙钟日上，不跟注入的 $TODAY 走
printf 'old\n' >"$logdir/session-a.log"; touch -d '2026-05-01 12:00' "$logdir/session-a.log"
printf 'today\n' >"$logdir/session-b.log"; touch -d "$wall_day 12:00" "$logdir/session-b.log"
LOG_DIR="$logdir" pi_trim_logs >/dev/null || fail "pi_trim_logs 返回非 0"
[ -s "$logdir/session-a.log" ] && fail "跨天日志要原地截断为 0 字节"
[ -f "$logdir/session-b.log" ] || fail "当日小文件不该被动"
ls "$logdir"/archive/session-a-*.log.gz >/dev/null 2>&1 || fail "要留下 gzip 快照"
zcat "$logdir"/archive/session-a-*.log.gz | grep -q old || fail "快照要含原内容"
# daily 门槛：已经轮转过的文件当天不再被再包一次（marker 落盘）
# marker 的日期直接复用注入口径（不再各取一次 date +%F）
trim_day="$TODAY"
printf 'again\n' >"$logdir/session-c.log"; touch -d "$(date -d "$wall_day -2 days" +%F) 12:00" "$logdir/session-c.log"
LOG_DIR="$logdir" pi_trim_logs_daily
[ -e "$PI_AUTO_STATE_DIR/.trim-$trim_day" ] || fail "当日 marker 要落盘（防一天多次跑）"

# unit 模板：网关依赖靠 install 时替换（不许写死 litellm-proxy.service）；要有看门狗与熔断
tmpl="$HERE/../systemd/pi-auto.service"
grep -q 'network-online.target@GATEWAY_UNIT@' "$tmpl" || fail "unit 模板要留 @GATEWAY_UNIT@ 占位"
grep -q 'litellm-proxy.service' "$tmpl" && fail "unit 模板不许写死网关 unit 名（换机器会起不来）"
grep -q 'WatchdogSec=300' "$tmpl" || fail "unit 要开看门狗"
grep -q 'StartLimitBurst=5' "$tmpl" || fail "unit 要熔断（缺 jq 不许无限重启）"

# 日志轮转不再靠独立 timer；历史死件一并退役
ls "$HERE/../systemd/" | grep -q 'trim-logs' && fail "退役的 trim-logs unit 模板要删掉"
ls "$HERE/../systemd/" | grep -q 'limbus-morning' && fail "死件 limbus-morning unit 模板要删掉"

echo "lib.sh gate: OK"
