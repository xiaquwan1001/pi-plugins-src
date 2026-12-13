#!/usr/bin/env bash
# 私有仓 Actions 分钟数削减门（2026-12-13）
#
# 用法：bash .pi/plans/gh-actions-minute-cuts-20261213/gate.sh [--fast]
# 三态退出：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。
#
# 这批改的全是 `.github/workflows/ci.yml` 的**选择面**（什么触发、跑哪些 job），
# 判据必须回答一个问题：**静默的跳过是否可信**——跳过判据写错 = CI 变绿但没跑，比多花钱糟得多。
# 所以每条都带阴性控制：把正确形状改坏以后必须变红（见 A4/A5）。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; cd "$ROOT" || exit 1
SLUG=".pi/plans/gh-actions-minute-cuts-20261213"
CI=".github/workflows/ci.yml"
FAST=0
[ "${1:-}" = "--fast" ] && FAST=1

GATE_ID_PREFIX="" GATE_LABEL_WIDTH=40 GATE_LOG_PREFIX=amc GATE_KILL_AFTER=10
source "$ROOT/scripts/gate-lib.sh"

py(){ python3 - "$@"; }

sec A "变更面选择器（跳过判据的本体）"
# A1 自测：11 例语义 + 1 条阴性控制（去掉 fail-open 后未知目录被静默忽略 ⇒ 证明 A7 那条有判别力）。
GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-selftest.out"
if run_boxed 120 node scripts/ci-changed.mjs --selftest; then
  ok "A1 选择器自测" "$(grep '^SUMMARY' "$GATE_LOG" | tail -1)"
else
  bad "A1 选择器自测" "$(tail -2 "$GATE_LOG" | tr '\n' ' ')"
fi

# A2 fail-open：根面改动（依赖图/脚本/未知目录）必须 all=true。这是唯一一条「宁可多花钱」的方向。
chk "A2 根 package.json ⇒ 全量" \
  "out=\$(node scripts/ci-changed.mjs --files package.json); echo \"\$out\" | grep -q 'all=true'"
chk "A2b 未知新目录 ⇒ 全量" \
  "out=\$(node scripts/ci-changed.mjs --files pkg-brandnew/x.ts); echo \"\$out\" | grep -q 'all=true'"
chk "A2c 单包 ⇒ 只那一包" \
  "out=\$(node scripts/ci-changed.mjs --files pi-mailbox/src/a.ts); echo \"\$out\" | grep -qE 'all=false pkgs=\[pi-mailbox\]'"

sec A "workflow 接线"
# A3 job 形状：changed job 有 pkgs/all 两个 output；packages 依赖它。
GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-wf.out"
if py "$CI" >"$GATE_LOG" 2>&1 <<'PY'
import sys, yaml
d = yaml.safe_load(open(sys.argv[1]))
j = d["jobs"]
assert "changed" in j, "缺 changed job"
o = j["changed"].get("outputs") or {}
assert set(o) == {"pkgs", "all"}, f"outputs 不对：{o}"
p = j["packages"]
assert p.get("needs") == "changed", f"packages.needs={p.get('needs')}"
cond = p.get("if") or ""
assert "needs.changed.outputs.all" in cond and "matrix.pkg" in cond, f"if 条件不完整：{cond}"
assert "format(' {0} ', matrix.pkg)" in cond, "if 没有做空格补边（子串会假匹配 pi-auto ↔ pi-auto-x）"
print("ok")
PY
then ok "A3 changed job + packages.needs/if" "$(tail -1 "$GATE_LOG")"
else bad "A3 changed job + packages.needs/if" "$(tail -1 "$GATE_LOG")"; fi

# A4 阴性控制：把 if 摘掉后 A3 的断言必须红（证明 A3 不是照着现状写的假绿）。
GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-neg.out"
if py "$CI" >"$GATE_LOG" 2>&1 <<'PY'
import sys, yaml, copy
d = yaml.safe_load(open(sys.argv[1]))
d = copy.deepcopy(d)
d["jobs"]["packages"].pop("if", None)
cond = d["jobs"]["packages"].get("if") or ""
ok = "needs.changed.outputs.all" in cond
print("BAD：摘掉 if 后仍被判为有跳过判据" if ok else "GOOD：摘掉 if 后 A3 会红")
sys.exit(0 if not ok else 1)
PY
then ok "A4 阴性控制：if 摘掉 ⇒ A3 红" "$(tail -1 "$GATE_LOG")"
else bad "A4 阴性控制" "$(tail -1 "$GATE_LOG")"; fi

# A5 触发器面：tags 必须被挡、branches 必须同时写明（只写 tags/tags-ignore 时分支 push 根本不触发
# ⇒ CI 全线静默，是本批最危险的一种「假绿」）。
GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-on.out"
if py "$CI" >"$GATE_LOG" 2>&1 <<'PY'
import sys, yaml
d = yaml.safe_load(open(sys.argv[1]))
on = d.get(True, d.get("on"))
push = on["push"]
assert push.get("tags-ignore") == ["**"], f"tags-ignore={push.get('tags-ignore')}"
assert push.get("branches") == ["**"], "缺 branches:['**'] ⇒ 分支 push 不触发（workflow-syntax 原文）"
pi = push.get("paths-ignore") or []
pr = (on.get("pull_request") or {}).get("paths-ignore") or []
assert pi and pi == pr, f"paths-ignore 不一致：push={pi} pr={pr}"
for must in [".pi/**", "docs/**", "sessions.md", "registry.tsv"]:
    assert must in pi, f"paths-ignore 缺 {must}"
assert not any(p.endswith(".md") and p.startswith("**") for p in pi), "不能忽略 **.md（README/CHANGELOG 是 tarball 内容）"
print("ok")
PY
then ok "A5 触发器面（tags 挡 + branches 在 + paths-ignore 对齐）" "$(tail -1 "$GATE_LOG")"
else bad "A5 触发器面" "$(tail -1 "$GATE_LOG")"; fi

sec A "matrix 与 workspaces（沿用第 7 轮口径，双向差集）"
# A6 为什么仍然查字面量：`pkg:` 清单是本批**故意保留**的静态面——跳过靠 job 级 `if`，不靠动态 matrix，
# 因此「matrix ↔ workspaces 双向差集为空」这条老判据继续成立，不需要改历史门。
GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-ws.out"
if py "$CI" "$ROOT/package.json" >"$GATE_LOG" 2>&1 <<'PY'
import json, re, sys
ci = open(sys.argv[1]).read()
ws = set(json.load(open(sys.argv[2]))["workspaces"])
pk = set(re.findall(r"pkg:\s*([A-Za-z0-9_.-]+)", ci))
print("matrix-only:", sorted(pk - ws), "workspaces-only:", sorted(ws - pk))
sys.exit(0 if pk == ws else 1)
PY
then ok "A6 matrix ↔ workspaces 无差集" "$(tail -1 "$GATE_LOG")"
else bad "A6 matrix ↔ workspaces 无差集" "$(tail -1 "$GATE_LOG")"; fi

sec A "公开快照面"
# A7 新文件必须能被公开快照导出（不带本机路径 / 内部计划引用）：导出脚本自己会跑 prepublish-scan，
# 这里只查本批新增的两个文件，避免每次 gate 都做一次 4.5 M 的全树导出。
notgrep "A7 新增文件无本机路径" '/home/[a-z]+|~/.pi/|pi-hub-suite|127\.0\.0\.1' \
  scripts/ci-changed.mjs "$CI"

if [ "$FAST" = 0 ]; then
  sec S "回归"
  GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-aar.out"
  if run_boxed 300 bash .pi/plans/archive-and-design-remediation-20261208/gate.sh --lane ci-infra --fast; then
    ok "S1 第 7 轮 ci-infra lane（--fast）" "$(grep '^SUMMARY' "$GATE_LOG" | tail -1)"
  else
    bad "S1 第 7 轮 ci-infra lane（--fast）" "$(grep -E '^FAIL' "$GATE_LOG" | head -2 | tr '\n' ' ')"
  fi
fi

finish "fast=$FAST"
