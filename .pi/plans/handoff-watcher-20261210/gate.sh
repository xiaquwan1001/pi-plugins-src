#!/usr/bin/env bash
# 会话退出后接手（P0）验收门 —— 由 L0 主会话拥有；lane A/B/C 的产物齐了才可能全绿。
#
# 口径：三态退出码 0=PASS / 1=FAIL / 77=NOT-READY（缺产物，诚实 SKIP 而不是假绿）。
# 契约真源：同目录 PLAN.md §1.1（marker 目录/JSON 形状、端点解析、动作）。
set -uo pipefail

PLAN_DIR="$(cd "$(dirname "$0")" && pwd)"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
AUTO_STATE="${PI_AUTO_AGENT_STATE:-$AGENT_DIR/state/auto}"
WATCH="$AGENT_DIR/bin/handoff-watch"
UNIT_SVC="$HOME/.config/systemd/user/pi-handoff-watch.service"
UNIT_TMR="$HOME/.config/systemd/user/pi-handoff-watch.timer"
PI_AUTO="$HOME/pi-plugins/pi-auto"

pass=0; fail=0; skip=0
ok()   { printf 'PASS  %s\n' "$*"; pass=$((pass+1)); }
bad()  { printf 'FAIL  %s\n' "$*"; fail=$((fail+1)); }
na()   { printf 'SKIP  %s\n' "$*"; skip=$((skip+1)); }
have() { [ -e "$1" ]; }

echo "== A 静态不变量（契约形状，不看实现）"

# A1 watcher 存在且可执行、带三个必需子命令
if have "$WATCH"; then
  [ -x "$WATCH" ] || bad "A1 handoff-watch 不可执行"
  for f in --once --dry --selftest; do
    grep -q -- "$f" "$WATCH" 2>/dev/null || bad "A1 handoff-watch 缺 $f"
  done
  grep -q "PI_TAKEOVER_ARMED" "$WATCH" || bad "A1 缺 arming 开关 PI_TAKEOVER_ARMED"
  ok "A1 handoff-watch 就位（$(wc -l <"$WATCH") 行）"
else na "A1 handoff-watch 未生成（lane C）"; fi

# A2 systemd unit 对：service+Oneshot+armed，timer 90s，且默认**未启用**
if have "$UNIT_SVC" && have "$UNIT_TMR"; then
  grep -q "^Type=oneshot" "$UNIT_SVC" || bad "A2 service 非 Type=oneshot"
  grep -q "PI_TAKEOVER_ARMED=1" "$UNIT_SVC" || bad "A2 service 没有 arming 环境"
  grep -q "OnUnitActiveSec=90s" "$UNIT_TMR" || bad "A2 timer 不是 90s"
  grep -q "^WantedBy=timers.target" "$UNIT_TMR" || bad "A2 timer 没有 WantedBy=timers.target"
  if systemctl --user is-enabled pi-handoff-watch.timer >/dev/null 2>&1; then
    bad "A2 timer 已被 enable（应先 -dry 验收，arming 由人决定）"
  else ok "A2 unit 对就位且 timer 未启用"; fi
else na "A2 pi-handoff-watch.{service,timer} 未生成（lane C）"; fi

# A3 pi-auto marker 契约：目录常量、version/字段、off 的 next 参数
if [ -d "$PI_AUTO/src" ]; then
  marker_ts=$(grep -rl "nextMarker\|markerPath\|\"version\": *1" "$PI_AUTO/src" 2>/dev/null | head -1)
  if [ -n "$marker_ts" ]; then
    for k in version at pid procStart sessionId cwd next; do
      grep -rq "$k" "$PI_AUTO/src/units/session" 2>/dev/null || bad "A3 marker 契约缺字段 $k"
    done
    grep -q 'next' "$PI_AUTO/src/units/session/switch.ts" || bad "A3 off 没有 next 参数"
    ok "A3 pi-auto marker 契约字段齐（$marker_ts）"
  else na "A3 marker 模块未生成（lane B）"; fi
else na "A3 pi-auto 源码不在预期路径"; fi

# A4 lane 报告齐（协调面：三条 lane 都留了台账）
for lane in A B C; do
  have "$PLAN_DIR/LANE-$lane.md" || na "A4 缺 LANE-$lane.md"
done
[ "$skip" -eq 0 ] && ok "A4 三条 lane 报告齐" || true

echo
echo "== S 命令面（真跑）"

# S1 watcher 自测
if have "$WATCH"; then
  if timeout -k 10 300 "$WATCH" --selftest >/tmp/handoff-watch.selftest.log 2>&1; then
    ok "S1 handoff-watch --selftest（$(grep -c '^PASS\|ok ' /tmp/handoff-watch.selftest.log 2>/dev/null || echo '?') 条）"
  else bad "S1 handoff-watch --selftest 失败（/tmp/handoff-watch.selftest.log）"; fi
else na "S1 无 watcher 可测"; fi

# S2 干跑零写：真状态目录前后一致
if have "$WATCH"; then
  before=$(find "$AUTO_STATE" -maxdepth 2 -name '*.json' -newermt '1970-01-01' -printf '%p %s %T@\n' 2>/dev/null | sort | md5sum)
  claims_before=$(ls "$AUTO_STATE/takeover" 2>/dev/null | grep -c '\.claim$' || true)
  PI_TAKEOVER_ARMED=0 timeout -k 10 120 "$WATCH" --dry >/tmp/handoff-watch.dry.json 2>/tmp/handoff-watch.dry.err || true
  after=$(find "$AUTO_STATE" -maxdepth 2 -name '*.json' -newermt '1970-01-01' -printf '%p %s %T@\n' 2>/dev/null | sort | md5sum)
  claims_after=$(ls "$AUTO_STATE/takeover" 2>/dev/null | grep -c '\.claim$' || true)
  [ "$before" = "$after" ] && [ "$claims_before" = "$claims_after" ] \
    && ok "S2 --dry 零写（状态/claim 未变）" || bad "S2 --dry 改动了状态目录"
else na "S2 无 watcher 可干跑"; fi

# S3 现存的 off 会话不会被接手（真收工不动作）：看审计里有没有 reason=no-marker 之外的误动作
if have "$AUTO_STATE/takeover/audit.log"; then
  if grep -q '"action":"handoff"' "$AUTO_STATE/takeover/audit.log" 2>/dev/null; then
    bad "S3 已经发生过一次真实接手 —— 核对是否在预期 cwd（人工确认）"
  else ok "S3 至今没有真实接手动作（尚未 arming）"; fi
else na "S3 无 takeover 审计（还没跑过）"; fi

# S4 pi-auto 侧不回归
if [ -d "$PI_AUTO" ]; then
  if timeout -k 30 900 bash -lc "cd '$PI_AUTO' && npm test >/tmp/pi-auto.test.log 2>&1"; then
    ok "S4 pi-auto npm test（$(grep -E '^ℹ pass' /tmp/pi-auto.test.log | tail -1)）"
  else bad "S4 pi-auto npm test 红（/tmp/pi-auto.test.log）"; fi
else na "S4 无 pi-auto"; fi

# S5 运维体检两个入口都必须 0 FAIL
if timeout -k 20 600 "$AGENT_DIR/bin/automation" --check >/tmp/automation.check.log 2>&1; then
  ok "S5 automation --check"
else bad "S5 automation --check 非 0（/tmp/automation.check.log）"; fi
if timeout -k 20 600 "$AGENT_DIR/bin/docs-health" --brief >/tmp/docs-health.log 2>&1; then
  grep -q "0 FAIL" /tmp/docs-health.log && ok "S5 docs-health 0 FAIL" || bad "S5 docs-health 有 FAIL"
else bad "S5 docs-health 跑不起来"; fi

echo
echo "== 汇总：PASS=$pass FAIL=$fail SKIP=$skip"
[ "$fail" -gt 0 ] && exit 1
[ "$skip" -gt 0 ] && exit 77
exit 0
