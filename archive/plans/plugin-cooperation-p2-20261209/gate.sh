#!/usr/bin/env bash
# 插件配合审计 P2/P3 收口批 gate（2026-12-09）。用法：
#   bash .pi/plans/plugin-cooperation-p2-20261209/gate.sh --list
#   bash .pi/plans/plugin-cooperation-p2-20261209/gate.sh --lane <w1|w2|w3|w4|all> [--fast]
# 三态：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。A 段 = 静态不变量，S 段 = 包测试/契约/typecheck/生成物。
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; cd "$ROOT" || exit 1
GATE_LABEL_WIDTH=40 GATE_LOG_PREFIX=pcp2 GATE_KILL_AFTER=10
source "$ROOT/scripts/gate-lib.sh"

FAST=0; LANE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --lane) LANE="${2:-}"; shift 2 ;;
    --fast) FAST=1; shift ;;
    --list) echo "w1 w2 w3 w4 all"; exit 0 ;;
    -h|--help) sed -n '2,6p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done
[ -n "$LANE" ] || { echo "需要 --lane <name>（--list 看可选值）" >&2; exit 1; }

# ── w1：pi-auto 静默停住/无观测通道（pending 悬挂、watchHandoff 句柄、timers 坏件、boot INBOX 年龄、reminder 注册表）
lane_w1() {
  sec A "pi-auto：pending 悬挂 / watchHandoff / timers / boot / reminder"
  # 2026-12-09 复核（第 8 轮 A2-13）：这两个符号已随「pending 兜底挂点」从 settle.ts 搬到 runtime.ts
  # （`armPendingTimeout`）。判据跟着符号走 —— 不跟着改就会长期红，红久了没人看（本门 --lane all 已不可信）。
  hasgrep_code "A:w1 pending 有超时 env" 'PI_AUTO_HANDOFF_PENDING_MS' pi-auto/src/units/session/runtime.ts
  # 到点分支的形状：审计 `handoff-pending-lost` → 读 keepAlive → **仍真才 armIdle**（重新排程）。
  # 取审计行之后 6 行内必须有 armIdle：删掉重新排程那一行必红，且不会被相邻分支的 armIdle 侥幸满足。
  chk "A:w1 pending 超时后重新武装" \
    "grep -A6 'handoff-pending-lost' pi-auto/src/units/session/runtime.ts | grep -q 'armIdle'"
  notgrep "A:w1 watchHandoff 不再裸 setInterval" 'setInterval' pi-auto/src/units/session/settle.ts
  chk "A:w1 handoff 审计路径走 agentDir" \
    "grep -q 'state\", \"agent-handoff\"' pi-auto/src/units/session/settle.ts"
  notgrep "A:w1 无硬编码 HOME 审计路径" 'pi/agent/state/agent-handoff' pi-auto/src/units/session/settle.ts
  hasgrep_code "A:w1 timers 坏件有审计" 'timers-corrupt' pi-auto/src/units/timer/store.ts
  hasgrep "A:w1 boot INBOX 年龄闸常量" 'BOOT_INBOX_STALE_MS' pi-auto/src/units/boot/index.ts
  hasgrep "A:w1 boot INBOX 超龄 skip" 'inbox-stale' pi-auto/src/units/boot/index.ts
  notgrep "A:w1 reminder 注册表已删" 'evaluateReminders|ReminderDriver' pi-auto/src pi-auto/test
  chk "A:w1 dropWaiting 只撤同 cwd（无 cwd 的留着）" \
    "grep -q 't.cwd !== cwd' pi-auto/src/units/timer/index.ts && ! grep -q 't.cwd && t.cwd !== cwd' pi-auto/src/units/timer/index.ts"
  hasgrep "A:w1 bootConsumedRoot 防 slug 碰撞" 'createHash|hash' pi-auto/src/kit/paths.ts
  if [ "$FAST" = 0 ]; then pkgtest pi-auto; else skip "S:test:pi-auto" "--fast"; fi
}

# ── w2：批合并单点化 + presence 口径 + mailbox 观测/legacy 标注
lane_w2() {
  sec A "pi-plugin-kit × pi-mailbox：批合并单点 / presence 必填集"
  hasgrep "A:w2 kit 有 mergeBatch" 'export function mergeBatch' pi-plugin-kit/index.mjs
  chk "A:w2 mailbox 与 auto 都调 kit" \
    "grep -q 'mergeBatch' pi-mailbox/src/delivery.ts && grep -q 'mergeBatch' pi-auto/src/kit/wake.ts"
  hasgrep "A:w2 kit 侧对拍用例" 'mergeBatch' pi-plugin-kit/test
  chk "A:w2 contract.md 不再把 busy 标必填" \
    "! grep -qE '^\\| .busy. \\| ✅' pi-mailbox/contract.md"
  hasgrep "A:w2 mailbox README 标 legacy" 'legacy' pi-mailbox/README.md
  if [ "$FAST" = 0 ]; then pkgtest pi-mailbox; pkgtest pi-plugin-kit; else skip "S:test:pi-mailbox" "--fast"; skip "S:test:pi-plugin-kit" "--fast"; fi
}

# ── w3：inChildProcess 并集 / minBriefChars 命令通道 / fork 有界 / reload pending 有提示
lane_w3() {
  sec A "handoff × session-integrity × reload-queue"
  hasgrep_code "A:w3 handoff 认 PI_SUBAGENT_PARENT_SESSION" 'PI_SUBAGENT_PARENT_SESSION' pi-agent-handoff/src/config.ts
  hasgrep_code "A:w3 handoff 认 PI_ASYNC_NATIVE_RUNNER" 'PI_ASYNC_NATIVE_RUNNER' pi-agent-handoff/src/config.ts
  chk "A:w3 两处 inChildProcess env 名单一致" \
    "diff <(sed -n '/function inChildProcess/,/^\t}/p' pi-agent-handoff/src/config.ts | grep -oE 'PI_[A-Z_]+' | sort -u) \
          <(sed -n '/export function inChildProcess/,/^}/p' pi-auto/src/kit/paths.ts | grep -oE 'PI_[A-Z_]+' | sort -u) >/dev/null"
  chk "A:w3 两条路径共用一个长度校验" \
    "grep -q 'export function assertBriefLength' pi-agent-handoff/src/brief.ts && [ \"\$(grep -c 'assertBriefLength' pi-agent-handoff/extensions/pi-agent-handoff.ts)\" -ge 3 ]"
  hasgrep_code "A:w3 fork 等待有界 env" 'PI_SESSION_INTEGRITY_WAIT_MS' pi-session-integrity/src/commands.mjs
  hasgrep "A:w3 reload pending 丢弃有提示" 'pending-dropped' pi-reload-queue/extensions
  if [ "$FAST" = 0 ]; then pkgtest pi-agent-handoff; pkgtest pi-session-integrity; pkgtest pi-reload-queue
  else skip "S:test:pi-agent-handoff" "--fast"; skip "S:test:pi-session-integrity" "--fast"; skip "S:test:pi-reload-queue" "--fast"; fi
}

# ── w4：契约门补强 + export 收窄 + 文档/生成物
lane_w4() {
  sec A "契约门 C20–C24 / contract export 收窄 / 生成物"
  hasgrep "A:w4 presence 必填集门" 'PRESENCE_REQUIRED' pi-mailbox/bin/contract-check.mjs
  hasgrep "A:w4 core.mjs 导出快照门" 'core-exports' pi-mailbox/bin/contract-check.mjs
  chk "A:w4 导出快照文件非空" "[ -s pi-mailbox/bin/core-exports.snapshot.txt ]"
  hasgrep "A:w4 MCP 错误码对拍" 'error.?code|errorCode' pi-mailbox/bin/contract-check.mjs
  hasgrep "A:w4 批合并单点门" 'mergeBatch' pi-mailbox/bin/contract-check.mjs
  notgrep "A:w4 contract.ts 无 export *" 'export \*' pi-auto/src/contract.ts
  chk "A:w4 生成物无漂移" "python3 build.py --check | grep -q '无漂移'"
  GATE_LOG="/tmp/$GATE_LOG_PREFIX-contract.log"
  if run_boxed 300 node pi-mailbox/bin/contract-check.mjs; then
    if grep -qE '^SUMMARY pass=(2[5-9]|[3-9][0-9]) fail=0' "$GATE_LOG"; then ok "S:contract ≥25" "$(grep '^SUMMARY' "$GATE_LOG")"
    else bad "S:contract ≥25" "$(grep '^SUMMARY' "$GATE_LOG")"; fi
  else bad "S:contract ≥25" "$(grep -E '^FAIL' "$GATE_LOG" | head -3 | tr '\n' ' ')"; fi
  GATE_LOG="/tmp/$GATE_LOG_PREFIX-tsc.log"
  if run_boxed 600 npx tsc -p tsconfig.json --noEmit; then ok "S:typecheck"; else bad "S:typecheck" "$(tail -3 "$GATE_LOG" | tr '\n' ' ')"; fi
}

lane_all() {
  lane_w1; lane_w2; lane_w3; lane_w4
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
