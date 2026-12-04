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
jq --arg d "$today" --arg p "今天补一件事" --arg h "$(pi_plan_hash "今天补一件事")" \
  '.today={date:$d,prompt:$p,hash:$h,deliveredTo:[]}' "$PI_AUTO_PLAN_FILE" >"$PI_AUTO_PLAN_FILE.t" && mv "$PI_AUTO_PLAN_FILE.t" "$PI_AUTO_PLAN_FILE"
pi_plan_tick
[ "$(pi_plan_today_prompt)" = "今天补一件事" ] || fail "today prompt"
pi_plan_delivered "$HOME/repo" && fail "should not be delivered yet"
pi_plan_mark_delivered "$HOME/repo"
pi_plan_delivered "$HOME/repo" || fail "mark delivered"
# 改文案 → hash 变 → 重新投递
jq '.today.prompt="换了一件事"' "$PI_AUTO_PLAN_FILE" >"$PI_AUTO_PLAN_FILE.t" && mv "$PI_AUTO_PLAN_FILE.t" "$PI_AUTO_PLAN_FILE"
pi_plan_tick
pi_plan_delivered "$HOME/repo" && fail "prompt change should reset deliveredTo"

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

echo "lib.sh gate: OK"
