#!/usr/bin/env bash
# handoff × pi-auto × mailbox 衔接整改批的 lane gate。
# 用法：bash .pi/plans/handoff-auto-mailbox-seam-20261206/gate.sh [--lane auto|handoff|mailbox|seam|all] [--fast]
# 三态退出：0 全过 / 1 有 FAIL / 77 单 lane 全部 honest SKIP（不许当 PASS）。
#
# 每条单行：PASS|FAIL|SKIP <id> <证据>
# A = 边界不变量（改动文件必须在 allow 内；不许 bump 版本、不许动别的包）
# T = 目标锚点（这条 lane 必须真的改了那一处；纯 grep，防「只写测试不改实现」）
# S = 分层自测（该包自己的测试 + publish 面；--fast 时 SKIP）
set -uo pipefail

LANE="all"; FAST=0
while [ $# -gt 0 ]; do
  case "$1" in
    --lane) LANE="${2:?}"; shift 2 ;;
    --fast) FAST=1; shift ;;
    -h|--help) sed -n '2,6p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; cd "$ROOT" || exit 1
FAIL=0; SKIP=0; PASS=0
say() { printf '%-4s %-46s %s\n' "$1" "$2" "${3:-}"; }
ok() { say PASS "$1" "${2:-}"; PASS=$((PASS+1)); }
bad() { say FAIL "$1" "${2:-}"; FAIL=$((FAIL+1)); }
skip() { say SKIP "$1" "${2:-}"; SKIP=$((SKIP+1)); }
run() { timeout -k 10 900 bash -c "$1" >"/tmp/seam-gate-$2.log" 2>&1; }

lane_allow() {
  case "$1" in
    auto)    echo '^pi-auto/' ;;
    handoff) echo '^pi-agent-handoff/' ;;
    mailbox) echo '^pi-mailbox/' ;;
    seam)    echo '^(pi-mailbox/(bin/contract-check\.mjs|test/|contract\.md|README\.md|CHANGELOG\.md)|pi-agent-handoff/test/|pi-auto/test/)' ;;
    all)     echo '^(pi-auto/|pi-agent-handoff/|pi-mailbox/|\.pi/plans/handoff-auto-mailbox-seam-20261206/)' ;;
    *) return 1 ;;
  esac
}

case "$LANE" in auto|handoff|mailbox|seam|all) ;; *) echo "unknown lane: $LANE" >&2; exit 1 ;; esac

# ---------------------------------------------------------------- A 边界
# A1 两级（2026-12-06 裁定：单 lane 不许被兄弟 lane 的并发改动判红）
#   A1a 全局边界 —— 真正的不变量：脏文件只许落在本批三个包 + 本批 .pi/plans（越界就 FAIL）
#   A1b 本 lane 越界 —— 兄弟 lane 的脏文件是 INFO，不算 FAIL；本 lane 自己的越界靠 LANE.md 的自述 diff + L3 复核
ALLOW="$(lane_allow "$LANE")"
GLOBAL='^(pi-auto/|pi-agent-handoff/|pi-mailbox/|\.pi/plans/handoff-auto-mailbox-seam-20261206/)'
dirty="$(git status --porcelain | awk '{print $2}')"
outside_global="$(printf '%s\n' "$dirty" | grep -Ev "$GLOBAL" | grep -v '^$' || true)"
outside_lane="$(printf '%s\n' "$dirty" | grep -Ev "$ALLOW" | grep -Ev '^\.pi/plans/handoff-auto-mailbox-seam-20261206/' | grep -v '^$' || true)"
if [ -z "$outside_global" ]; then ok "A1a global-bounds(lane=$LANE)" "dirty=$(printf '%s\n' "$dirty" | grep -c . || true) files"; else
  bad "A1a global-bounds(lane=$LANE)" "$(printf '%s' "$outside_global" | head -5 | tr '\n' ' ')"; fi
if [ -z "$outside_lane" ]; then ok "A1b lane-scope(lane=$LANE)" "只本 lane 的文件"; else
  say INFO "A1b lane-scope(lane=$LANE)" "兄弟 lane 并发改动 $(printf '%s\n' "$outside_lane" | grep -c .) 个文件（不算 FAIL，最终由 --lane all 与 L3 复核判）"; fi

# 版本 bump / 锁文件 / 其他包改动一律退回（发版是人工门）
bumped="$(git diff -U0 -- '*/package.json' | grep -E '^\+\s*"version"' || true)"
if [ -z "$bumped" ]; then ok "A2 no-version-bump"; else bad "A2 no-version-bump" "$(printf '%s' "$bumped" | head -2 | tr '\n' ' ')"; fi

# ---------------------------------------------------------------- T 目标锚点
anchor() { # <id> <描述> <命令>
  if bash -c "$3" >/dev/null 2>&1; then ok "$1" "$2"; else bad "$1" "$2（锚点未命中）"; fi
}
if [ "$LANE" = "auto" ] || [ "$LANE" = "all" ]; then
  anchor T-auto-1 "session_start 回灌 readState" "grep -q 'readState' pi-auto/extensions/pi-auto.ts"
  anchor T-auto-2 "daemon 停滞分支 PI_AUTO_RENEW_STALL_MIN" "grep -q 'PI_AUTO_RENEW_STALL_MIN' pi-auto/lib.sh"
  anchor T-auto-3 "停滞 nudge 只做一次（renewNudgeAt）" "grep -q 'renewNudgeAt' pi-auto/lib.sh"
fi
if [ "$LANE" = "handoff" ] || [ "$LANE" = "all" ]; then
  anchor T-handoff-1 "无人值守判据含 boot env" "grep -qE 'PI_BOOT_SESSION_ID|PI_AUTO_SESSION_ID' pi-agent-handoff/extensions/pi-agent-handoff.ts"
  anchor T-handoff-2 "命令通道 brief 上限" "grep -q 'MAX_BRIEF_BYTES' pi-agent-handoff/extensions/pi-agent-handoff.ts"
  anchor T-handoff-3 "LOOP_HINT 改口径（盘上计时器存活）" "grep -qE 'auto_timer|盘上|disk-backed' pi-agent-handoff/extensions/pi-agent-handoff.ts"
fi
if [ "$LANE" = "mailbox" ] || [ "$LANE" = "all" ]; then
  anchor T-mailbox-1 "换会话扣旧 handoff 件" "grep -q 'stale-after-session-replacement' pi-mailbox/index.ts"
  anchor T-mailbox-2 "contract.md 记该条" "grep -q 'stale-after-session-replacement' pi-mailbox/contract.md"
fi
if [ "$LANE" = "seam" ] || [ "$LANE" = "all" ]; then
  anchor T-seam-1 "contract-check 新增 C14-C17" "grep -qE 'C1[4567]' pi-mailbox/bin/contract-check.mjs"
  anchor T-seam-2 "跨插件 e2e 用例存在" "test -f pi-mailbox/test/handoff-seam.test.mjs"
fi

# ---------------------------------------------------------------- S 分层自测
if [ "$FAST" = 1 ]; then
  skip "S tests(lane=$LANE)" "--fast"; SKIP=$((SKIP+1))
else
  case "$LANE" in
    auto|all)
      if run "cd '$ROOT/pi-auto' && node --test 'test/*.test.mjs'" "auto-unit"; then ok "S-auto-unit" "log=/tmp/seam-gate-auto-unit.log"; else
        bad "S-auto-unit" "exit=$? log=/tmp/seam-gate-auto-unit.log"; fi
      if run "cd '$ROOT/pi-auto' && bash test/lib.test.sh" "auto-shell"; then ok "S-auto-shell" "log=/tmp/seam-gate-auto-shell.log"; else
        bad "S-auto-shell" "exit=$? log=/tmp/seam-gate-auto-shell.log"; fi
      if run "cd '$ROOT/pi-auto' && npm pack --dry-run" "auto-pack"; then ok "S-auto-pack" "publish 面"; else
        bad "S-auto-pack" "exit=$? log=/tmp/seam-gate-auto-pack.log"; fi
      ;;
  esac
  case "$LANE" in
    handoff|all)
      if run "cd '$ROOT/pi-agent-handoff' && node --test 'test/*.test.mjs'" "handoff-unit"; then ok "S-handoff-unit" "log=/tmp/seam-gate-handoff-unit.log"; else
        bad "S-handoff-unit" "exit=$? log=/tmp/seam-gate-handoff-unit.log"; fi
      # patch --check：0 = 已打，2 = subagents 未装（诚实容忍），其余为挂
      ( cd "$ROOT/pi-agent-handoff" && timeout -k 10 120 ./bin/pi-agent-handoff-patch --check ) >/tmp/seam-gate-handoff-patch.log 2>&1; prc=$?
      if [ "$prc" = "0" ] || [ "$prc" = "2" ]; then ok "S-handoff-patch" "rc=$prc"; else bad "S-handoff-patch" "rc=$prc log=/tmp/seam-gate-handoff-patch.log"; fi
      if run "cd '$ROOT/pi-agent-handoff' && npm pack --dry-run" "handoff-pack"; then ok "S-handoff-pack" "publish 面"; else
        bad "S-handoff-pack" "exit=$? log=/tmp/seam-gate-handoff-pack.log"; fi
      ;;
  esac
  case "$LANE" in
    mailbox|all)
      if run "cd '$ROOT/pi-mailbox' && node --test 'test/*.test.mjs'" "mailbox-unit"; then ok "S-mailbox-unit" "log=/tmp/seam-gate-mailbox-unit.log"; else
        bad "S-mailbox-unit" "exit=$? log=/tmp/seam-gate-mailbox-unit.log"; fi
      if run "cd '$ROOT' && node pi-mailbox/bin/contract-check.mjs" "contract"; then ok "S-contract-check" "log=/tmp/seam-gate-contract.log"; else
        bad "S-contract-check" "exit=$? log=/tmp/seam-gate-contract.log"; fi
      if run "cd '$ROOT/pi-mailbox' && npm pack --dry-run" "mailbox-pack"; then ok "S-mailbox-pack" "publish 面"; else
        bad "S-mailbox-pack" "exit=$? log=/tmp/seam-gate-mailbox-pack.log"; fi
      ;;
  esac
  case "$LANE" in
    seam)
      if run "cd '$ROOT' && node pi-mailbox/bin/contract-check.mjs" "contract"; then ok "S-contract-check" "log=/tmp/seam-gate-contract.log"; else
        bad "S-contract-check" "exit=$? log=/tmp/seam-gate-contract.log"; fi
      if run "cd '$ROOT/pi-mailbox' && node --test 'test/handoff-seam.test.mjs'" "seam-e2e"; then ok "S-seam-e2e" "log=/tmp/seam-gate-seam-e2e.log"; else
        bad "S-seam-e2e" "exit=$? log=/tmp/seam-gate-seam-e2e.log"; fi
      ;;
  esac
fi

printf '\n== lane=%s  PASS=%d FAIL=%d SKIP=%d ==\n' "$LANE" "$PASS" "$FAIL" "$SKIP"
if [ "$FAIL" -ne 0 ]; then exit 1; fi
if [ "$SKIP" -ne 0 ] && [ "$PASS" -eq 0 ]; then exit 77; fi
exit 0
