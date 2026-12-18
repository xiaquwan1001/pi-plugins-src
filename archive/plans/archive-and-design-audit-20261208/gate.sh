#!/usr/bin/env bash
# 第 7 轮审计 gate（2026-12-08）：远端归档标记核查 + 本地插件设计审计。
#
# 用法：
#   bash .pi/plans/archive-and-design-audit-20261208/gate.sh --list
#   bash .pi/plans/archive-and-design-audit-20261208/gate.sh --lane <name>
#   bash .pi/plans/archive-and-design-audit-20261208/gate.sh --lane all [--fast]
# 三态退出：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。
#
# 本轮只读审计 ⇒ gate 判的是「审计本身可复查」：每份报告的结构/证据密度/无占位，
# 以及「过程确实没动产品代码」（工作树只允许出现本 slug 内的 REPORT.md）。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; cd "$ROOT" || exit 1
SLUG=".pi/plans/archive-and-design-audit-20261208"
LANES_ALL="remote-archive design-session design-io publish-surface"
GATE_LABEL_WIDTH=34 GATE_LOG_PREFIX=aad GATE_KILL_AFTER=10
source "$ROOT/scripts/gate-lib.sh"
GATE_ID_PREFIX="A:"

FAST=0; LANE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --lane) LANE="${2:-}"; shift 2 ;;
    --fast) FAST=1; shift ;;
    --list) echo "$LANES_ALL" | tr ' ' '\n'; exit 0 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done
[ -n "$LANE" ] || { echo "需要 --lane <name>（--list 看可选值）" >&2; exit 1; }

# count_re <file> <ere>：统计命中行数（0 命中时 grep 返回 1，别让 set -e 类语义炸掉调用点）。
count_re(){ grep -cE "$2" "$1" 2>/dev/null || true; }

# 一份 lane REPORT 的通用判据：结构 + 证据密度 + 无占位。
check_report() {
  local lane="$1" f="$SLUG/lanes/$1/REPORT.md"
  if [ ! -s "$f" ]; then bad "report 存在: $lane"; return; fi
  ok "report 存在: $lane" "$(wc -l <"$f") 行"

  local miss=""
  for h in '^## 结论' '^## 逐项台账' '^## 建议动作' '^## 未核实'; do
    grep -qE "$h" "$f" || miss="$miss ${h#^## }"
  done
  if [ -z "$miss" ]; then ok "report 四段结构: $lane"; else bad "report 四段结构: $lane" "缺:$miss"; fi

  # 结论 ≥4 条、证据 ≥6 行（含 path:line 或反引号命令）——防「写两句话就交单」。
  local concl evid
  concl=$(count_re "$f" '^- ')
  evid=$(grep -E '^- |^\| ' "$f" 2>/dev/null | grep -cE '(:[0-9]+|`)' || true)
  if [ "${concl:-0}" -ge 4 ]; then ok "结论条数: $lane" "$concl"; else bad "结论条数: $lane" "${concl:-0} < 4"; fi
  if [ "${evid:-0}" -ge 6 ]; then ok "证据行数: $lane" "$evid"; else bad "证据行数: $lane" "${evid:-0} < 6"; fi

  if grep -qE 'TODO|XXX|占位|待填' "$f"; then bad "无占位: $lane" "$(grep -nE 'TODO|XXX|占位|待填' "$f" | head -2 | tr '\n' ' ')"; else ok "无占位: $lane"; fi
}

lane_report(){ sec A "报告结构/证据（lane $1）"; check_report "$1"; }

lane_remote_archive(){ lane_report remote-archive; }
lane_design_session(){ lane_report design-session; }
lane_design_io(){ lane_report design-io; }
lane_publish_surface(){ lane_report publish-surface; }

lane_readonly(){
  sec A "只读性：本 slug 之外零改动"
  # 为什么这样判：审计轮最大的风险是「顺手改了产品代码/registry」，那样后续修复无法区分谁的功劳/责任。
  # 允许：本 slug 内新增 REPORT/LANE 等；不允许：任何 tracked 文件被改、任何 slug 外新文件。
  local outside
  outside=$(git status --porcelain 2>/dev/null | awk '{print $NF}' | grep -vE "^$SLUG/" | head -5 | tr '\n' ' ')
  if [ -z "$outside" ]; then ok "A:readonly 工作树干净（slug 外）"; else bad "A:readonly 工作树干净（slug 外）" "$outside"; fi
  chk "A:plan 存在" "test -s '$SLUG/PLAN.md'"
  chk "A:plan 有 lane 表" "grep -qE '^\| \`?(remote-archive|design-session)' '$SLUG/PLAN.md'"
}

lane_facts(){
  sec S "L0 事实复算（网络，--fast 跳过）"
  GATE_LOG="/tmp/$GATE_LOG_PREFIX-gh.log"
  if run_boxed 120 gh repo list xiaquwan1001 --limit 200 --json name,isArchived >"$GATE_LOG" 2>&1; then
    ok "S:archived 计数" "$(python3 -c "import json;d=json.load(open('$GATE_LOG'));print(sum(1 for r in d if r['isArchived']))" 2>/dev/null)"
  else skip "S:archived 计数" "gh 不可用"; fi
  chk "S:退役目录不在 HEAD" "! git ls-tree HEAD --name-only | grep -qE '^pi-session-(lock|follow)$'"
  chk "S:HEAD 有替代包" "git ls-tree HEAD --name-only | grep -qx pi-session-integrity"
}

[ "$FAST" = 1 ] && [ "$LANE" = facts ] && { lane_facts; finish "fast=1"; }

case "$LANE" in
  all)
    for l in $LANES_ALL; do "lane_$(echo "$l" | tr '-' '_')"; done
    lane_readonly
    [ "$FAST" = 1 ] || lane_facts
    ;;
  remote-archive|design-session|design-io|publish-surface) "lane_$(echo "$LANE" | tr '-' '_')" ;;
  readonly) lane_readonly ;;
  facts) lane_facts ;;
  *) echo "unknown lane: $LANE" >&2; exit 1 ;;
esac

finish "fast=$FAST lane=$LANE"
