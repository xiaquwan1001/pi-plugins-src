#!/usr/bin/env bash
# 预约（schedules）端到端门禁：CLI 入口写 plan.json → daemon/sync 到点触发 →
# once 消费即清理 / recurring prompt 长期保留 / 临时 projects 条目到期自清。
# 全程 PI_AUTO_DRY_LAUNCH=1：只记录「将会拉起谁」，不起 tmux、不连网关。
set -uo pipefail
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -- "$HERE/.." && pwd)"
TMP="$(mktemp -d)"
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT

export HOME="$TMP/home"
mkdir -p "$HOME/repo"
export PI_AUTO_AGENT_STATE="$TMP/state"
export PI_AUTO_STATE_DIR="$TMP/run"
export PI_AUTO_LOG_DIR="$TMP/logs"
export PI_AUTO_PLAN_FILE="$TMP/state/plan.json"
export PI_AUTO_DRY_LAUNCH=1
export PI_AUTO_PROJECTS_FILE="$TMP/projects.conf"
PA="$ROOT/pi-auto"

fail() { echo "FAIL: $*" >&2; exit 1; }
sched_len() { jq -r '(.schedules // []) | length' "$PI_AUTO_PLAN_FILE"; }

# 0) 空列表
out="$("$PA" schedule list)" || fail "schedule list 退出非 0"
printf '%s' "$out" | grep -q '没有预约' || fail "空列表文案"
[ "$(jq -r '.version' "$PI_AUTO_PLAN_FILE")" = 2 ] || fail "migrate 应写 version=2"
[ "$(jq -r '.schedules|type' "$PI_AUTO_PLAN_FILE")" = array ] || fail "migrate 应有 schedules 数组"

# 1) 一次性预约（未来）：条目不 due，prompt 原样在 plan.json
out="$("$PA" schedule once "明天 07:40" "一次性跑批任务")"
id_once="$(printf '%s' "$out" | sed -n 's/^已预约 \(sch-[^：]*\)：.*/\1/p')"
printf '%s' "$id_once" | grep -q '^sch-' || fail "once 应返回 id（实际：$id_once）"
[ "$(jq -r --arg id "$id_once" '.schedules[]|select(.id==$id)|.mode' "$PI_AUTO_PLAN_FILE")" = once ] || fail "mode=once"
[ "$(jq -r --arg id "$id_once" '.schedules[]|select(.id==$id)|.prompt' "$PI_AUTO_PLAN_FILE")" = "一次性跑批任务" ] || fail "once prompt"
out="$("$PA" sync -n)"
due="$(printf '%s' "$out" | awk '/到点预约/{f=1;next} f&&NF')"
[ -z "$due" ] || fail "未到点不应 due（实际：$due）"
[ "$(jq -r '.projects|length' "$PI_AUTO_PLAN_FILE")" = 0 ] || fail "预约不应提前改 projects"

# 2) 长期预约：prompt 长期保留 + 每天 time
out="$("$PA" schedule daily "07:40" "长期需求（每天跑）")"
id_rec="$(printf '%s' "$out" | sed -n 's/^已预约 \(sch-[^：]*\)：.*/\1/p')"
[ "$(jq -r --arg id "$id_rec" '.schedules[]|select(.id==$id)|.mode' "$PI_AUTO_PLAN_FILE")" = recurring ] || fail "mode=recurring"
[ "$(jq -r --arg id "$id_rec" '.schedules[]|select(.id==$id)|.time' "$PI_AUTO_PLAN_FILE")" = 07:40 ] || fail "recurring time"
out="$("$PA" schedule list)"
printf '%s' "$out" | grep -q '每天 07:40' || fail "list 应显示每天时刻"

# 3) off / on / rm
"$PA" schedule off "$id_rec" >/dev/null || fail "schedule off"
[ "$(jq -r --arg id "$id_rec" '.schedules[]|select(.id==$id)|.enabled' "$PI_AUTO_PLAN_FILE")" = false ] || fail "off 未落盘"
"$PA" schedule on "$id_rec" >/dev/null || fail "schedule on"
"$PA" schedule rm "$id_once" >/dev/null || fail "schedule rm"
[ "$(sched_len)" = 1 ] || fail "rm 只删指定条目"

# 4) 到点触发（once，时点设为过去）：dry-launch + 条目消费即删除 + 临时项目条目 + 清 retired
"$PA" schedule rm --all >/dev/null
# 直接造一条已到点的一次性预约（等价 agent 写入 atEpoch 低于 now 的条目）
now="$(date +%s)"
past="$((now - 120))"
jq --arg id "sch-test-once" --arg at "$(date -d "@$past" --iso-8601=seconds)" --argjson ep "$past" \
   --arg dir "$HOME/repo" '
  .schedules = ((.schedules // []) + [{id:$id, dir:$dir, mode:"once", prompt:"到点跑批",
    enabled:true, at:$at, atEpoch:$ep, time:null, createdAt:$at, firedAt:null, lastFiredDay:null}])' \
   "$PI_AUTO_PLAN_FILE" >"$PI_AUTO_PLAN_FILE.t" && mv "$PI_AUTO_PLAN_FILE.t" "$PI_AUTO_PLAN_FILE"
"$PA" sync >/dev/null 2>&1 || fail "sync 返回非 0"
grep -q 'dry-launch.*repo' "$PI_AUTO_LOG_DIR/runner.log" || fail "到点应触发 dry-launch"
[ "$(sched_len)" = 0 ] || fail "once 触发后条目应从 plan.json 删除（消费即清理）"
grep -q '一次性.*已从 plan.json 删除' "$PI_AUTO_LOG_DIR/runner.log" || fail "应记录消费日志"
jq -e --arg d "$HOME/repo" --arg today "$(date +%F)" \
  '.projects[]|select(.dir==$d)|.enabled and .oneoff and (.until==$today)' "$PI_AUTO_PLAN_FILE" >/dev/null \
  || fail "触发应建今天到期自删的临时项目条目"
[ ! -f "$PI_AUTO_AGENT_STATE/retired/$(basename "$HOME")-repo.json" ] || fail "触发应清掉 retired"
# once 触发后条目已删 ⇒ 不会再被「预约」触发（目录当天仍由 projects 条目续接，属预期）
before="$(grep -c '预约到点' "$PI_AUTO_LOG_DIR/runner.log")"
"$PA" sync >/dev/null 2>&1
[ "$(grep -c '预约到点' "$PI_AUTO_LOG_DIR/runner.log")" = "$before" ] || fail "once 不应重复触发"

# 4b) 时间语义：晚到在窗口内的预约 ⇒ 投递件带「【pi-auto 预约】… 晚到 N 分钟」
rm -f "$PI_AUTO_LOG_DIR/runner.log"
now="$(date +%s)"
late_epoch="$((now - 600))"
jq --arg id "sch-test-late" --arg at "$(date -d "@$late_epoch" --iso-8601=seconds)" --argjson ep "$late_epoch" \
   --arg dir "$HOME/repo" '
  .schedules = ((.schedules // []) + [{id:$id, dir:$dir, mode:"once", prompt:"晚到的跑批",
    enabled:true, at:$at, atEpoch:$ep, time:null, createdAt:$at, firedAt:null, lastFiredDay:null}])' \
   "$PI_AUTO_PLAN_FILE" >"$PI_AUTO_PLAN_FILE.t" && mv "$PI_AUTO_PLAN_FILE.t" "$PI_AUTO_PLAN_FILE"
"$PA" sync >/dev/null 2>&1 || fail "sync late once"
grep -q '【pi-auto 预约】' "$PI_AUTO_LOG_DIR/runner.log" || fail "投递件应带【pi-auto 预约】前缀"
grep -q 'late=10m\|late=11m' "$PI_AUTO_LOG_DIR/runner.log" || fail "日志应记晚到分钟数"
[ "$(sched_len)" = 0 ] || fail "窗口内的一次性预约触发后同样消费即清理"

# 4c) 迟到超过窗口的预约：不跑，标成「错过」（once=停用但留条目）
rm -f "$PI_AUTO_LOG_DIR/runner.log"
stale_epoch="$((now - 200 * 60))"
jq --arg id "sch-test-stale" --arg at "$(date -d "@$stale_epoch" --iso-8601=seconds)" --argjson ep "$stale_epoch" \
   --arg dir "$HOME/repo" '
  .schedules = [{id:$id, dir:$dir, mode:"once", prompt:"三天前就该跑的任务",
    enabled:true, at:$at, atEpoch:$ep, time:null, createdAt:$at, firedAt:null, lastFiredDay:null}]' \
   "$PI_AUTO_PLAN_FILE" >"$PI_AUTO_PLAN_FILE.t" && mv "$PI_AUTO_PLAN_FILE.t" "$PI_AUTO_PLAN_FILE"
"$PA" sync >/dev/null 2>&1 || fail "sync stale once"
grep -q '预约错过' "$PI_AUTO_LOG_DIR/runner.log" || fail "过期预约应记日志"
! grep -q '预约到点' "$PI_AUTO_LOG_DIR/runner.log" || fail "过期预约不应按到点触发"
! grep -q '【pi-auto 预约】' "$PI_AUTO_LOG_DIR/runner.log" || fail "过期预约不应投递任务件"
jq -e '.schedules[0] | (.enabled|not) and (.missedAt != null) and (.prompt == "三天前就该跑的任务")' \
  "$PI_AUTO_PLAN_FILE" >/dev/null || fail "过期预约应停用+留条目+记 missedAt"
out="$("$PA" schedule list)"
printf '%s' "$out" | grep -q '错过' || fail "schedule list 应显示错过"
# 重新 on：清 missedAt 并重新起算（否则一开就又错过）
"$PA" schedule on "sch-test-stale" >/dev/null || fail "schedule on stale"
jq -e --argjson now "$(date +%s)" '.schedules[0] | .enabled and (.missedAt == null) and (.atEpoch >= $now - 2)' \
  "$PI_AUTO_PLAN_FILE" >/dev/null || fail "重新 on 应清 missedAt 并重新起算"
"$PA" schedule rm --all >/dev/null

# 5) recurring 到点触发：prompt 保留、当天只触发一次
rm -f "$PI_AUTO_LOG_DIR/runner.log"
hm="$(date +%H:%M)"
jq --arg dir "$HOME/repo" --arg hm "$hm" '
  .schedules = [{id:"sch-test-rec", dir:$dir, mode:"recurring", prompt:"长期需求（每天跑）",
    enabled:true, at:"", atEpoch:0, time:$hm, createdAt:"", firedAt:null, lastFiredDay:null}]' \
  "$PI_AUTO_PLAN_FILE" >"$PI_AUTO_PLAN_FILE.t" && mv "$PI_AUTO_PLAN_FILE.t" "$PI_AUTO_PLAN_FILE"
"$PA" sync >/dev/null 2>&1 || fail "sync recurring"
grep -q 'dry-launch' "$PI_AUTO_LOG_DIR/runner.log" || fail "recurring 到点应触发"
[ "$(jq -r '.schedules[0].lastFiredDay' "$PI_AUTO_PLAN_FILE")" = "$(date +%F)" ] || fail "recurring lastFiredDay"
[ "$(jq -r '.schedules[0].prompt' "$PI_AUTO_PLAN_FILE")" = "长期需求（每天跑）" ] || fail "recurring prompt 必须保留（不改就不变）"
"$PA" sync >/dev/null 2>&1
[ "$(grep -c '预约到点' "$PI_AUTO_LOG_DIR/runner.log")" = 1 ] || fail "recurring 当天不应重复触发"

# 5b) 今日补充作用域：无作用域必须报用法（防单个项目简报广播）；-C / --all 落盘正确
out="$("$PA" plan today "无作用域文本" 2>&1)"; rc=$?
[ "$rc" = 2 ] || fail "plan today 无作用域应退出 2（实际 $rc）"
printf '%s' "$out" | grep -q '用法' || fail "应打印用法"
[ -z "$(jq -r '.today.prompt' "$PI_AUTO_PLAN_FILE")" ] || fail "无作用域不许写盘"
"$PA" plan today -C "$HOME/repo" "只给 repo" >/dev/null || fail "plan today -C"
[ "$(jq -r '.today.dir' "$PI_AUTO_PLAN_FILE")" = "$HOME/repo" ] || fail "today.dir 未落盘"
# shellcheck source=/dev/null
. "$ROOT/lib.sh"
[ "$(pi_plan_today_for "$HOME/repo")" = "只给 repo" ] || fail "作用域内应收到"
[ -z "$(pi_plan_today_for "$HOME/other")" ] || fail "作用域外不许收到"
"$PA" plan today --all "全体" >/dev/null || fail "plan today --all"
[ "$(jq -r '.today.dir' "$PI_AUTO_PLAN_FILE")" = "" ] || fail "--all 应清作用域"
[ "$(pi_plan_today_for "$HOME/other")" = "全体" ] || fail "广播应投给所有项目"
"$PA" plan today "" >/dev/null || fail "plan today 清空"
[ -z "$(jq -r '.today.prompt' "$PI_AUTO_PLAN_FILE")" ] || fail "清空后 prompt 应为空"

# 6) 临时条目跨天自清：把 until 设成过期 → tick 删除条目并保留长期条目
jq '.projects += [{"dir":"'"$HOME"'/longterm","enabled":true,"prompt":"长期"},{"dir":"'"$HOME"'/revive","enabled":false,"prompt":"被预约临时打开"}]' \
  "$PI_AUTO_PLAN_FILE" >"$PI_AUTO_PLAN_FILE.t" && mv "$PI_AUTO_PLAN_FILE.t" "$PI_AUTO_PLAN_FILE"
# shellcheck source=/dev/null
. "$ROOT/lib.sh"
pi_plan_tick >/dev/null
[ "$(jq -r --arg d "$HOME/repo" '[.projects[]|select(.dir==$d)]|length' "$PI_AUTO_PLAN_FILE")" = 1 ] \
  || fail "仓库临时条目今天应保留"
jq '.projects |= map(if .oneoff then .until="2020-01-01" else . end)' "$PI_AUTO_PLAN_FILE" >"$PI_AUTO_PLAN_FILE.t" \
  && mv "$PI_AUTO_PLAN_FILE.t" "$PI_AUTO_PLAN_FILE"
pi_plan_tick >/dev/null
[ "$(jq -r --arg d "$HOME/repo" '[.projects[]|select(.dir==$d)]|length' "$PI_AUTO_PLAN_FILE")" = 0 ] \
  || fail "到期临时条目应被删除"
[ "$(jq -r --arg d "$HOME/longterm" '.projects[]|select(.dir==$d)|.enabled' "$PI_AUTO_PLAN_FILE")" = true ] \
  || fail "长期条目不受影响"

# 7) 锁不留残留
[ ! -e "$PI_AUTO_PLAN_FILE.lockdir" ] || fail "plan.json 锁未释放"

echo "schedule gate: OK"
