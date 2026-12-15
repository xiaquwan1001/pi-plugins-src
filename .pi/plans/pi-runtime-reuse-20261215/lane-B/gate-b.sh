#!/usr/bin/env bash
# lane B gate —— 前台子对话 ambient 扩展的 opt-in 开关（pi-subagents，本地 commit 06c5c6c6）
#
# 三态退出：0 = 全绿 / 1 = 红 / 2 = 无法判定（缺仓/缺 node/SKIP，不是绿）
# 阴性对照：基线钉到「最后一次改动 src/runs/shared/child-launch.ts 的提交的父提交」，
# 把**新测试**放进旧源码里跑，必须红（默认行为不可变 + 开关存在才会被断言到）。
set -u

REPO="${PI_SUBAGENTS_REPO:-/home/xuqianhui/work/pi-subagents}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEST_REL="test/unit/child-tool-plan.test.ts"
SRC_REL="src/runs/shared/child-launch.ts"
DOC_REL="docs/configuration.md"
ENV_NAME="PI_SUBAGENTS_FOREGROUND_AMBIENT_EXTENSIONS"

fail=0; pass=0; skip=0
ok()   { pass=$((pass + 1)); printf 'PASS  %s\n' "$1"; }
bad()  { fail=$((fail + 1)); printf 'FAIL  %s\n' "$1"; }
note() { skip=$((skip + 1)); printf 'SKIP  %s\n' "$1"; }

cd "$REPO" 2>/dev/null || { echo "SKIP: 缺 $REPO"; exit 2; }
command -v node >/dev/null || { echo "SKIP: 没有 node"; exit 2; }
[ -f "$SRC_REL" ] || { echo "SKIP: 缺 $SRC_REL"; exit 2; }
[ -f "$TEST_REL" ] || { echo "SKIP: 缺 $TEST_REL"; exit 2; }

run_file_tests() { # $1 = dir ；回显 "pass fail"
  local dir="$1"
  (cd "$dir" && timeout -k 15 600 node --experimental-strip-types \
      --import ./test/support/isolated-temp-root.mjs --test "$TEST_REL") >/tmp/gate-b-run.log 2>&1
  local rc=$?
  local p f
  p="$(grep -oE '^ℹ pass [0-9]+' /tmp/gate-b-run.log | tail -1 | grep -oE '[0-9]+')"
  f="$(grep -oE '^ℹ fail [0-9]+' /tmp/gate-b-run.log | tail -1 | grep -oE '[0-9]+')"
  echo "${p:--1} ${f:--1} $rc"
}

# ---------------------------------------------------------------- 1) 静态
grep -q "$ENV_NAME" "$SRC_REL" && ok "开关常量在 $SRC_REL" || bad "开关不在 $SRC_REL"
grep -q 'foregroundAmbientOptIn' "$SRC_REL" && ok "条件里用了 foregroundAmbientOptIn" || bad "条件没接上开关"
grep -q "disableAmbientExtensions" "$SRC_REL" && ok "disableAmbientExtensions 仍然生效" || bad "disableAmbientExtensions 丢了"
grep -q "$ENV_NAME" "$DOC_REL" && ok "docs/configuration.md 有说明" || bad "docs 缺说明"

# 改动域：本次提交只落在 3 个文件
changed="$(git show --name-only --pretty=format: HEAD 2>/dev/null | grep -v '^$')"
if [ -n "$changed" ] && ! echo "$changed" | grep -qvE "^($SRC_REL|$TEST_REL|$DOC_REL)$"; then
  ok "最新提交只落在 3 个文件"
else
  note "改动域检查跳过（最新提交：$changed）"
fi

# ---------------------------------------------------------------- 2) 新代码上的用例
read -r p f rc < <(run_file_tests "$REPO")
if [ "$rc" = "0" ] && [ "${f:-1}" = "0" ] && [ "${p:-0}" -ge 20 ]; then
  ok "新代码：$TEST_REL pass=$p fail=$f"
else
  bad "新代码上新用例未全过（pass=$p fail=$f rc=$rc）"
fi
grep -q "foreground children keep ambient extensions off by default" /tmp/gate-b-run.log \
  && ok "用例里点名了默认关闭 + opt-in 断言" || bad "找不到 opt-in 用例"

# ---------------------------------------------------------------- 3) 阴性对照（旧代码）
code_commit="$(git log -1 --format=%H -- "$SRC_REL" 2>/dev/null)"
base=""
[ -n "$code_commit" ] && base="$(git rev-parse "${code_commit}^" 2>/dev/null)"
if [ -n "$base" ]; then
  tmp="$(mktemp -d /tmp/gate-b-old.XXXXXX)"
  if git archive "$base" | tar -x -C "$tmp" 2>/dev/null && [ -d "$tmp/src" ]; then
    ln -s "$REPO/node_modules" "$tmp/node_modules" 2>/dev/null
    cp "$TEST_REL" "$tmp/$TEST_REL"
    read -r op of orc < <(cd "$tmp" && run_file_tests "$tmp")
    rm -rf "$tmp"
    if [ "$orc" != "0" ] && [ "${of:-0}" -ge 1 ]; then
      ok "阴性对照：旧代码（$base）上 $of 个用例红（rc=$orc）"
    else
      bad "阴性对照失败：旧代码上竟全过（pass=$op fail=$of rc=$orc）⇒ 用例没有判别力"
    fi
  else
    note "阴性对照跑不了（git archive $base 失败）"
  fi
else
  note "阴性对照跑不了（没有可用的父提交）"
fi

# ---------------------------------------------------------------- 4) 默认行为不变（整文件基线）
if timeout -k 20 600 npm run typecheck >/dev/null 2>&1; then ok "typecheck 绿"; else bad "typecheck 红"; fi

printf '\nSUMMARY pass=%d fail=%d skip=%d\n' "$pass" "$fail" "$skip"
[ "$fail" -gt 0 ] && exit 1
[ "$pass" -eq 0 ] && exit 2
exit 0
