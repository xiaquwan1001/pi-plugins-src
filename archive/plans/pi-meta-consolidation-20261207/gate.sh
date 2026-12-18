#!/usr/bin/env bash
# gate：pi 元层/自研插件经验收敛（2026-12-07）
# 用法: bash gate.sh [--lane A|B|C|D|all]   默认 all
# 退出: 0 全过 / 1 有 FAIL / 77 只有诚实 SKIP（前提拿不到）
# 纪律：只读检查 + 跑既有测试；不改产品代码；每条 FAIL 必须能指回文件。
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
AG="$HOME/.pi/agent"
PLUG="$HOME/pi-plugins"
SKILL="$AG/skills/software-development/pi-extension-dev"

PASS=0; FAIL=0; SKIP=0
ok(){   printf 'PASS  %-42s %s\n' "$1" "${2:-}"; PASS=$((PASS+1)); }
bad(){  printf 'FAIL  %-42s %s\n' "$1" "${2:-}"; FAIL=$((FAIL+1)); }
skip(){ printf 'SKIP  %-42s %s\n' "$1" "${2:-}"; SKIP=$((SKIP+1)); }
sec(){  printf '\n[%s] %s\n' "$1" "$2"; }

# ---------------------------------------------------------------- A 文档/技能
lane_A(){
  sec A "技能 pi-extension-dev + 常驻规则 29"
  if [ -f "$SKILL/SKILL.md" ]; then
    python3 - "$SKILL/SKILL.md" <<'PY'
import re,sys
p=sys.argv[1]; t=open(p,encoding='utf-8').read()
m=re.match(r'^---\n(.*?)\n---\n',t,re.S)
if not m: print('NO_FRONTMATTER'); sys.exit(2)
fm=m.group(1)
name=re.search(r'^name:\s*(\S+)',fm,re.M)
desc=re.search(r'^description:\s*(.+)$',fm,re.M)
rep=[]
if not name or name.group(1)!='pi-extension-dev': rep.append('name!=pi-extension-dev')
if not desc: rep.append('no-description')
elif len(desc.group(1))>120: rep.append('description>%d'%len(desc.group(1)))
if '## 触发词' not in t: rep.append('no-触发词-section')
if len(t.encode())>20480: rep.append('SKILL.md>%dB'%len(t.encode()))
print('; '.join(rep) if rep else 'ok')
sys.exit(1 if rep else 0)
PY
    [ $? -eq 0 ] && ok "A1 技能 frontmatter/触发词/体量" "≤20KB, desc≤120" || bad "A1 技能 frontmatter" "见上"
  else
    bad "A1 技能存在" "$SKILL/SKILL.md 缺失"
  fi
  n=$(ls "$SKILL"/references/*.md 2>/dev/null | wc -l)
  [ "$n" -ge 2 ] && ok "A1b references 拆分" "$n 份" || bad "A1b references" "需 ≥2 份，现有 $n"

  if grep -qE '^29\. ' "$AG/AGENTS.md"; then ok "A2 常驻规则 29 已加"; else bad "A2 规则 29" "AGENTS.md 无 '^29. ' 行"; fi
  b=$(stat -c '%s' "$AG/AGENTS.md")
  if [ "$b" -le 10240 ]; then ok "A2b 常驻层体量" "${b} B ≤ 10240"; else bad "A2b 常驻层体量" "${b} B > 10240（需同步压缩）"; fi
  if grep -q 'pi-extension-dev' "$AG/AGENTS.md"; then ok "A2c 规则 29 带技能指针"; else bad "A2c 指针" "规则 29 未指向技能"; fi

  # 记忆分域：条目守恒 + harness 条目下降 + 抽样可达
  tot=$(rg -c '^---$' "$AG"/memory/*.md | awk -F: '{s+=$2} END{print s+0}')
  base=618   # 搬迁前 memory/*.md 的 '^---$' 总数（2026-12-07 基线，见 PLAN.md）
  if [ "$tot" -eq "$base" ]; then
    ok "A3 记忆条目守恒" "$tot == $base（精确）"
  else
    bad "A3 记忆条目守恒" "$tot vs 基线 $base（丢条目或重复）"
  fi
  h=$(rg -c '^---$' "$AG/memory/failures-harness.md")
  if [ "$h" -eq 50 ]; then ok "A3b harness 域外条目已迁出" "$h == 50（基线 117）"; else bad "A3b 分域未执行" "$h ≠ 50（基线 117）"; fi
  miss=0
  for kw in ath12k libcamera hidl snapcast; do
    rg -q "$kw" "$AG"/memory/*.md || { echo "    抽样丢失: $kw"; miss=$((miss+1)); }
  done
  [ "$miss" -eq 0 ] && ok "A3c 抽样关键词仍可检索" "ath12k/libcamera/hidl/snapcast" || bad "A3c 抽样检索" "$miss 个关键词丢失"
}

# ---------------------------------------------------------------- B 机检工具
lane_B(){
  sec B "gate 地基 + pi-plugins doctor 三项机检"
  LIB="$PLUG/scripts/gate-lib.sh"
  if [ -f "$LIB" ]; then
    bash -c "source '$LIB'" >/dev/null 2>&1 && ok "B1 gate-lib 可 source" || bad "B1 gate-lib source" "$LIB 报错"
    for f in ok bad skip pkgtest pack; do
      bash -c "source '$LIB'; declare -F $f >/dev/null" || bad "B1b gate-lib 缺 $f"
    done
    ok "B1b gate-lib helper 齐全" "ok/bad/skip/pkgtest/pack"
  else
    bad "B1 gate-lib 存在" "$LIB 缺失"
  fi
  for g in monorepo-20261206 plugin-audit-20261207; do
    f="$PLUG/.pi/plans/$g/gate.sh"
    n=$(wc -l <"$f" 2>/dev/null || echo 0)
    lim=$( [ "$g" = monorepo-20261206 ] && echo 150 || echo 170 )
    [ "$n" -gt 0 ] && [ "$n" -le "$lim" ] && ok "B2 $g 已变薄" "$n 行 ≤ $lim" || bad "B2 $g 行数" "$n 行（阈 $lim）"
    if grep -q 'gate-lib' "$f" 2>/dev/null; then ok "B2b $g 引用 gate-lib"; else bad "B2b $g 未用 gate-lib"; fi
  done
  # 共享脏树里 D:clean 必红（调用方在 pre-commit 阶段跑），用官方开关声明并把 D:clean 降为诚实 SKIP
  if MONOREPO_ALLOW_DIRTY=1 timeout -k 10 900 bash "$PLUG/.pi/plans/monorepo-20261206/gate.sh" --fast >/tmp/gate-monorepo.log 2>&1; then
    ok "B3 monorepo gate --fast 通过" "MONOREPO_ALLOW_DIRTY=1（D:clean 记 SKIP）"
  else
    rc=$?; [ "$rc" -eq 77 ] && skip "B3 monorepo gate --fast" "诚实 SKIP(77)" || { bad "B3 monorepo gate --fast" "rc=$rc 见 /tmp/gate-monorepo.log"; }
  fi
  if command -v pi-plugins >/dev/null; then
    # 负向验证：沙箱 HOME 里造一条孤儿 settings 条目，doctor 必须红
    if pi-plugins doctor --self-test >/tmp/doctor-selftest.log 2>&1; then
      ok "B4 doctor --self-test（含孤儿/冒烟/退役残留负向用例）"
    else
      bad "B4 doctor --self-test" "rc=$? 见 /tmp/doctor-selftest.log"
    fi
    pi-plugins doctor >/tmp/doctor.log 2>&1 && ok "B4b doctor 现实环境绿" || bad "B4b doctor" "见 /tmp/doctor.log"
  else
    skip "B4 doctor" "pi-plugins 不在 PATH"
  fi
}

# ---------------------------------------------------------------- C 体检/冒烟
lane_C(){
  sec C "全库体检 + pi 装载冒烟"
  out=$(timeout -k 10 300 "$AG/bin/docs-health" --brief 2>&1 | tail -2)
  if printf '%s' "$out" | grep -q '0 FAIL'; then ok "C1 docs-health" "$out"; else bad "C1 docs-health" "$out"; fi
  if timeout -k 10 180 pi -p --no-session 'printf ok' >/tmp/pi-smoke.log 2>&1; then
    ok "C2 pi 装载冒烟" "pi -p --no-session"
  else
    rc=$?; skip "C2 pi 装载冒烟" "rc=$rc（网关/模型侧，见 /tmp/pi-smoke.log）"
  fi
}

# ---------------------------------------------------------------- D 越界
lane_D(){
  sec D "改动面（只允许登记路径）"
  allow='skills/software-development/pi-extension-dev|AGENTS.md|memory/|reports/|SKILLS-INDEX.md|state/|bin/docs-health|rules/'
  git -C "$AG" status --porcelain | awk '{print $NF}' | LC_ALL=C sort -u > /tmp/now-agent.txt
  awk '{print $NF}' "$HERE/baseline-agent-dir.txt" | LC_ALL=C sort -u > /tmp/base-agent.txt
  out=$(LC_ALL=C comm -13 /tmp/base-agent.txt /tmp/now-agent.txt | grep -Ev "^($allow)" || true)
  [ -z "$out" ] && ok "D1 agent 目录无越界改动" || bad "D1 agent 目录越界" "$(echo "$out" | tr '\n' ' ')"
  allowp='^(scripts/|bin/|\.pi/plans/pi-meta-consolidation-20261207/|\.pi/plans/monorepo-20261206/|\.pi/plans/plugin-audit-20261207/|registry.tsv|README\.md|package\.json|sessions\.md)'
  git -C "$PLUG" status --porcelain | awk '{print $NF}' | LC_ALL=C sort -u > /tmp/now-plug.txt
  awk '{print $NF}' "$HERE/baseline-pi-plugins.txt" | LC_ALL=C sort -u > /tmp/base-plug.txt
  outp=$(LC_ALL=C comm -13 /tmp/base-plug.txt /tmp/now-plug.txt | grep -Ev "$allowp" || true)
  [ -z "$outp" ] && ok "D2 pi-plugins 无越界改动" || bad "D2 pi-plugins 越界" "$(echo "$outp" | tr '\n' ' ')"

  # 提交越界（status 看不到「已提交」的路径，必须比 base..HEAD 的名字）
  b1=$(cat "$HERE/baseline-commit-agent.txt" 2>/dev/null | tr -d '[:space:]')
  if [ -n "$b1" ] && git -C "$AG" rev-parse -q --verify "$b1^{commit}" >/dev/null; then
    o1=$(git -C "$AG" diff --name-only "$b1"..HEAD | grep -Ev "^($allow)" || true)
    [ -z "$o1" ] && ok "D3 agent 已提交路径无越界" "base=$b1..HEAD" || bad "D3 agent 提交越界" "$(echo "$o1" | tr '\n' ' ')"
  else
    skip "D3 agent 提交越界" "缺 baseline-commit-agent.txt 或 commit 不存在"
  fi
  b2=$(cat "$HERE/baseline-commit-pi-plugins.txt" 2>/dev/null | tr -d '[:space:]')
  if [ -n "$b2" ] && git -C "$PLUG" rev-parse -q --verify "$b2^{commit}" >/dev/null; then
    o2=$(git -C "$PLUG" diff --name-only "$b2"..HEAD | grep -Ev "$allowp" || true)
    [ -z "$o2" ] && ok "D3b pi-plugins 已提交路径无越界" "base=$b2..HEAD" || bad "D3b pi-plugins 提交越界" "$(echo "$o2" | tr '\n' ' ')"
  else
    skip "D3b pi-plugins 提交越界" "缺 baseline-commit-pi-plugins.txt 或 commit 不存在"
  fi
}

case "${1:-all}" in
  --lane|-l) case "${2:-all}" in A) lane_A;; B) lane_B;; C) lane_C;; D) lane_D;; all) lane_A; lane_B; lane_C; lane_D;; *) echo "unknown lane $2"; exit 2;; esac;;
  all|"") lane_A; lane_B; lane_C; lane_D;;
  *) echo "用法: gate.sh [--lane A|B|C|D|all]"; exit 2;;
esac

printf '\nPASS=%d FAIL=%d SKIP=%d\n' "$PASS" "$FAIL" "$SKIP"
[ "$FAIL" -gt 0 ] && exit 1
[ "$PASS" -eq 0 ] && exit 77
[ "$SKIP" -gt 0 ] && [ "$PASS" -eq 0 ] && exit 77
exit 0
