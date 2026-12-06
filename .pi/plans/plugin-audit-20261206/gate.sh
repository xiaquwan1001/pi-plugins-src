#!/usr/bin/env bash
# 自研插件审计整改批的 lane gate。
# 用法：bash .pi/plans/plugin-audit-20261206/gate.sh [--lane l1..l9|l0|all] [--fast]
# 三态退出：0 全过 / 1 有 FAIL / 77 单 lane 全部 honest SKIP。
#
# 每条检查单行：PASS|FAIL|SKIP <id> <证据>
# A = 边界不变量（该仓必须「已提交且只多 1 个 commit」、改动文件在 allow 内）
# S = 分层自测（跑该仓自己的测试命令；--fast 时 SKIP）
# T = 目标项静态锚点（审计报告里的那一条，必须能 grep 到）
set -uo pipefail

LANE="all"; FAST=0
while [ $# -gt 0 ]; do
  case "$1" in
    --lane) LANE="${2:?}"; shift 2 ;;
    --fast) FAST=1; shift ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; cd "$ROOT" || exit 1

# 2026-12-06 起本仓已收敛为 monorepo（单 git 仓）：本 gate 的「每包一个 git 仓 / ahead==1」前提不再成立，
# 它作为多仓时代的验收记录保留；当前布局的验收请看 .github/workflows/ci.yml + .pi/plans/monorepo-20261206/gate.sh
if [ ! -d "$ROOT/pi-auto/.git" ] && [ -f "$ROOT/package.json" ]; then
  printf 'SKIP legacy-gate  已收敛为 monorepo（单仓），本 gate 的逐仓边界检查不再适用\n'
  printf 'SKIP legacy-gate  当前验收：node pi-mailbox/bin/contract-check.mjs + bash .pi/plans/monorepo-20261206/gate.sh\n'
  exit 77
fi
FAIL=0; SKIP=0; PASS=0
say() { printf '%-4s %-34s %s\n' "$1" "$2" "${3:-}"; }
ok() { say PASS "$1" "${2:-}"; PASS=$((PASS+1)); }
bad() { say FAIL "$1" "${2:-}"; FAIL=$((FAIL+1)); }
skip() { say SKIP "$1" "${2:-}"; SKIP=$((SKIP+1)); }

ALL_REPOS="pi-agent-handoff context-meter pi-file-write-guard pi-session-lock pi-session-follow pi-mailbox pi-auto web-search pi-wechat-gateway"
WRITER_REPOS="pi-mailbox pi-auto pi-session-lock pi-session-follow pi-wechat-gateway"

# lane -> 仓列表 / allow 正则（相对仓根） / 测试命令
lane_repos() {
  case "$1" in
    l1) echo "web-search" ;;
    l2) echo "pi-agent-handoff" ;;
    l3) echo "pi-session-lock" ;;
    l4) echo "pi-file-write-guard" ;;
    l5) echo "pi-session-follow" ;;
    l6) echo "pi-wechat-gateway" ;;
    l7) echo "pi-auto" ;;
    l8) echo "pi-agent-handoff context-meter pi-file-write-guard pi-session-lock pi-session-follow pi-mailbox web-search pi-wechat-gateway" ;;
    l9) echo "$WRITER_REPOS" ;;
    l10) echo "web-search" ;;
    l11) echo "pi-file-write-guard" ;;
    l12) echo "pi-agent-handoff" ;;
    l13) echo "pi-session-lock" ;;
    l14) echo "pi-wechat-gateway" ;;
    *) return 1 ;;
  esac
}
lane_allow() {
  case "$1" in
    l8) echo '^package\.json$' ;;
    l9) echo '^(bin/contract-check\.mjs|README\.md|CHANGELOG\.md|package\.json|\.github/workflows/ci\.yml)$' ;;
    *) echo '.' ;;
  esac
}
lane_test() {
  case "$1" in
    l1) echo "npm test" ;;
    l2) echo "npm run validate" ;;
    l3) echo "npm test" ;;
    l4) echo "npm run check" ;;
    l5) echo "npm test" ;;
    l6) echo "npm run validate" ;;
    l7) echo "npm run validate" ;;
    l8) echo "" ;;  # 只有静态检查
    l9) echo "npm test" ;;  # pi-mailbox
    l10) echo "npm test" ;;
    l11) echo "npm run check" ;;
    l12) echo "npm run validate" ;;
    l13) echo "npm test" ;;
    l14) echo "npm run validate" ;;
    *) echo "" ;;
  esac
}

check_bounds() { # <lane>
  local lane="${1:-}" repos allow repo dir dirty ahead tagged files out partial=0 total_tagged=0 bad_any=0
  repos="$(lane_repos "$lane")"; allow="$(lane_allow "$lane")"
  # 部分 lane（元数据类）不要求「每仓都有提交」：合规就是无改动，空提交是噪音。
  # 但整条 lane 至少要有一个带 (lN) 标签的提交，且它的改动面必须在 allow 内。
  case "$lane" in l8) partial=1 ;; esac
  for repo in $repos; do
    dir="$ROOT/$repo"
    if [ ! -d "$dir/.git" ]; then bad "bounds:$lane:$repo" "不是 git 仓"; bad_any=1; continue; fi
    dirty="$(git -C "$dir" status --porcelain | head -5 | tr '\n' ' ')"
    if [ -n "$dirty" ]; then bad "bounds:$lane:$repo" "有未提交改动: $dirty"; bad_any=1; continue; fi
    ahead="$(git -C "$dir" rev-list --count '@{u}..HEAD' 2>/dev/null || echo 0)"
    if [ "$ahead" -lt 1 ] && [ "$partial" = 0 ]; then bad "bounds:$lane:$repo" "ahead=0（没有提交）"; bad_any=1; continue; fi
    # 只认带 lane 标签的提交（fix(<lane>): …）：同仓多 lane 串行时也能精确划定本 lane 的改动面
    tagged="$(git -C "$dir" log --format='%H' '@{u}..HEAD' 2>/dev/null | while read -r sha; do
      git -C "$dir" log -1 --format='%s' "$sha" | grep -Fq "($lane)" && echo "$sha"
    done)"
    if [ -z "$tagged" ]; then
      if [ "$partial" = 1 ]; then skip "bounds:$lane:$repo" "本 lane 未改（无需改动）"; continue; fi
      bad "bounds:$lane:$repo" "没有标签为 ($lane) 的提交（ahead=$ahead）"; bad_any=1; continue
    fi
    total_tagged=$((total_tagged + $(printf '%s\n' "$tagged" | grep -c .)))
    files="$(for sha in $tagged; do git -C "$dir" show --name-only --format= "$sha"; done | grep -v '^$' | sort -u)"
    out="$(printf '%s\n' "$files" | grep -Ev "$allow" || true)"
    if [ -n "$out" ]; then bad "bounds:$lane:$repo" "越界: $(echo "$out" | head -5 | tr '\n' ' ')"; bad_any=1; continue; fi
    ok "bounds:$lane:$repo" "commits=$(printf '%s\n' "$tagged" | grep -c .) files=$(printf '%s\n' "$files" | grep -c .)"
  done
  if [ "$partial" = 1 ] && [ "$total_tagged" -eq 0 ]; then
    bad "bounds:$lane" "整条 lane 没有任何 ($lane) 提交（该批等于没做）"; bad_any=1
  fi
  return "$bad_any"
}

check_test() { # <lane>
  local lane="${1:-}" cmd file="/tmp/gate-$lane.log"
  cmd="$(lane_test "$lane")"
  if [ "$FAST" = 1 ]; then skip "tests:$lane" "--fast"; return 0; fi
  if [ -z "$cmd" ]; then skip "tests:$lane" "该 lane 无测试命令"; return 0; fi
  local repo; repo="$(lane_repos "$lane" | awk '{print $1}')"
  if ( cd "$ROOT/$repo" && timeout -k 5 600 bash -c "$cmd" >"$file" 2>&1 ); then
    ok "tests:$lane" "log=$file"
  else
    bad "tests:$lane" "exit=$? log=$file :: $(tail -3 "$file" | tr '\n' ' ')"
  fi
}

check_target() { # <lane> 目标项静态锚点（审计报告里的那一条）
  local lane="$1" f
  case "$lane" in
    l1) f=web-search/config.ts
        grep -qE 'endpointIgnored|baseUrlSource' "$f" && ok "target:l1" "baseUrl 来源可判定" || bad "target:l1" "config.ts 缺 baseUrl 来源标记" ;;
    l2) f=pi-agent-handoff/extensions/pi-agent-handoff.ts
        grep -q 'usedThisRun = false' "$f" && ok "target:l2" "取消分支回滚预算" || bad "target:l2" "未找到 usedThisRun 回滚" ;;
    l3) f=pi-session-lock/core.mjs
        grep -qE 'reclaim' "$f" && ok "target:l3" "rename 抢占式接管" || bad "target:l3" "core.mjs 无 reclaim 接管" ;;
    l4) grep -q 'realpathSync' pi-file-write-guard/src/readstate.ts && grep -qE 'tmpdir|TMPDIR' pi-file-write-guard/src/bashgate.ts \
          && ok "target:l4" "realpath 归一 + tmpdir 跳过" || bad "target:l4" "readstate/bashgate 锚点缺失" ;;
    l5) f=pi-session-follow/lib/read.js
        grep -qE 'CHUNK|chunkBytes|64 \* 1024' "$f" && ok "target:l5" "分块读" || bad "target:l5" "read.js 无分块读" ;;
    l6) f=pi-wechat-gateway/src/main.ts
        grep -q 'unhandledRejection' "$f" && grep -q 'Restart=always' pi-wechat-gateway/systemd/pi-wechat-gateway.service \
          && ok "target:l6" "崩溃兜底 + Restart=always" || bad "target:l6" "main.ts/unit 锚点缺失" ;;
    l7) grep -qE 'job\.pid > 1|pid <= 1|pid > 1' pi-auto/src/session/bg.ts \
          && ok "target:l7" "pid 守卫" || bad "target:l7" "bg.ts 无 pid 守卫"
        node -e 'const p=require("./pi-auto/package.json");process.exit((p.files||[]).includes("test")?1:0)' \
          && ok "target:l7:pack" "files 不含 test" || bad "target:l7:pack" "files 仍含 test" ;;
    l8) node -e '
const fs=require("fs");
const repos="pi-agent-handoff context-meter pi-file-write-guard pi-session-lock pi-session-follow pi-mailbox pi-auto web-search pi-wechat-gateway".split(" ");
let bad=[];
for (const r of repos) {
  const p=JSON.parse(fs.readFileSync(`./${r}/package.json`,"utf8"));
  const eng=p.engines?.node||"";
  if (!/>=22\.(19|18)/.test(eng)) bad.push(`${r}:engines=${eng}`);
  for (const k of ["homepage"]) if (!p[k]) bad.push(`${r}:${k} 缺`);
  if (!p.bugs?.url) bad.push(`${r}:bugs.url 缺`);
}
if (bad.length) { console.log(bad.join(" ")); process.exit(1); }' \
          && ok "target:l8" "engines/homepage/bugs 齐" || bad "target:l8" "元数据仍缺（见上）" ;;
    l9) if node pi-mailbox/bin/contract-check.mjs >/tmp/gate-l9-contract.log 2>&1; then
          ok "target:l9" "$(tail -1 /tmp/gate-l9-contract.log)"
        else bad "target:l9" "contract-check 未全 PASS：$(tail -2 /tmp/gate-l9-contract.log | tr '\n' ' ')"; fi
        grep -q 'pi-sub-view' pi-mailbox/bin/contract-check.mjs \
          && bad "target:l9:stale" "仍检查已退役 pi-sub-view" || ok "target:l9:stale" "无退役项" ;;
    l10) grep -q 'apiKeySource' web-search/config.ts \
           && ok "target:l10" "key 来源参与端点判据" || bad "target:l10" "config.ts 缺 apiKeySource" ;;
    l11) grep -q 'bashrc' pi-file-write-guard/test/bashgate.test.ts \
           && ok "target:l11" "~ 目标有回归用例" || bad "target:l11" "缺 ~/$VAR 目标用例" ;;
    l12) grep -qE 'lastHandoffAt = (previous|saved)' pi-agent-handoff/extensions/pi-agent-handoff.ts \
           && ok "target:l12" "debounce 时间戳回滚" || bad "target:l12" "lastHandoffAt 未回滚" ;;
    l13) grep -q 'stolen' pi-session-lock/core.mjs \
           && ok "target:l13" "放回前查 dir 存在" || bad "target:l13" "core.mjs 无 stolen 守卫" ;;
    l14) grep -q 'RestartPreventExitStatus' pi-wechat-gateway/systemd/pi-wechat-gateway.service \
           && ok "target:l14" "配置类退出码不重启" || bad "target:l14" "unit 缺 RestartPreventExitStatus" ;;
    l0) : ;;
  esac
}

run_lane() {
  local lane="${1:-}"
  if [ -z "$lane" ]; then echo "run_lane: 缺少 lane 参数（脚本可能被并发改写）" >&2; exit 1; fi
  if ! lane_repos "$lane" >/dev/null 2>&1; then echo "unknown lane: $lane" >&2; exit 1; fi
  check_bounds "$lane"
  check_target "$lane"
  check_test "$lane"
}

case "$LANE" in
  all) for l in l1 l2 l3 l4 l5 l6 l7 l8 l9 l10 l11 l12 l13 l14; do run_lane "$l"; done ;;
  l0)  # 收口 lane：生成物与注册表一致（父会话自己跑）
      if pi-plugins check >/tmp/gate-l0.log 2>&1; then ok "target:l0" "registry/README 无漂移"; else bad "target:l0" "$(tail -3 /tmp/gate-l0.log | tr '\n' ' ')"; fi
      if pi-plugins doctor >/tmp/gate-l0-doctor.log 2>&1; then ok "target:l0:doctor" "doctor 正常"; else bad "target:l0:doctor" "doctor 异常"; fi ;;
  *) run_lane "$LANE" ;;
esac

printf '\nSUMMARY pass=%d fail=%d skip=%d lane=%s fast=%d\n' "$PASS" "$FAIL" "$SKIP" "$LANE" "$FAST"
if [ "$FAIL" -ne 0 ]; then exit 1; fi
if [ "$SKIP" -ne 0 ] && [ "$PASS" -eq 0 ]; then exit 77; fi
exit 0
