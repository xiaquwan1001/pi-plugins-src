#!/usr/bin/env bash
# 门禁：自研插件「原生能力替代 / 薄封装」整改（2026-12-06）
#   用法: gate.sh [--lane L1|L2|L3|L4|L5|all] [--full]
#   退出: 0 全过 / 1 有 FAIL / 77 该 lane 全部 SKIP（诚实跳过）
#   --full：跑需要真实 pi 会话的 e2e（L2）
set -uo pipefail

# 本仓根由脚本位置推导（`.pi/plans/<batch>/gate.sh` 的上三级）；家目录只用来定位 agent 目录。
# 原来写的是 `${HOME:-/home/<user>}`：HOME 永远存在 ⇒ 那个默认值是死代码 + 把本机路径伪装成"默认"（第 8 轮 A2-07）。
PLUGINS="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
HOME_DIR="${HOME:?HOME 未设置：本门要用它定位 agent 目录}"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME_DIR/.pi/agent}"
SKILLS="$AGENT_DIR/skills"
SLUG="$PLUGINS/.pi/plans/plugin-native-remediation-20261206"
LANE="all"
FULL=0
while [ $# -gt 0 ]; do
  case "$1" in
    --lane) LANE="${2:-all}"; shift 2 ;;
    --full) FULL=1; shift ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

FAILS=0
PASSES=0
SKIPS=0
TAG=""
pass() { PASSES=$((PASSES+1)); printf '  PASS  %s\n' "$*"; }
fail() { FAILS=$((FAILS+1)); printf '  FAIL  %s\n' "$*"; }
skip() { SKIPS=$((SKIPS+1)); printf '  SKIP  %s\n' "$*"; }
section() { printf '\n[%s] %s\n' "$1" "$2"; }

run_boxed() { # run_boxed <秒> <cmd...>
  local secs="$1"; shift
  timeout -k 10 "$secs" "$@"
}

# need <路径> <说明>：本机外（路径不存在）⇒ 记 SKIP 返回 1，调用方 `|| return` 退出该 lane。
# 用它取代 `[ -f X ] || fail`：缺目标不是回归，红会训练人无视红（三态口径，第 8 轮 A2-07）。
need() {
  [ -e "$1" ] && return 0
  skip "无 $1（$2；本机外 checkout）"
  return 1
}

# ---------------------------------------------------------------- helpers
# 解析 SKILL.md frontmatter：输出 "name\t描述长度\t是否有description"
fm() {
  python3 - "$1" <<'PY'
import sys,re
p=sys.argv[1]
try:
    t=open(p,encoding="utf-8").read()
except OSError:
    print("\t\t0"); raise SystemExit
m=re.match(r"^---\n(.*?)\n---\n", t, re.S)
if not m: print("\t\t0"); raise SystemExit
fm=m.group(1)
name=""
desc=None
for line in fm.splitlines():
    if line.startswith("name:"): name=line.split(":",1)[1].strip().strip('"\'')
    if line.startswith("description:"): desc=line.split(":",1)[1].strip().strip('"\'')
print(f"{name}\t{len(desc) if desc else -1}\t{1 if desc else 0}")
PY
}

check_skill() { # check_skill <path> <expect-name> <max-chars>
  local p="$1" want="$2" max="$3"
  if [ ! -f "$p" ]; then fail "缺少技能 $p"; return; fi
  local name dlen has
  IFS=$'\t' read -r name dlen has < <(fm "$p")
  [ "$name" = "$want" ] && pass "frontmatter name=$want" || fail "frontmatter name=$name（应为 $want）"
  if [ "$has" != "1" ]; then fail "缺少 description"; return; fi
  if [ "$dlen" -ge 1 ] && [ "$dlen" -le "$max" ]; then pass "description 长度 $dlen ≤ $max"; else fail "description 长度 $dlen（应为 1..$max）"; fi
  if grep -q '^## 触发词' "$p"; then pass "正文含「## 触发词」"; else fail "正文缺「## 触发词」"; fi
}

# ---------------------------------------------------------------- L1
lane_L1() {
  section L1 "browser-skill：firefox-browser-prompt → 原生 skill"
  need "$SKILLS" "skills 目录" || return
  local dir="$SKILLS/research/firefox-browser"
  local p="$dir/SKILL.md"
  local refs="$dir/references/browser-details.md"
  check_skill "$p" firefox-browser 120
  if [ -f "$refs" ] && [ "$(wc -c <"$refs")" -ge 800 ]; then pass "references/browser-details.md 存在且 ≥800B"; else fail "references/browser-details.md 缺失或过小"; fi
  if [ -f "$p" ] && grep -q 'references/browser-details.md' "$p"; then pass "SKILL.md 指向 references/browser-details.md"; else fail "SKILL.md 未指向 references/browser-details.md"; fi
  if [ -d "$dir" ] && find "$dir" -name '*.ts' -o -name '*.js' -o -name '*.mjs' | grep -q .; then fail "技能目录里出现可执行代码（应纯文档）"; else pass "技能目录无可执行代码"; fi
  if [ -f "$p" ] && grep -Eq 'provider="browser"|provider=browser' "$p"; then pass "常驻判据含 provider=browser"; else fail "常驻判据缺 provider=browser"; fi
  if [ -d "$PLUGINS/firefox-browser-prompt" ]; then
    head -20 "$PLUGINS/firefox-browser-prompt/README.md" | grep -q '退役' && pass "原仓 README 有退役横幅" || fail "原仓 README 缺退役横幅"
    grep -q '退役' "$PLUGINS/firefox-browser-prompt/CHANGELOG.md" && pass "原仓 CHANGELOG 记退役" || fail "原仓 CHANGELOG 未记退役"
  else
    skip "原仓已按用户决定删除（退役记录见 archive/README.md）"
  fi
  skip "SKILL 被新会话正确注入（需重启/TUI 人工验：新会话 system prompt 出现 description，正文仅按需 read）"
}

# ---------------------------------------------------------------- L2
lane_L2() {
  section L2 "review-chain-workflow：扩展 → file-backed workflow 脚本 + skill"
  need "$SKILLS" "skills 目录" || return
  local repo="$PLUGINS/pi-review-chain"
  local skilldir="$SKILLS/software-development/review-chain"
  local wf="$skilldir/scripts/review-chain.js"
  local sp="$skilldir/SKILL.md"
  local tst="$skilldir/scripts/test-review-chain.mjs"
  if [ -f "$wf" ]; then pass "skill/scripts/review-chain.js 存在"; else fail "缺 workflows/review-chain.js"; return; fi
  if run_boxed 30 node -e 'const fs=require("fs");new Function("runs","args",fs.readFileSync(process.argv[1],"utf8"));' "$wf" 2>/dev/null; then
    pass "脚本可按 workflow statement body 解析"
  else fail "脚本解析失败（new Function）"; fi
  if run_boxed 180 node --test "$tst" >/tmp/gate-L2-test.log 2>&1; then
    pass "node --test 全绿（$(grep -c '^ok ' /tmp/gate-L2-test.log || true) 条 ok）"
  else
    fail "node --test 失败，见 /tmp/gate-L2-test.log"
  fi
  if [ -d "$repo" ]; then
    if python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));sys.exit(0 if "extensions" not in d.get("pi",{}) else 1)' "$repo/package.json"; then
      pass "package.json 不再装扩展（无 pi.extensions）"
    else fail "package.json 仍声明 pi.extensions"; fi
  else
    skip "原仓已按用户决定删除（活资产在 skill/scripts/）"
  fi
  check_skill "$sp" review-chain 120
  if [ -f "$sp" ] && grep -q 'review-chain.js' "$sp"; then pass "skill 指向 review-chain.js"; else fail "skill 未指向 review-chain.js"; fi
  if [ -f "$sp" ] && grep -q '\$HOME' "$sp"; then pass "skill 说明 \$HOME 展开（可移植）"; else fail "skill 缺 \$HOME 展开说明"; fi
  if [ "$FULL" = "1" ] && [ -f "$repo/scripts/e2e.sh" ]; then
    if run_boxed 960 bash "$repo/scripts/e2e.sh" >/tmp/gate-L2-e2e.log 2>&1; then
      pass "真实 e2e（review→fix）通过"
    else fail "真实 e2e 失败，见 /tmp/gate-L2-e2e.log"; fi
  else
    skip "真实 e2e（review→fix，约 5–10 分钟 + 模型费用）：加 --full 跑"
  fi
}

# ---------------------------------------------------------------- L3
lane_L3() {
  section L3 "subview-retire：pi-sub-view → 原生 /subagents-fleet"
  need "$AGENT_DIR" "agent 目录" || return
  command -v rg >/dev/null 2>&1 || { skip "无 rg（跳过 L3 的源码扫描）"; return; }
  local repo="$PLUGINS/pi-sub-view"
  if [ -d "$repo" ]; then
    [ -n "$(git -C "$repo" tag -l legacy-subview-1.1.0)" ] && pass "tag legacy-subview-1.1.0 存在" || fail "缺 tag legacy-subview-1.1.0"
    head -25 "$repo/README.md" | grep -q '退役' && pass "README 有退役横幅" || fail "README 缺退役横幅"
    head -25 "$repo/README.md" | grep -q 'subagents-fleet' && pass "README 指向 /subagents-fleet" || fail "README 未指向 /subagents-fleet"
    grep -q '退役' "$repo/CHANGELOG.md" && pass "CHANGELOG 记退役" || fail "CHANGELOG 未记退役"
  else
    skip "原仓已按用户决定删除（退役记录见 archive/README.md）"
  fi
  # 注意：~/.pi/agent/.gitignore 把 npm/ 整体忽略，rg 默认尊重 ignore ⇒ 必须 --no-ignore。
  # 已装的 pi-subagents 不存在 = 本机外/未装：SKIP，不判红。
  if [ ! -d "$AGENT_DIR/npm/node_modules/pi-subagents/bundle" ]; then
    skip "无 $AGENT_DIR/npm/node_modules/pi-subagents/bundle（本机外/未装）"
  elif rg --no-ignore -q 'registerCommand\("subagents-fleet"' "$AGENT_DIR/npm/node_modules/pi-subagents/bundle" 2>/dev/null; then
    pass "已安装 pi-subagents 注册了 /subagents-fleet"
  else fail "已安装 pi-subagents 未见 /subagents-fleet（原生替代不成立）"; fi
  local hits
  hits=$(rg -n --glob '!pi-sub-view/**' --glob '!sessions.md' --glob '!README.md' --glob '!registry.tsv' \
    -e 'from "pi-sub-view|import\("pi-sub-view|require\("pi-sub-view' "$PLUGINS" 2>/dev/null | head -5 || true)
  if [ -z "$hits" ]; then pass "无其它仓 import pi-sub-view"; else fail "仍有仓 import pi-sub-view：$hits"; fi
  skip "TUI 冒烟：/subagents-fleet 选中子代理并 steer（需交互会话人工验）"
}

# ---------------------------------------------------------------- L4
lane_L4() {
  section L4 "fork-absorb：pi-session-fork → pi-session-lock 内部模块"
  need "$PLUGINS/pi-session-lock" "pi-session-lock 目录（已退役）" || return
  command -v rg >/dev/null 2>&1 || { skip "无 rg（跳过 L4 的源码扫描）"; return; }
  local lock="$PLUGINS/pi-session-lock"
  local fork="$PLUGINS/pi-session-fork"
  if [ -f "$lock/lib/fork.mjs" ] && grep -q 'export async function forkSessionWithReplay' "$lock/lib/fork.mjs"; then
    pass "lock 有 lib/fork.mjs 且导出 forkSessionWithReplay"
  else fail "lock/lib/fork.mjs 缺失或未导出"; fi
  # 扩展在 extensions/ 下，ESM 相对解析必须是 ../lib/fork.mjs（./lib 在该位置不可解析）。
  if grep -Eq 'from "\.\./lib/fork\.mjs"' "$lock/extensions/session-lock.ts"; then
    pass "lock 扩展改用本地 lib/fork.mjs（../lib/fork.mjs）"
  else fail "lock 扩展未改 import（应为 ../lib/fork.mjs）"; fi
  if python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));sys.exit(1 if "pi-session-fork" in d.get("dependencies",{}) else 0)' "$lock/package.json"; then
    pass "lock 不再依赖 pi-session-fork 包"
  else fail "lock 仍依赖 pi-session-fork"; fi
  if run_boxed 300 node --test "$lock/test/fork.test.mjs" >/tmp/gate-L4-fork.log 2>&1; then
    pass "lock fork 单测通过"
  else fail "lock fork 单测失败，见 /tmp/gate-L4-fork.log"; fi
  if [ -d "$fork" ]; then
    rg -q 'registerCommand\(\s*"fork-session"' "$fork" --glob '!README.md' --glob '!CHANGELOG.md' 2>/dev/null \
      && fail "pi-session-fork 仍注册 /fork-session" || pass "pi-session-fork 不再注册 /fork-session"
    head -20 "$fork/README.md" | grep -q '退役' && pass "fork README 有退役横幅" || fail "fork README 缺退役横幅"
    # 历史口径：2026-12-05 本批在 fork 仓打了退役 tag `legacy-fork-0.1.0`，0.1.0 是那批的标签名而非现读版本，勿改。
    [ -n "$(git -C "$fork" tag -l legacy-fork-0.1.0)" ] && pass "tag legacy-fork-0.1.0 存在" || fail "缺 tag legacy-fork-0.1.0"
  else
    skip "pi-session-fork 已按用户决定删除（重放逻辑在 lock/lib/fork.mjs）"
  fi
}

# ---------------------------------------------------------------- L5
lane_L5() {
  section L5 "ssot-wiring：settings / registry / 生成物（L0 亲自做）"
  need "$PLUGINS/registry.tsv" "registry.tsv" || return
  local retired=(../../pi-plugins/firefox-browser-prompt ../../pi-plugins/pi-review-chain ../../pi-plugins/pi-sub-view ../../pi-plugins/pi-session-fork)
  local pkg
  if [ ! -f "$AGENT_DIR/settings.json" ]; then
    skip "无 $AGENT_DIR/settings.json（本机外：settings 的 4 条摘除判据无从判）"
  else
    for pkg in "${retired[@]}"; do
      if python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));sys.exit(1 if sys.argv[2] in d.get("packages",[]) else 0)' "$AGENT_DIR/settings.json" "$pkg"; then
        pass "settings 已摘除 $pkg"
      else fail "settings 仍加载 $pkg"; fi
    done
  fi
  local name
  for name in firefox-browser-prompt pi-review-chain pi-sub-view pi-session-fork; do
    row=$(awk -F'\t' -v n="$name" '$1==n' "$PLUGINS/registry.tsv")
    if [ -z "$row" ]; then
      pass "registry 已删 $name 行（已删除，见 archive/README.md）"
    elif printf '%s' "$row" | grep -q '退役'; then
      pass "registry 行 $name 标退役"
    else fail "registry 行 $name 未标退役"; fi
  done
  if [ ! -f "$AGENT_DIR/SKILLS-INDEX.md" ]; then skip "无 $AGENT_DIR/SKILLS-INDEX.md（本机外）"
  else
    if grep -q '`firefox-browser`' "$AGENT_DIR/SKILLS-INDEX.md"; then pass "SKILLS-INDEX 含 firefox-browser"; else fail "SKILLS-INDEX 缺 firefox-browser（跑 skills-index）"; fi
    if grep -q '`review-chain`' "$AGENT_DIR/SKILLS-INDEX.md"; then pass "SKILLS-INDEX 含 review-chain"; else fail "SKILLS-INDEX 缺 review-chain（跑 skills-index）"; fi
  fi
  # doctor 读 settings.json、docs-health 读 agent 目录下的 memory/ ⇒ 两条都以「本机 agent 目录」为前提。
  # 缺 settings.json = 本机外：记 SKIP（不判红，也不静默 PASS）。工具本身缺失同样 SKIP。
  if [ ! -f "$AGENT_DIR/settings.json" ]; then
    skip "本机外 agent 目录（$AGENT_DIR）：跳过 pi-plugins doctor / docs-health"
  else
    if ! command -v pi-plugins >/dev/null 2>&1; then skip "无 pi-plugins CLI（跳过 doctor）"
    elif run_boxed 120 pi-plugins doctor >/tmp/gate-L5-doctor.log 2>&1; then pass "pi-plugins doctor 通过"
    else fail "pi-plugins doctor 失败，见 /tmp/gate-L5-doctor.log"; fi
    if ! command -v docs-health >/dev/null 2>&1; then skip "无 docs-health（跳过文档体检）"
    elif run_boxed 180 docs-health --brief --fail-on fail >/tmp/gate-L5-docs.log 2>&1; then pass "docs-health 0 FAIL"
    else fail "docs-health 有 FAIL，见 /tmp/gate-L5-docs.log"; fi
  fi
}

# ---------------------------------------------------------------- main
run_lane() {
  case "$1" in
    L1) lane_L1 ;;
    L2) lane_L2 ;;
    L3) lane_L3 ;;
    L4) lane_L4 ;;
    L5) lane_L5 ;;
    *) echo "未知 lane: $1" >&2; exit 2 ;;
  esac
}

if [ "$LANE" = "all" ]; then
  for l in L1 L2 L3 L4 L5; do
    run_lane "$l"
  done
else
  run_lane "$LANE"
fi

printf '\n== 汇总：PASS %d / FAIL %d / SKIP %d ==\n' "$PASSES" "$FAILS" "$SKIPS"
if [ "$FAILS" -gt 0 ]; then exit 1; fi
if [ "$PASSES" -eq 0 ] && [ "$SKIPS" -gt 0 ]; then exit 77; fi
exit 0
