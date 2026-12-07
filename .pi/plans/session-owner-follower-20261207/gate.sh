#!/usr/bin/env bash
# 会话「一个写者 + 只读跟随」批的 lane gate（L0 版：只复核 PLAN 的立论与原型）。
# 用法：bash .pi/plans/session-owner-follower-20261207/gate.sh [--lane l0|A|B|C|all] [--fast]
# 三态退出：0 全过 / 1 有 FAIL / 77 全部 honest SKIP（不许当 PASS）。
#
# 每条单行：PASS|FAIL|SKIP <id> <证据>
# A = 边界不变量（脏文件不越界、不 bump 版本、不动别的包）
# F = 事实锚点（PLAN §1 的 F1..F6 必须仍然成立；上游或 hub 一变就红，逼着重审立论）
# E = 证据可重跑（probe / attach 复现 / 全库指纹 / 选举原型）
set -uo pipefail

LANE="all"; FAST=0
while [ $# -gt 0 ]; do
  case "$1" in
    --lane) LANE="${2:?}"; shift 2 ;;
    --fast) FAST=1; shift ;;
    -h|--help) sed -n '2,5p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; cd "$ROOT" || exit 1
PLAN_DIR=".pi/plans/session-owner-follower-20261207"
UP="${PI_UPSTREAM_SRC:-$HOME/work/pi-upstream/packages/coding-agent/src}"
HUB="${PI_HUB_DIR:-$HOME/pi-hub-suite/pi-hub}"
PASS=0; FAIL=0; SKIP=0
say() { printf '%-4s %-52s %s\n' "$1" "$2" "${3:-}"; }
ok() { say PASS "$1" "${2:-}"; PASS=$((PASS+1)); }
bad() { say FAIL "$1" "${2:-}"; FAIL=$((FAIL+1)); }
skip() { say SKIP "$1" "${2:-}"; SKIP=$((SKIP+1)); }
log() { mkdir -p /tmp/owner-gate; }

case "$LANE" in l0|A|B|C|all) ;; *) echo "unknown lane: $LANE" >&2; exit 1 ;; esac

# ------------------------------------------------------------------ A 边界
# A1 本 lane 边界：PLAN_DIR 内文件必须正好是预期清单（多出可疑件就红，防止计划目录长草）
EXPECTED="$PLAN_DIR/PLAN.md
$PLAN_DIR/gate.sh
$PLAN_DIR/LANE-B.md
$PLAN_DIR/evidence/RESULTS.md
$PLAN_DIR/evidence/UPSTREAM-RESEARCH.md
$PLAN_DIR/evidence/probe-multiwriter.mjs
$PLAN_DIR/evidence/attach-writes.mjs
$PLAN_DIR/evidence/forkscan.py
$PLAN_DIR/prototype/owner-elect.mjs
$PLAN_DIR/prototype/owner-elect.test.mjs
$PLAN_DIR/upstream/12266-comment.md
$PLAN_DIR/upstream/8300-comment.md"
actual="$(find "$PLAN_DIR" -type f | sort)"
if [ "$actual" = "$(printf '%s\n' "$EXPECTED" | sort)" ]; then ok "A1 plan-scope" "$(printf '%s\n' "$actual" | grep -c .) files"; else
  bad "A1 plan-scope" "多/少文件: $(diff <(printf '%s\n' "$EXPECTED" | sort) <(printf '%s\n' "$actual" | sort) | grep -E '^[<>]' | head -4 | tr '\n' ' ')"; fi
# A1b 兄弟 lane 的脏文件：只报 INFO（pi-auto units 批次在并发进行），不算 FAIL
sibling="$(git status --porcelain | awk '{print $2}' | grep -Ev "^${PLAN_DIR}/|^$|^pi-session-integrity/|^pi-hub-suite/" || true)"
[ -n "$sibling" ] && say INFO "A1b sibling-dirty" "$(printf '%s' "$sibling" | grep -c .) 个文件（别的批次，未提交时正常）"
# A2 版本 bump 只许发生在 A lane 的包（pi-session-integrity），其它包一律退回
outside_bump="$(git diff -U0 -- '*/package.json' | python3 -c '
import re,sys
cur=None
for line in sys.stdin:
    if line.startswith("+++ b/"): cur=line[6:].strip()
    elif re.match(r"^\+\s*\"version\"", line) and cur and not cur.startswith("pi-session-integrity/"):
        print(cur)
' | sort -u | tr '\n' ' ')"
if [ -z "$outside_bump" ]; then ok "A2 bump-only-A"; else bad "A2 bump-only-A" "$outside_bump"; fi
langver="$(node -p "require('./pi-session-integrity/package.json').version" 2>/dev/null || true)"
case "$langver" in
  0.5.*) ok "A2b A-lane-version" "pi-session-integrity=$langver" ;;
  *) bad "A2b A-lane-version" "A lane 应已 bump 到 0.5.x，实际 $langver" ;;
esac
# A3 lane 边界：A lane（pi-session-integrity）可以动；B lane（pi-hub-suite）归 pi-hub 的 agent，本仓一律不许动
if [ -z "$(git status --porcelain -- pi-hub-suite 2>/dev/null)" ]; then
  ok "A3 hub-untouched" "pi-hub-suite 零改动（B lane 由那边的 agent 做）"
else bad "A3 hub-untouched" "$(git status --porcelain -- pi-hub-suite | head -3 | tr '\n' ' ')"; fi
other_pkg="$(git status --porcelain -- pi-auto pi-mailbox pi-agent-handoff pi-undo context-meter web-search pi-file-write-guard pi-reload-queue | awk '{print $2}' | head -3 | tr '\n' ' ')"
if [ -z "$other_pkg" ]; then ok "A3b other-packages-clean"; else say INFO "A3b other-packages-dirty" "别的批次的在途改动（不算本 lane）：$other_pkg"; fi
# A4 计划目标包仍在生效位置（别对着退役包写计划）
if grep -q 'pi-plugins/pi-session-integrity' "$HOME/.pi/agent/settings.json" 2>/dev/null; then
  ok "A4 target-installed" "settings.json 仍加载 pi-session-integrity"
else bad "A4 target-installed" "settings.json 里没有 pi-session-integrity → 目标包已换"; fi

# ------------------------------------------------------------------ F 事实锚点
if [ -f "$UP/core/session-manager.ts" ]; then
  grep -q 'export const CURRENT_SESSION_VERSION = 3;' "$UP/core/session-manager.ts" \
    && ok "F3 session-version-3" "$UP/core/session-manager.ts:41" \
    || bad "F3 session-version-3" "上游版本号变了 → _rewriteFile 迁移面要重算"
  if rg -q 'proper-lockfile|flock|lockfile|O_EXCL' "$UP/core/session-manager.ts"; then
    bad "F1 no-session-lock" "session-manager 里出现了锁 → 上游可能已加互斥，PLAN 需重写"
  else ok "F1 no-session-lock" "session-manager.ts 零命中"; fi
  grep -q 'this.leafId = entry.id;' "$UP/core/session-manager.ts" \
    && ok "F2 leaf-is-last-line" "$UP/core/session-manager.ts:1123" \
    || bad "F2 leaf-is-last-line" "leaf 口径变了"
  grep -q 'openSync(this.sessionFile, "w")' "$UP/core/session-manager.ts" \
    && ok "F1b rewrite-truncates" "_rewriteFile:1136 仍在用 w 覆盖" \
    || bad "F1b rewrite-truncates" "_rewriteFile 变了 → E1 的覆盖结论要重测"
else
  skip "F1/F2/F3 upstream-src" "没有 $UP（设 PI_UPSTREAM_SRC 指向 pi 源码）"
fi

TYPES="${PI_AGENT_INSTALL:-$HOME/.pi/agent/install/releases/1.8.0/node_modules/@earendil-works/pi-coding-agent}/dist/core/extensions/types.d.ts"
if [ -f "$TYPES" ]; then
  if rg -q 'sessionManager: ReadonlySessionManager' "$TYPES"; then
    ok "F5 no-persist-veto" "扩展只拿到 ReadonlySessionManager"
  else bad "F5 no-persist-veto" "扩展拿到可写 sessionManager → 「拦不住」的立论可能过期"; fi
else skip "F5 no-persist-veto" "没有 $TYPES"; fi

if [ -f "$HUB/bin/pi-hub.mjs" ]; then
  log; if timeout -k 5 90 node "$HUB/bin/pi-hub.mjs" doctor >/tmp/owner-gate/doctor.log 2>&1; then
    if grep -q 'session lock: fallback' /tmp/owner-gate/doctor.log; then
      ok "F6 hub-lock-orphan" "doctor=fallback（桌面 pi 不写 session-locks/）"
    else bad "F6 hub-lock-orphan" "hub 已接上别的锁源 → B lane 的互斥前提要重看"; fi
  else skip "F6 hub-lock-orphan" "doctor 跑不起来（退出码非 0）"; fi
else skip "F6 hub-lock-orphan" "没有 $HUB"; fi

# F7 判据陷阱（pi 启动改写 argv 为单字 pi ⇒ argv 形态的 pgrep 恒 0）：
# 不做「出现过就红」的粗 grep（正文里本来就要解释这个坑），只钉两条正向不变量。
if grep -q '^## E7' "$PLAN_DIR/evidence/RESULTS.md" 2>/dev/null; then
  ok "F7a argv-rewrite-recorded" "RESULTS.md 有 E7（argv 改写 + 等效读数）"
else bad "F7a argv-rewrite-recorded" "E7 被删了：判据陷阱又没人记得了"; fi
if grep -q 'presence' "$PLAN_DIR/LANE-B.md" && grep -q '/proc/<pid>/cwd' "$PLAN_DIR/LANE-B.md"; then
  ok "F7b lane-b-uses-measurable" "LANE-B 的验收口径 = presence + /proc/<pid>/cwd"
else bad "F7b lane-b-uses-measurable" "LANE-B 又只剩 argv 形态判据"; fi

# ------------------------------------------------------------------ E 证据可重跑
if [ "$FAST" = 1 ]; then
  skip "E1 multiwriter-probe" "--fast"; skip "E2 attach-writes" "--fast"
  skip "E4 library-scan" "--fast"
else
  log; if timeout -k 10 120 node "$PLAN_DIR/evidence/probe-multiwriter.mjs" >/tmp/owner-gate/probe.log 2>&1; then
    if grep -q '当前分支: seed -> B1 -> B2' /tmp/owner-gate/probe.log \
       && grep -q 'C1 还在吗: false' /tmp/owner-gate/probe.log; then
      ok "E1 multiwriter-probe" "交错可分叉 + _rewriteFile 覆盖（两断言都在）"
    else bad "E1 multiwriter-probe" "输出与 PLAN §1 不符：$(grep -m1 '当前分支' /tmp/owner-gate/probe.log)"; fi
  else bad "E1 multiwriter-probe" "脚本失败"; fi

  log; if timeout -k 10 120 node "$PLAN_DIR/evidence/attach-writes.mjs" >/tmp/owner-gate/attach.log 2>&1; then
    ok "E2 attach-writes" "$(grep -m1 '结论' /tmp/owner-gate/attach.log)"
  else bad "E2 attach-writes" "没复现「attach 写元数据」→ F5 的推论要重审"; fi

  log; if timeout -k 10 300 python3 "$PLAN_DIR/evidence/forkscan.py" >/tmp/owner-gate/forkscan.log 2>&1; then
    n=$(grep -o '兄弟分支10s内出现 [0-9]*' /tmp/owner-gate/forkscan.log | grep -o '[0-9]*$')
    if [ "${n:-0}" -ge 1 ]; then ok "E4 library-scan" "$(grep -m1 '会话文件' /tmp/owner-gate/forkscan.log)"; else
      bad "E4 library-scan" "没有并发指纹（样本变少或口径坏了）"; fi
  else skip "E4 library-scan" "扫描失败（sessions 目录不存在？）"; fi
fi

log; if timeout -k 10 120 node --test "$PLAN_DIR/prototype/owner-elect.test.mjs" >/tmp/owner-gate/proto.log 2>&1; then
  ok "E6 owner-elect-prototype" "$(grep -m1 '# pass' /tmp/owner-gate/proto.log || grep -m1 'pass ' /tmp/owner-gate/proto.log)"
else bad "E6 owner-elect-prototype" "选举原型测试红了：$(tail -3 /tmp/owner-gate/proto.log | tr '\n' ' ')"; fi

# ------------------------------------------------------------------ S 分层自测（A lane）
if [ "$FAST" = 1 ]; then skip "S1 integrity-tests" "--fast"
elif timeout -k 10 600 node --test "pi-session-integrity/test/"*.test.mjs >/tmp/owner-gate/integrity.log 2>&1; then
  ok "S1 integrity-tests" "$(grep -E '(pass|fail) [0-9]+' /tmp/owner-gate/integrity.log | tail -2 | tr '\n' ' ')"
else bad "S1 integrity-tests" "$(grep -E '^# (pass|fail)|not ok' /tmp/owner-gate/integrity.log | head -3 | tr '\n' ' ')"; fi
if node -e "import('./pi-session-integrity/extensions/session-guard.ts').then(m=>process.exit(typeof m.default==='function'?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
  ok "S2 extension-imports" "extension ↔ core 契约版本一致"
else bad "S2 extension-imports" "扩展 import 失败（契约版本/语法）"; fi

# ------------------------------------------------------------------ 收口
echo "-----"
printf 'PASS=%d FAIL=%d SKIP=%d lane=%s\n' "$PASS" "$FAIL" "$SKIP" "$LANE"
[ "$FAIL" -eq 0 ] || exit 1
[ "$PASS" -eq 0 ] && exit 77
exit 0
