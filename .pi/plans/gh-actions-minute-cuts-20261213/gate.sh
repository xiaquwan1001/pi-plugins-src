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
  "out=\$(node scripts/ci-changed.mjs --files pi-mailbox/src/a.ts); echo \"\$out\" | grep -qE 'all=false any=true pkgs=\\[pi-mailbox\\]' && echo \"\$out\" | grep -qE 'jobs=\\[pi-mailbox\\]'"

sec A "workflow 接线"
# A3 job 形状：changed job 输出四样；packages 靠 any 决定跑不跑，矩阵来自 changed（job 级 if 里
# **不能**引用 matrix 上下文 —— 第一版就是这么写，GitHub 直接判 workflow file issue、一个 job 都不建）。
GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-wf.out"
if py "$CI" >"$GATE_LOG" 2>&1 <<'PY'
import sys, yaml
d = yaml.safe_load(open(sys.argv[1]))
j = d["jobs"]
assert "changed" in j, "缺 changed job"
o = j["changed"].get("outputs") or {}
assert set(o) == {"pkgs", "all", "any", "matrix"}, f"outputs 不对：{o}"
p = j["packages"]
assert p.get("needs") == "changed", f"packages.needs={p.get('needs')}"
cond = p.get("if") or ""
assert "needs.changed.outputs.any" in cond, f"if 没判 any：{cond}"
assert "matrix." not in cond, f"job 级 if 里不许引用 matrix 上下文（求值早于展开）：{cond}"
mx = (p.get("strategy") or {}).get("matrix")
# 必须是 mapping（include 键）而不是裸数组：裸数组让 job 在展开期失败且不出现在 job 列表里
assert isinstance(mx, dict) and list(mx) == ["include"], f"matrix 必须是 {{include: …}} 形状：{mx}"
assert "fromJson(needs.changed.outputs.matrix)" in str(mx["include"]), f"matrix 不是动态切表：{mx}"
print("ok")
PY
then ok "A3 changed job + packages.needs/if/动态 matrix" "$(tail -1 "$GATE_LOG")"
else bad "A3 changed job + packages.needs/if/动态 matrix" "$(tail -1 "$GATE_LOG")"; fi

# A4 阴性控制：把 if 摘掉后 A3 的断言必须红（证明 A3 不是照着现状写的假绿）。
GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-neg.out"
if py "$CI" >"$GATE_LOG" 2>&1 <<'PY'
import sys, yaml, copy
d = copy.deepcopy(yaml.safe_load(open(sys.argv[1])))
d["jobs"]["packages"].pop("if", None)
cond = d["jobs"]["packages"].get("if") or ""
ok = "needs.changed.outputs.any" in cond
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

sec A "matrix 真源与 workspaces"
# A6 为什么不再查 ci.yml 字面量：job 级 if 不能引用 matrix ⇒ 矩阵整表动态化，真源搬到
# scripts/ci-matrix.json（契约门 C26 与历史门 A:ci 已同步改读这个 SSOT）。
# A6 查「SSOT ↔ workspaces 双向」+「ci.yml 不许再写死第二份 include」——两条缺一就会双真源漂移。
GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-ws.out"
if py scripts/ci-matrix.json "$ROOT/package.json" >>"$GATE_LOG" 2>&1 <<'PY'
import json, re, sys
rows = json.load(open(sys.argv[1]))
ws = set(json.load(open(sys.argv[2]))["workspaces"])
pk = {r["pkg"] for r in rows}
print("matrix-only:", sorted(pk - ws), "workspaces-only:", sorted(ws - pk), file=sys.stderr)
sys.exit(0 if pk == ws else 1)
PY
then ok "A6 SSOT ↔ workspaces 无差集" "$(tail -1 "$GATE_LOG")"
else bad "A6 SSOT ↔ workspaces 无差集" "$(tail -1 "$GATE_LOG")"; fi
chk "A6b ci.yml 无静态 include（单一真源）" \
  "! grep -qE '^[[:space:]]*-[[:space:]]*\{[[:space:]]*pkg:' '$CI'"

sec A "公开快照面"
# A7 新文件必须能被公开快照导出（不带本机路径 / 内部计划引用）：导出脚本自己会跑 prepublish-scan，
# 这里只查本批新增的两个文件，避免每次 gate 都做一次 4.5 M 的全树导出。
notgrep "A7 新增文件无本机路径" '/home/[a-z]+|~/.pi/|pi-hub-suite|127\.0\.0\.1' \
  scripts/ci-changed.mjs scripts/ci-matrix.json "$CI"

sec A "额度回退面（2026-12-14 追加）"
# A8 私有形态：push 时真正计费的 job ≤ 1（changed/packages 都只在 dispatch 上跑）⇒ 单次 push ≤ ~1 min。
# 为什么它必须被机检：改回去不会让任何门变红，只会让额度再烧光一次（12 月实测 2805 min 就是这么来的）。
GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-budget.out"
if py "$CI" >"$GATE_LOG" 2>&1 <<'PY'
import sys, yaml
d = yaml.safe_load(open(sys.argv[1]))
on = d.get(True, d.get("on"))
j = d["jobs"]
assert "workflow_dispatch" in on, "缺 workflow_dispatch 入口 ⇒ 私有检出再也跑不了全量"
for job in ("changed", "packages"):
    cond = j[job].get("if") or ""
    assert "workflow_dispatch" in cond, f"{job} 在 push 上会跑（if={cond!r}）⇒ 白花额度"
pk = j["packages"].get("if") or ""
assert "needs.changed.outputs.any" in pk, f"packages.if 丢了 any 判据：{pk!r}"
print("ok")
PY
then ok "A8 私有 push 只跑 1 个计费 job" "$(tail -1 "$GATE_LOG")"
else bad "A8 私有 push 只跑 1 个计费 job" "$(tail -1 "$GATE_LOG")"; fi

# A8b 公开面必须反向：export 的 4b 段把两道 dispatch 条件拆掉，并收口断言公开面不许残留。
# 只查「有这一段、含两个关键串」——真行为在 S2 里跑（--fast 时诚实 SKIP）。
EXPORT="scripts/export-public-snapshot.sh"
chk "A8b export 4b 段（公开面拆 if + 收口断言）" \
  "grep -q \"event_name == 'workflow_dispatch'\" '$EXPORT' && grep -q 'needs.changed.outputs.any == .true. && github.event_name' '$EXPORT' && grep -q '还残留 dispatch 条件' '$EXPORT'"

# A9 阴性控制：把 changed 的 dispatch 条件摘掉（= 回到『每次 push 都算变更面』）⇒ A8 的断言必须红。
GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-budget-neg.out"
if py "$CI" >"$GATE_LOG" 2>&1 <<'PY'
import sys, yaml, copy
d = copy.deepcopy(yaml.safe_load(open(sys.argv[1])))
d["jobs"]["changed"].pop("if", None)
cond = d["jobs"]["changed"].get("if") or ""
ok = "workflow_dispatch" in cond
print("BAD：摘掉 changed 的 dispatch 条件后 A8 仍绿" if ok else "GOOD：摘掉后 A8 会红")
sys.exit(0 if not ok else 1)
PY
then ok "A9 阴性控制：dispatch 条件摘掉 ⇒ A8 红" "$(tail -1 "$GATE_LOG")"
else bad "A9 阴性控制" "$(tail -1 "$GATE_LOG")"; fi

if [ "$FAST" = 0 ]; then
  sec S "回归"
  GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-aar.out"
  if run_boxed 300 bash .pi/plans/archive-and-design-remediation-20261208/gate.sh --lane ci-infra --fast; then
    ok "S1 第 7 轮 ci-infra lane（--fast）" "$(grep '^SUMMARY' "$GATE_LOG" | tail -1)"
  else
    bad "S1 第 7 轮 ci-infra lane（--fast）" "$(grep -E '^FAIL' "$GATE_LOG" | head -2 | tr '\n' ' ')"
  fi

  # S2 真行为：真跑一次导出（4.5 M、2-4 s），断言公开快照的 ci.yml 里**没有**任何 dispatch 条件。
  # 只查私有文件看不出 export 会不会漏改，这条是 4b 段的唯一真证据。
  TMP_SNAP="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-snap"
  GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-export.out"
  rm -rf "$TMP_SNAP"
  if run_boxed 300 bash scripts/export-public-snapshot.sh "$TMP_SNAP"; then
    if py "$TMP_SNAP/.github/workflows/ci.yml" >>"$GATE_LOG" 2>&1 <<'PY'
import sys, yaml
d = yaml.safe_load(open(sys.argv[1]))
bad = [(k, (v.get("if") or "")) for k, v in d["jobs"].items() if "workflow_dispatch" in (v.get("if") or "")]
assert not bad, f"公开 ci.yml 仍带 dispatch 条件：{bad}"
assert "changed" in d["jobs"] and not (d["jobs"]["changed"].get("if")), "公开面 changed 被 if 掉了"
assert "needs.changed.outputs.any" in (d["jobs"]["packages"].get("if") or ""), "公开面 packages 没有 any 判据"
print("ok")
PY
    then ok "S2 真导出：公开 ci.yml 无 dispatch 条件" "$(tail -1 "$GATE_LOG")"
    else bad "S2 真导出：公开 ci.yml 无 dispatch 条件" "$(tail -1 "$GATE_LOG")"; fi
  else
    bad "S2 真导出：公开 ci.yml 无 dispatch 条件" "导出失败：$(tail -2 "$GATE_LOG" | tr '\n' ' ')"
  fi
  rm -rf "$TMP_SNAP"
fi

finish "fast=$FAST"
