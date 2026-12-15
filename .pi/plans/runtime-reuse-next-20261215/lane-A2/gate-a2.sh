#!/usr/bin/env bash
# lane A2 gate — 真实 12 扩展集 4 cwd PSS（安装版 vs 打补丁 dist）
# 口径（2026-12-15 父会话订正）：
#   旧「补丁 < 对照」与「≤150MB」在真实 12 扩展集下不成立——4 个互异 cwd 各首访一次，
#   旧/新都各编译 48 份（补丁按 (cwd,path) 键控，只省「跨 cwd 复访/reload」），实测
#   对照 ≈219 MB、补丁 ≈221 MB（219 原读数已复现；早先 137 MB 是 subagent 子进程 env
#   PI_SUBAGENT_CHILD 等把扩展工具面关掉导致的假读数，探针现已清洗这些 env）。
# 本门只断言事实可复现 + 补丁不回归（≤对照+15MB）+ err=0 + 替代腿（lane-A/gate-a.sh）绿。
set -u
ROOT="/home/xuqianhui/pi-plugins"
DIR="$ROOT/.pi/plans/runtime-reuse-next-20261215/lane-A2"
PROBE="$DIR/probe-4cwd.mjs"
BASE="/home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent"
PATCHED="/home/xuqianhui/work/pi-upstream/packages/coding-agent"
pass=0; fail=0; skip=0
ok(){ pass=$((pass+1)); printf 'PASS  %s\n' "$1"; }
bad(){ fail=$((fail+1)); printf 'FAIL  %s\n' "$1"; }
note(){ skip=$((skip+1)); printf 'SKIP  %s\n' "$1"; }
command -v node >/dev/null || { echo "SKIP: 没有 node"; exit 2; }
[ -f "$PROBE" ] || { echo "SKIP: 缺 $PROBE"; exit 2; }
[ -f "$BASE/dist/index.js" ] && [ -f "$PATCHED/dist/index.js" ] || { echo "SKIP: 缺 dist"; exit 2; }

base_out="$(timeout -k 15 300 node "$PROBE" "$BASE" 2>/tmp/gate-a2-base.err | tail -1)"
patch_out="$(timeout -k 15 300 node "$PROBE" "$PATCHED" 2>/tmp/gate-a2-patched.err | tail -1)"
bp="$(printf '%s' "$base_out" | grep -oE '"finalPss":[0-9.]+' | cut -d: -f2)"
pp="$(printf '%s' "$patch_out" | grep -oE '"finalPss":[0-9.]+' | cut -d: -f2)"
pe="$(printf '%s' "$patch_out" | grep -oE '"err":[0-9]+' | cut -d: -f2)"
if [ -n "${bp:-}" ] && [ -n "${pp:-}" ]; then
  [ "${pe:-1}" = "0" ] && ok "补丁组装载 err=0（对照=${bp}MB 补丁=${pp}MB）" || bad "补丁组扩展 err=${pe:-?}"
  awk -v b="$bp" 'BEGIN{exit !(b>=180)}' && ok "对照 finalPss=${bp}MB ≥ 180MB（219 量级复现，非子进程假读数）" || bad "对照 finalPss=${bp}MB < 180MB（疑似子进程 env 未清洗）"
  awk -v b="$bp" -v p="$pp" 'BEGIN{exit !(p<=b+15)}' && ok "补丁不回归（${pp} ≤ 对照+15=${bp}+15 MB）" || bad "补丁回归（${pp} > ${bp}+15 MB）"
else
  bad "探针读数缺失 base=[$base_out] patch=[$patch_out]"
fi
timeout -k 15 300 bash "$ROOT/.pi/plans/pi-runtime-reuse-20261215/lane-A/gate-a.sh" >/tmp/gate-a2-laneA.log 2>&1
[ $? -eq 0 ] && ok "替代腿 lane-A/gate-a.sh 绿（moduleLoads 不随跨 cwd reload 增长）" || bad "lane-A/gate-a.sh 红（/tmp/gate-a2-laneA.log）"
grep -qE '219' "$ROOT/.pi/plans/pi-runtime-reuse-20261215/lane-A/PR.md" && grep -qE '[0-9]+([.][0-9]+)? ?MB' "$ROOT/.pi/plans/pi-runtime-reuse-20261215/lane-A/PR.md" && ok "PR.md 含 219 量级实测读数" || bad "PR.md 缺 219 实测读数"
printf '\nSUMMARY pass=%d fail=%d skip=%d\n' "$pass" "$fail" "$skip"
[ "$fail" -gt 0 ] && exit 1
[ "$skip" -gt 0 ] && exit 2
exit 0
