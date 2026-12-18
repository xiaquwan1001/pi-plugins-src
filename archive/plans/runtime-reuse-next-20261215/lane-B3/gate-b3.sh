#!/usr/bin/env bash
# lane B3 gate — ambient=on 副作用 + session_start 拆解
set -u
ROOT="/home/xuqianhui/pi-plugins"
DIR="$ROOT/.pi/plans/runtime-reuse-next-20261215/lane-B3"
PROBE="$DIR/probe-sideeffects.mjs"
pass=0; fail=0; skip=0
ok(){ pass=$((pass+1)); printf 'PASS  %s\n' "$1"; }
bad(){ fail=$((fail+1)); printf 'FAIL  %s\n' "$1"; }
note(){ skip=$((skip+1)); printf 'SKIP  %s\n' "$1"; }
command -v node >/dev/null || { echo "SKIP: 没有 node"; exit 2; }
[ -f "$PROBE" ] || { echo "SKIP: 缺 $PROBE"; exit 2; }
timeout -k 15 420 node "$PROBE" >/tmp/gate-b3-probe.log 2>&1
rc=$?
if [ "$rc" = "0" ] && [ -s /tmp/gate-b3-probe.log ]; then ok "探针 rc=0 且有输出（$(wc -l </tmp/gate-b3-probe.log) 行）"; else bad "探针失败 rc=$rc（/tmp/gate-b3-probe.log）"; fi
grep -qiE 'off' /tmp/gate-b3-probe.log && grep -qiE 'on' /tmp/gate-b3-probe.log && ok "探针含 off/on 对照" || bad "探针缺 off/on 对照"
grep -qE 'session_start|ms' "$DIR/LANE.md" && grep -qE '[0-9]+([.][0-9]+)? ?ms' "$DIR/LANE.md" && ok "LANE.md 有 session_start 数字拆解" || bad "LANE.md 缺 session_start 数字拆解"
# 改动域：只允许本批 PLAN 列出的四个 lane 落点（-uall 展开未跟踪目录，否则整批目录被折叠成一行）
out="$(cd "$ROOT" && git status --porcelain -uall | awk '{print $2}' | grep -vE '^(\.pi/plans/runtime-reuse-next-20261215/(PLAN\.md$|lane-(B3|A2|B2|C2)/)|pi-session-integrity/|\.pi/plans/pi-runtime-reuse-20261215/lane-A/)')"
[ -z "$out" ] && ok "改动域在 lane-B3 内" || bad "越界改动：$out"
printf '\nSUMMARY pass=%d fail=%d skip=%d\n' "$pass" "$fail" "$skip"
[ "$fail" -gt 0 ] && exit 1
[ "$skip" -gt 0 ] && exit 2
exit 0
