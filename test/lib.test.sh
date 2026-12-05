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
# shellcheck source=../lib.sh
. "$HERE/../lib.sh"

fail() { echo "FAIL: $*" >&2; exit 1; }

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
today="$(date +%F)"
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
today="$(date +%F)"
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
cat >"$PI_AUTO_PLAN_FILE" <<JSON
{"version":2,"today":{"date":"$(date +%F)","dir":"","prompt":"今日补充A","hash":"x","deliveredTo":[]},
 "projects":[{"dir":"$HOME/job","enabled":true,"prompt":"需求A"}],"schedules":[]}
JSON
fp="$(pi_job_fingerprint "$HOME/job")"
[ "${#fp}" = 40 ] || fail "job 指纹应是 sha1"
pi_retired_write() { # <promptHash|空>
  mkdir -p "$PI_AUTO_RETIRED_DIR"
  jq -n --arg d "$(date +%F)" --arg h "$1" --arg s "pi-auto-job-1"     '{date:$d,reason:"agent off",scope:"session",sessionId:$s,pid:123,boot:true,promptHash:$h}' \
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
{"version":2,"today":{"date":"$(date +%F)","dir":"$HOME/job","prompt":"今日补充A","hash":"x","deliveredTo":[]},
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
pi_retired_set "$night_dir" "test"
PI_AUTO_NIGHT_REMIND=00:00 pi_night_remind
[ -e "$PI_AUTO_STATE_DIR/night/$(pi_slug_for "$night_dir").$(date +%F)" ] || fail "已收工的目录应记 marker 防重复"
[ -e "$(pi_retired_file "$night_dir")" ] || fail "夜间提醒不许清 retired"
# 没有活着的托管会话 ⇒ 不记 marker（等它真在跑的那个 tick 再提醒）
pi_retired_clear "$night_dir"
rm -f "$PI_AUTO_STATE_DIR/night/$(pi_slug_for "$night_dir").$(date +%F)"
PI_AUTO_NIGHT_REMIND=00:00 pi_night_remind
if [ -e "$PI_AUTO_STATE_DIR/night/$(pi_slug_for "$night_dir").$(date +%F)" ]; then fail "没有托管会话时不该记 marker"; fi

# ---- 交棒兜底：宣布了 handoff 但进程在派发前就没了 --------------------------
renew_dir="$HOME/renew-repo"
mkdir -p "$renew_dir/.pi/plans"
touch "$renew_dir/AGENTS.md" "$renew_dir/TODO.md"
dead_pid=999997          # 不可能存在的 pid（kill -0 必失败）
day="$(date +%F)"
now="$(date -Iseconds)"
mk_state() { # <pid> <phase> <day> <boot> <file>
  jq -n --arg pid "$1" --arg dir "$renew_dir" --arg ph "$2" --arg d "$3" --argjson boot "$4" \
    --arg t "$now" '{pid:($pid|tonumber),cwd:$dir,slug:"renew-repo",sessionId:"s",boot:$boot,
      keepAlive:($ph=="renew"),rounds:3,outcome:"completed",phase:$ph,startedAt:$t,updatedAt:$t,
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

echo "lib.sh gate: OK"
