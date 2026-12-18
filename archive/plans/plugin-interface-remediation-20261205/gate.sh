#!/usr/bin/env bash
# 本批整改的 lane gate：三态退出（0 过 / 1 挂 / 77 诚实 SKIP）。
#
# 用法：
#   bash .pi/plans/plugin-interface-remediation-20261205/gate.sh [--lane L1|L2|L3|L4|L5|all] [--fast]
#     --lane all（默认）逐个 lane 跑；--fast 只跑静态与契约段（跳过测试）
#
# 段：
#   A 静态不变量 —— 每个 lane 的改动路径必须落在该 lane 白名单内（越界即 FAIL）
#   B 契约不变量 —— contract-check.mjs：本批六条硬伤的机检（行为断言为主）
#   S 分层自测  —— 该 lane 涉及各仓的门禁（--fast 时 SKIP，不算 PASS）
#
# 纪律：只写确定性检查；每条检查单独打印 "PASS/FAIL/SKIP <名字> <证据>"；不联网。
set -uo pipefail

LANE="all"; FAST=0
while [ $# -gt 0 ]; do
  case "$1" in
    --lane) LANE="${2:?--lane 需要值}"; shift 2 ;;
    --fast) FAST=1; shift ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"   # ~/pi-plugins
cd "$ROOT" || exit 1

FAIL=0; SKIP=0; PASS=0
say() { printf '%s %s %s\n' "$1" "$2" "${3:-}"; }
pass() { say PASS "$1" "${2:-}"; PASS=$((PASS+1)); }
fail() { say FAIL "$1" "${2:-}"; FAIL=$((FAIL+1)); }
skip() { say SKIP "$1" "${2:-}"; SKIP=$((SKIP+1)); }

case "$LANE" in L1|L2|L3|L4|L5|all) ;; *) fail "lane" "未知 lane '$LANE'（L1..L5|all）"; echo "SUMMARY pass=$PASS fail=$FAIL skip=$SKIP"; exit 1 ;; esac

# ── lane 白名单（改动路径前缀；相对 ~/pi-plugins） ─────────────────────────────
allow_for() {
  case "$1" in
    L1) printf '%s\n' \
      pi-mailbox/ \
      pi-mailbox/bin/mailbox-send \
      pi-session-lock/core.mjs \
      pi-session-lock/follow.mjs \
      pi-session-lock/CHANGELOG.md \
      pi-session-lock/test/ \
      pi-wechat-gateway/src/config.ts \
      pi-wechat-gateway/test/config.test.mjs ;;
    L2) printf '%s\n' pi-auto/ ;;
    L3) printf '%s\n' \
      pi-agent-handoff/ \
      pi-wechat-gateway/package.json \
      pi-wechat-gateway/package-lock.json \
      pi-wechat-gateway/src/gateway.ts \
      pi-wechat-gateway/src/main.ts \
      pi-wechat-gateway/src/vendor-probe.ts \
      pi-wechat-gateway/test/vendor-probe.test.mjs \
      pi-wechat-gateway/test/fixtures/ \
      pi-file-write-guard/extensions/write-guard.ts \
      pi-file-write-guard/src/ \
      pi-file-write-guard/test/ \
      pi-file-write-guard/CHANGELOG.md \
      web-search/config.ts \
      web-search/test/ \
      web-search/CHANGELOG.md \
      pi-wechat-gateway/CHANGELOG.md ;;
    L4) printf '%s\n' pi-sub-view/ ;;
    L5) printf '%s\n' \
      pi-sessions-index/ \
      pi-review-chain/ \
      pi-undo/README.md \
      pi-session-lock/README.md ;;
  esac
}

# lane 涉及的仓（用于 A/S 段）
repos_for() {
  case "$1" in
    L1) printf '%s\n' pi-mailbox pi-session-lock pi-wechat-gateway ;;
    L2) printf '%s\n' pi-auto ;;
    L3) printf '%s\n' pi-agent-handoff pi-wechat-gateway pi-file-write-guard web-search ;;
    L4) printf '%s\n' pi-sub-view ;;
    L5) printf '%s\n' pi-sessions-index pi-review-chain pi-undo pi-session-lock ;;
  esac
}

# lane 的测试命令（空 = 诚实 SKIP）
tests_for() {
  case "$1" in
    L1) echo "npm --prefix pi-mailbox test && npm --prefix pi-session-lock test && npm --prefix pi-wechat-gateway test" ;;
    L2) echo "npm --prefix pi-auto test && npm --prefix pi-auto run test:shell" ;;
    L3) echo "npm --prefix pi-agent-handoff run validate && npm --prefix pi-wechat-gateway run validate && npm --prefix pi-file-write-guard run check && npm --prefix web-search test" ;;
    L4) echo "npm --prefix pi-sub-view test && npm --prefix pi-sub-view run gate" ;;
    L5) echo "npm --prefix pi-sessions-index test && npm --prefix pi-review-chain test" ;;
  esac
}

lanes="$LANE"; [ "$LANE" = "all" ] && lanes="L1 L2 L3 L4 L5"

# ── A：越界检查 ────────────────────────────────────────────────────────────────
# 语义（多 lane 并行改同一仓时必须区分归属）：
#   某个改动文件 落在本 lane 白名单 ⇒ own（本 lane 的活）
#               落在其它 lane 白名单 ⇒ shared（别的 lane 的活，不算本 lane 越界）
#               谁的都不落       ⇒ 无主改动 = 真越界（FAIL）
matches_allow() { # <full-path> <lane>
  local full="$1" l="$2" a
  while IFS= read -r a; do
    [ -n "$a" ] || continue
    case "$full" in "$a"*) return 0 ;; esac
  done < <(allow_for "$l")
  return 1
}

for l in $lanes; do
  out_of_bounds=""; shared_n=0; own_n=0
  for repo in $(repos_for "$l"); do
    [ -d "$repo/.git" ] || { fail "bounds($l)" "$repo 不是 git 仓，无法判越界"; out_of_bounds="?"; continue; }
    # 改动文件（含未跟踪）；去掉状态码与重命名箭头的目标侧
    changed=$(git -C "$repo" status --porcelain | sed 's/^...//; s/^.* -> //' || true)
    while IFS= read -r rel; do
      [ -n "$rel" ] || continue
      full="$repo/$rel"
      if matches_allow "$full" "$l"; then
        own_n=$((own_n + 1))
        continue
      fi
      other=0
      for o in L1 L2 L3 L4 L5; do
        [ "$o" = "$l" ] && continue
        if matches_allow "$full" "$o"; then other=1; break; fi
      done
      if [ "$other" = 1 ]; then shared_n=$((shared_n + 1)); else out_of_bounds+="$full "; fi
    done <<< "$changed"
  done
  if [ -z "$out_of_bounds" ]; then
    pass "bounds($l)" "own=$own_n shared(其它 lane)=$shared_n 无主=0"
  else
    fail "bounds($l)" "无主改动（既不在本 lane 也不在其它 lane 白名单）: $(echo "$out_of_bounds" | tr ' ' '\n' | head -6 | tr '\n' ' ')"
  fi
done

# ── B：契约不变量 ──────────────────────────────────────────────────────────────
if command -v node >/dev/null 2>&1; then
  for l in $lanes; do
    log="/tmp/gate-contract-$l.log"
    if timeout -k 5 120 node "$HERE/contract-check.mjs" --lane "$l" >"$log" 2>&1; then
      pass "contract($l)" "$(grep -c '^PASS' "$log") 条 · log=$log"
    else
      fail "contract($l)" "$(grep '^FAIL' "$log" | head -3 | tr '\n' ' ') · log=$log"
    fi
  done
else
  fail "contract" "没有 node，契约段无法跑（不许当 PASS）"
fi

# ── S：分层自测（双环境：环境敏感 = FAIL，不允许靠 env 蒙混）────────────────────
# 判据：同一命令在 ① 当前环境 与 ② 剥掉子代理注入 env 的干净环境 下都必须绿。
# 2026-12-05 复核发现：pi-agent-handoff 的测试在 PI_SUBAGENT_CHILD=1 下 13 条红（extension 在子代理里不注册），
# 于是同一条 gate 在"编排宿主"里跑就变红、在人手终端里跑就绿 —— 判据不可复现，等同于没有判据。
SUBAGENT_ENV_UNSET=(
  -u PI_SUBAGENT_CHILD -u PI_SUBAGENT_DEPTH -u PI_SUBAGENT_PARENT_SESSION
  -u PI_ASYNC_NATIVE_RUNNER -u PI_FABRIC_DEPTH -u PI_FABRIC_AGENT_NAME
  -u PI_SUBAGENT_RUN_ID -u PI_SUBAGENT_INDEX
)
if [ "$FAST" = 1 ]; then
  skip "tests" "--fast"
else
  for l in $lanes; do
    cmd="$(tests_for "$l")"
    if [ -z "$cmd" ]; then
      skip "tests($l)" "未配置命令（诚实 SKIP，不是 PASS）"
      continue
    fi
    log="/tmp/gate-tests-$l.log"; clog="/tmp/gate-tests-$l.clean.log"
    # 两态都固定注入/剥离，不依赖 gate 自己被谁调用（父会话、子代理、CI 必须同判定）
    child_rc=0; clean_rc=0
    env PI_SUBAGENT_CHILD=1 PI_SUBAGENT_DEPTH=1 PI_ASYNC_NATIVE_RUNNER=1 \
      timeout -k 10 1200 bash -c "$cmd" >"$log" 2>&1 || child_rc=$?
    env "${SUBAGENT_ENV_UNSET[@]}" timeout -k 10 1200 bash -c "$cmd" >"$clog" 2>&1 || clean_rc=$?
    if [ "$child_rc" -eq 0 ] && [ "$clean_rc" -eq 0 ]; then
      pass "tests($l)" "子代理态 + 干净态 双绿 · log=$log"
    elif [ "$child_rc" -ne 0 ] && [ "$clean_rc" -ne 0 ]; then
      fail "tests($l)" "两态都红（child=$child_rc clean=$clean_rc）· log=$log"
    else
      fail "tests($l)" "环境敏感：子代理态 rc=$child_rc / 干净态 rc=$clean_rc（同一份代码不该因宿主 env 改判定）· log=$log / $clog"
    fi
  done
fi

echo "SUMMARY pass=$PASS fail=$FAIL skip=$SKIP"
if [ "$FAIL" -ne 0 ]; then exit 1; fi
if [ "$SKIP" -ne 0 ]; then exit 77; fi
exit 0
