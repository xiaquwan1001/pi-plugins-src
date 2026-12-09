#!/usr/bin/env bash
# 插件配合审计的 P1 修复批 gate（2026-12-09）。用法：
#   bash .pi/plans/plugin-cooperation-fix-20261209/gate.sh --list
#   bash .pi/plans/plugin-cooperation-fix-20261209/gate.sh --lane <w1|w2|w3|w4|all> [--fast]
# 三态：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。A 段 = 静态不变量，S 段 = 包测试/契约/typecheck。
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; cd "$ROOT" || exit 1
GATE_LABEL_WIDTH=36 GATE_LOG_PREFIX=pcfix GATE_KILL_AFTER=10
source "$ROOT/scripts/gate-lib.sh"

FAST=0; LANE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --lane) LANE="${2:-}"; shift 2 ;;
    --fast) FAST=1; shift ;;
    --list) echo "w1 w2 w3 w4"; exit 0 ;;
    -h|--help) sed -n '2,7p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done
[ -n "$LANE" ] || { echo "需要 --lane <name>（--list 看可选值）" >&2; exit 1; }

# ── w1：pi-auto 四条（P1-1/P1-2/P1-4/P1-5）
lane_w1() {
  sec A "pi-auto：确认窗 / aborted 兜底 / bg 失去活性 / 状态文件 GC"
  hasgrep "A:w1 确认窗 ≥15s" 'DEFAULT_SWAP_CONFIRM_MS = 15_000' pi-auto/src/units/session/settle.ts
  # aborted 支必须在清 pending 之后重新排程（否则 keepAlive=true 零排程 = 死状态）
  chk "A:w1 aborted 支重新武装" \
    "awk '/pendingHandoff && event.aborted/,/^\\t}/' pi-auto/src/units/session/settle.ts | grep -q 'armIdle'"
  hasgrep "A:w1 aborted 支有审计" 'renew-cancelled-rearmed' pi-auto/src/units/session/settle.ts pi-auto/test
  # bg 轮询必须看 pid 活性（否则 rc 缺失 ⇒ 永挂 running）
  chk "A:w1 bg 轮询查 pid" \
    "awk '/for \\(const job of jobs\\)/,/^\\t\\t\\t}/' pi-auto/src/units/bg/index.ts | grep -q 'pidAlive'"
  hasgrep "A:w1 bg-lost 审计" 'bg-lost' pi-auto/src/units/bg/index.ts
  hasgrep "A:w1 状态文件 GC 函数" 'export function pruneDeadSessionStates' pi-auto/src/kit/state.ts
  hasgrep "A:w1 session_start 调 GC" 'pruneDeadSessionStates' pi-auto/extensions/pi-auto.ts
  if [ "$FAST" = 0 ]; then pkgtest pi-auto; else skip "S:test:pi-auto" "--fast"; fi
}

# ── w2：pi-agent-handoff 两处等待加超时（P1-3）
lane_w2() {
  sec A "pi-agent-handoff：waitForIdle / newSession 有界"
  hasgrep "A:w2 withTimeout 存在" 'function withTimeout|const withTimeout' pi-agent-handoff/extensions/pi-agent-handoff.ts pi-agent-handoff/src
  chk "A:w2 waitForIdle 被包住" \
    "grep -qE 'withTimeout\\(.*waitForIdle|withTimeout\\(ctx\\.waitForIdle' pi-agent-handoff/extensions/pi-agent-handoff.ts"
  chk "A:w2 newSession 被包住" \
    "grep -qE 'withTimeout\\(.*newSession|withTimeout\\(ctx\\.newSession' pi-agent-handoff/extensions/pi-agent-handoff.ts"
  # 固定串（不是 ERE）：`refuse("timeout"` 里的 `(` 未转义在 grep -E 里是「未闭合分组」，会让这条判据恒 FAIL。
  grep -qF 'refuse("timeout",' pi-agent-handoff/extensions/pi-agent-handoff.ts && ok "A:w2 超时出口有审计 reason" || bad "A:w2 超时出口有审计 reason" '未命中固定串 refuse("timeout",' 
  # 判据要的是「env 真的被读」，不是「文件里提过这个名字」：这里原来的唯一命中是扩展里的注释（真实读取在
  # src/wait.ts 的 WAIT_MS_ENV）⇒ 加一句注释就能满足，改用 hasgrep_code 并把路径指到真源（第 8 轮 A2-08）。
  hasgrep_code "A:w2 env 可覆盖" 'PI_AGENT_HANDOFF_WAIT_MS' pi-agent-handoff/src/wait.ts
  notgrep "A:w2 未留下裸 await waitForIdle" '^\\t\\t\\tawait ctx\\.waitForIdle\\(\\);' pi-agent-handoff/extensions
  if [ "$FAST" = 0 ]; then pkgtest pi-agent-handoff; else skip "S:test:pi-agent-handoff" "--fast"; fi
}

# ── w3：pi-mailbox 异步投递失败必须放回（P1-6）
lane_w3() {
  sec A "pi-mailbox：send 的 thenable 分支"
  hasgrep "A:w3 识别 thenable" 'isThenable|typeof .*\\.then === "function"' pi-mailbox/src/delivery.ts
  # thenable 分支内部必须调用 requeue（单看函数定义不算）
  chk "A:w3 reject 走 requeue" \
    "awk '/isThenable/,/^\t\t};/' pi-mailbox/src/delivery.ts | grep -q requeueClaimed"
  hasgrep "A:w3 reject 用例" 'reject' pi-mailbox/test
  if [ "$FAST" = 0 ]; then pkgtest pi-mailbox; else skip "S:test:pi-mailbox" "--fast"; fi
}

# ── w4：session-integrity 降级不谎报 follower（P1-7）
lane_w4() {
  sec A "pi-session-integrity：mode 含 inTurn"
  hasgrep "A:w4 inTurn 变量" 'inTurn' pi-session-integrity/src/guard.mjs
  chk "A:w4 mode 条件含 inTurn" \
    "grep -qE 'amOwner \\|\\| writingAsFollower \\|\\| inTurn' pi-session-integrity/src/guard.mjs"
  chk "A:w4 丢主时仍在写" \
    "awk '/const refreshed = core.refreshOwner/,/^    }/' pi-session-integrity/src/guard.mjs | grep -q 'writingAsFollower = true'"
  if [ "$FAST" = 0 ]; then pkgtest pi-session-integrity; else skip "S:test:pi-session-integrity" "--fast"; fi
}

lane_all() {
  lane_w1; lane_w2; lane_w3; lane_w4
  sec S "跨包"
  GATE_LOG="/tmp/$GATE_LOG_PREFIX-contract.log"
  if run_boxed 600 node pi-mailbox/bin/contract-check.mjs; then ok "S:contract" "$(grep -E '^SUMMARY' "$GATE_LOG" | tail -1)"
  else bad "S:contract" "$(grep -E '^FAIL' "$GATE_LOG" | head -3 | tr '\n' ' ')"; fi
  GATE_LOG="/tmp/$GATE_LOG_PREFIX-tsc.log"
  if run_boxed 600 npx tsc -p tsconfig.json --noEmit; then ok "S:typecheck"; else bad "S:typecheck" "$(tail -3 "$GATE_LOG" | tr '\n' ' ')"; fi
}

case "$LANE" in
  w1) lane_w1 ;;
  w2) lane_w2 ;;
  w3) lane_w3 ;;
  w4) lane_w4 ;;
  all) lane_all ;;
  *) echo "unknown lane: $LANE" >&2; exit 1 ;;
esac
finish "fast=$FAST lane=$LANE"
