#!/usr/bin/env bash
# lane C2 gate — pi-session-integrity 复核遗留两项
set -u
ROOT="/home/xuqianhui/pi-plugins"
PKG="$ROOT/pi-session-integrity"
pass=0; fail=0; skip=0
ok(){ pass=$((pass+1)); printf 'PASS  %s\n' "$1"; }
bad(){ fail=$((fail+1)); printf 'FAIL  %s\n' "$1"; }
note(){ skip=$((skip+1)); printf 'SKIP  %s\n' "$1"; }
cd "$PKG" 2>/dev/null || { echo "SKIP: 缺 $PKG"; exit 2; }
command -v node >/dev/null || { echo "SKIP: 没有 node"; exit 2; }

# 1) 改动域
out="$(cd "$ROOT" && git status --porcelain | awk '{print $2}' | grep -vE '^(pi-session-integrity/|\.pi/plans/)')"
[ -z "$out" ] && ok "改动域在 pi-session-integrity/ 内" || bad "越界改动：$out"

# 2) 全量测试
timeout -k 15 600 npm test >/tmp/gate-c2-tests.log 2>&1
rc=$?
p="$(grep -oE '^(ℹ|#) pass [0-9]+' /tmp/gate-c2-tests.log | tail -1 | grep -oE '[0-9]+')"
f="$(grep -oE '^(ℹ|#) fail [0-9]+' /tmp/gate-c2-tests.log | tail -1 | grep -oE '[0-9]+')"
if [ "$rc" = "0" ] && [ "${f:-1}" = "0" ] && [ "${p:-0}" -ge 72 ]; then
  ok "全量测试 pass=$p fail=$f（基线 70，新增 ≥2）"
else
  bad "全量测试异常 pass=${p:-?} fail=${f:-?} rc=$rc（/tmp/gate-c2-tests.log）"
fi

# 3) CORE_API_VERSION 仍是 3
grep -qE 'CORE_API_VERSION\s*=\s*3' core.mjs && ok "CORE_API_VERSION 仍为 3" || bad "CORE_API_VERSION 变了"

# 4) 阴性对照：把新测试放到 HEAD（旧码）必须红
code_commit="$(git -C "$ROOT" log -1 --format=%H -- pi-session-integrity/src 2>/dev/null)"
base=""
[ -n "$code_commit" ] && base="$(git -C "$ROOT" rev-parse "${code_commit}^" 2>/dev/null)"
newtests="$(cd "$ROOT" && git diff --name-only "$base" HEAD -- pi-session-integrity/test 2>/dev/null | grep '\.test\.mjs$' | sed 's#^pi-session-integrity/##')"
if [ -z "$newtests" ]; then
  newtests="$(cd "$ROOT" && git status --porcelain -uall pi-session-integrity/test | awk '{print $2}' | grep '\.test\.mjs$' | sed 's#^pi-session-integrity/##')"
fi
if [ -z "$newtests" ]; then
  bad "找不到新增/改动的测试文件（阴性对照判据不存在）"
else
  ctlroot="$(mktemp -d)"
  if git -C "$ROOT" archive "$base" pi-session-integrity | tar -x -C "$ctlroot" 2>/dev/null; then
    rm -rf "$ctlroot/pi-session-integrity/node_modules" 2>/dev/null
    ln -s "$ROOT/node_modules" "$ctlroot/pi-session-integrity/node_modules" 2>/dev/null
    for t in $newtests; do mkdir -p "$ctlroot/pi-session-integrity/$(dirname "$t")"; cp "$PKG/$t" "$ctlroot/pi-session-integrity/$t"; done
    ( cd "$ctlroot/pi-session-integrity" && timeout -k 10 300 node --test $newtests ) >/tmp/gate-c2-neg.log 2>&1
    orc=$?
    of="$(grep -oE '^(ℹ|#) fail [0-9]+' /tmp/gate-c2-neg.log | tail -1 | grep -oE '[0-9]+')"
    if [ "$orc" != "0" ] && [ "${of:-0}" -ge 1 ]; then
      ok "阴性对照：旧码上 ${of} 条红（rc=$orc）"
    else
      bad "阴性对照失败：旧码上竟全过（fail=${of:-0} rc=$orc）"
    fi
  else
    note "旧码解包失败，阴性对照跳过"
  fi
  rm -rf "$ctlroot"
fi

printf '\nSUMMARY pass=%d fail=%d skip=%d\n' "$pass" "$fail" "$skip"
[ "$fail" -gt 0 ] && exit 1
[ "$skip" -gt 0 ] && exit 2
exit 0
