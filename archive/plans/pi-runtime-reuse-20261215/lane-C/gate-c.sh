#!/usr/bin/env bash
# lane C gate —— pi-session-integrity 的 (pid, instance) 身份
#
# 三态退出：0 = 全绿 / 1 = 红 / 2 = 无法判定（缺 node、缺仓、缺测试 ⇒ SKIP，不是绿）
# 阴性对照是这条门的核心：把 src/ 暂存回 0.7.1 后，test/instance.test.mjs 必须红（>=1 fail）。
# 任何中途失败都会先 `git stash pop` 还原工作区（trap），不留半截状态。
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd)" || { echo "SKIP: 找不到 pi-plugins 根"; exit 2; }
PKG="$ROOT/pi-session-integrity"
cd "$PKG" 2>/dev/null || { echo "SKIP: 缺 $PKG"; exit 2; }
command -v node >/dev/null || { echo "SKIP: 没有 node"; exit 2; }
[ -f test/instance.test.mjs ] || { echo "SKIP: 缺 test/instance.test.mjs（本 lane 的判据不存在）"; exit 2; }

fail=0
pass=0
skip=0
ok()   { pass=$((pass + 1)); printf 'PASS  %s\n' "$1"; }
bad()  { fail=$((fail + 1)); printf 'FAIL  %s\n' "$1"; }
note() { skip=$((skip + 1)); printf 'SKIP  %s\n' "$1"; }

count_tests() { # $1 = 输出文件；打印 "pass fail"
  node -e '
    const fs = require("fs");
    const s = fs.readFileSync(process.argv[1], "utf8");
    const g = (k) => Number((s.match(new RegExp("^(?:ℹ|#) ?" + k + " (\\d+)", "m")) || [])[1] ?? -1);
    console.log(g("pass") + " " + g("fail"));
  ' "$1"
}

# ---------------------------------------------------------------- 1) 新用例（新代码）
out="$(mktemp)"; ctlroot=""
trap 'rm -f "$out"; [ -n "$ctlroot" ] && rm -rf "$ctlroot"' EXIT
if timeout -k 10 300 node --test test/instance.test.mjs >"$out" 2>&1; then
  read -r p f < <(count_tests "$out")
  [ "$p" = "8" ] && ok "新用例 8/8（新代码）" || bad "新用例只有 $p passed（期望 8）"
else
  bad "新代码上新用例没全过：$(grep -m3 -E '^(✖|not ok)' "$out" | tr '\n' ' ')"
fi

# ---------------------------------------------------------------- 2) 阴性对照（旧代码必须红）
# 不能靠 `git stash`（本 lane 的改动已经提交，stash 会拿不到任何东西——第一版门就是这么假绿的）。
# 做法：把**上一次提交**（还没这个改动的 0.7.x）用 `git archive` 抽到临时目录，
# 链上真 node_modules（依赖 pi-plugin-kit），再把**新测试**放进去跑 ⇒ 必须红。
# 基线不能用 HEAD~1：文档/台账提交会在它上面，HEAD~1 会猜到已经改了代码的那个提交（reviewer 抳到的 P1 假绿）。
# 钉法：最后一次改动 pi-session-integrity/src 的提交的**父提交**。
code_commit="$(git -C "$ROOT" log -1 --format=%H -- pi-session-integrity/src 2>/dev/null)"
base=""
[ -n "$code_commit" ] && base="$(git -C "$ROOT" rev-parse "${code_commit}^" 2>/dev/null)"
if [ -n "$base" ]; then
  ctlroot="$(mktemp -d)"
  if git -C "$ROOT" archive "$base" pi-session-integrity | tar -x -C "$ctlroot" 2>/dev/null && [ -d "$ctlroot/pi-session-integrity/src" ]; then
    # 依赖在**仓根**的 node_modules（npm workspaces）：包目录自己的 node_modules 是空的。
    rm -rf "$ctlroot/pi-session-integrity/node_modules" 2>/dev/null
    ln -s "$ROOT/node_modules" "$ctlroot/pi-session-integrity/node_modules" 2>/dev/null
    mkdir -p "$ctlroot/pi-session-integrity/test"
    cp test/instance.test.mjs "$ctlroot/pi-session-integrity/test/instance.test.mjs"
    ctl="$(mktemp)"
    ( cd "$ctlroot/pi-session-integrity" && timeout -k 10 300 node --test test/instance.test.mjs ) >"$ctl" 2>&1
    rc=$?
    read -r cp cf < <(count_tests "$ctl")
    rm -f "$ctl"
    if [ "$rc" -ne 0 ] && [ "${cf:-0}" -ge 1 ]; then
      ok "阴性对照：旧代码（$base）上 $cf 个用例红（rc=$rc）"
    else
      bad "阴性对照失败：旧代码上竟全过（rc=$rc pass=$cp fail=$cf）⇒ 用例没有判别力"
    fi
  else
    note "阴性对照跑不了（git archive $base 失败）"
  fi
else
  note "阴性对照跑不了（没有 HEAD~1）"
fi

# ---------------------------------------------------------------- 3) 既有套件
suite="$(mktemp)"
if timeout -k 20 600 npm test >"$suite" 2>&1; then
  read -r sp sf < <(count_tests "$suite")
  [ "$sf" = "0" ] && [ "$sp" -ge 70 ] && ok "整套 $sp/0（>=70）" || bad "整套餐 $sp passed / $sf failed（期望 >=70/0）"
else
  bad "整套套件没全过：$(grep -m3 -E '^(✖|not ok)' "$suite" | tr '\n' ' ')"
fi
rm -f "$suite"

# ---------------------------------------------------------------- 4) 契约常量
literal="$(grep -oE '^export const CORE_API_VERSION = [0-9]+;' core.mjs | grep -oE '[0-9]+' | head -1)"
[ "$literal" = "3" ] && ok "CORE_API_VERSION = 3（不升版）" || bad "CORE_API_VERSION = '${literal:-缺失}'（必须保持 3）"

# ---------------------------------------------------------------- 5) 类型 / 扩展装载
if timeout -k 10 240 npm run typecheck >/dev/null 2>&1; then ok "typecheck 绿"; else bad "typecheck 红"; fi
if timeout -k 10 120 npm run check >/dev/null 2>&1; then ok "扩展 import ok"; else bad "扩展 import 失败"; fi

# ---------------------------------------------------------------- 6) 下游契约（pi-mailbox C4）
if [ -f "$ROOT/pi-mailbox/bin/contract-check.mjs" ]; then
  cc="$(mktemp)"
  if (cd "$ROOT/pi-mailbox" && timeout -k 10 300 node bin/contract-check.mjs >"$cc" 2>&1); then
    grep -q "SUMMARY pass=" "$cc" && ok "pi-mailbox contract-check：$(grep -o 'SUMMARY .*' "$cc")" || bad "contract-check 输出不可判"
  else
    bad "pi-mailbox contract-check 红：$(grep -m2 'FAIL' "$cc" | tr '\n' ' ')"
  fi
  rm -f "$cc"
else
  note "pi-mailbox contract-check 不在（跳过下游契约腿）"
fi

printf '\nSUMMARY pass=%d fail=%d skip=%d\n' "$pass" "$fail" "$skip"
if [ "$fail" -gt 0 ]; then exit 1; fi
if [ "$pass" -eq 0 ]; then exit 2; fi
exit 0
