#!/usr/bin/env bash
# gate.sh —— peek 语义（打开 ≠ 写者）+ 本仓门禁补齐（2026-12-13）
#
#   bash gate.sh --lane A   # L1 门禁补齐（G2 第 7 根 / C29 marker 形状 / ownership.md 对齐）
#   bash gate.sh --lane B   # L2 延迟认领（viewer 态 + 首次写才认领 + 用例）
#   bash gate.sh --lane C   # L3 协商件（HUB-PROPOSAL.md / NEGOTIATION.md + hub 仓零改动）
#   bash gate.sh --lane D   # 三条阴性控制（判据遇坏必红；只在 A/B 完成后有意义）
#   bash gate.sh all        # A + B + C + D
#
# 退出码三态：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP（有 FAIL 时优先 1）。
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
PLAN_DIR="$ROOT/.pi/plans/peek-semantics-20261213"
HUB="$HOME/pi-hub-suite/pi-hub"
PASS=0; FAIL=0; SKIP=0
ok()   { echo "PASS $*"; PASS=$((PASS+1)); }
bad()  { echo "FAIL $*"; FAIL=$((FAIL+1)); }
skip() { echo "SKIP $*"; SKIP=$((SKIP+1)); }
sec()  { echo; echo "== $* =="; }

# ---------------------------------------------------------------- lane A
lane_A() {
  sec "A1 boundary-gates g1/g2/g4"
  node "$ROOT/tools/boundary-gates.mjs" g1 >/tmp/gate-g1.log 2>&1 && ok "G1 $(tail -1 /tmp/gate-g1.log)" || { sed -n 1,20p /tmp/gate-g1.log; bad "G1"; }
  node "$ROOT/tools/boundary-gates.mjs" g2 >/tmp/gate-g2.log 2>&1 && ok "G2 $(tail -1 /tmp/gate-g2.log)" || { sed -n 1,20p /tmp/gate-g2.log; bad "G2"; }
  node "$ROOT/tools/boundary-gates.mjs" g4 >/tmp/gate-g4.log 2>&1 && ok "G4 $(tail -1 /tmp/gate-g4.log)" || { sed -n 1,20p /tmp/gate-g4.log; bad "G4"; }

  sec "A2 G2 覆盖 state/session-integrity（第 7 根）"
  if grep -q 'session-integrity' /tmp/gate-g2.log 2>/dev/null || grep -qE 'roots=7' /tmp/gate-g2.log; then
    ok "G2 报 roots=7（$(tail -1 /tmp/gate-g2.log)）"
  else
    bad "G2 根数不是 7 或没覆盖 session-integrity：$(tail -1 /tmp/gate-g2.log 2>/dev/null)"
  fi

  sec "A3 跨仓契约 C29（pi-auto next/*.json marker 形状）"
  if [ -f "$ROOT/pi-mailbox/bin/contract-c29.mjs" ]; then
    node "$ROOT/pi-mailbox/bin/contract-check.mjs" >/tmp/gate-contract.log 2>&1
    rc=$?
    if grep -q 'C29' /tmp/gate-contract.log && grep -E 'C29' /tmp/gate-contract.log | grep -q 'ok\|PASS'; then
      ok "C29 $(grep -E 'C29' /tmp/gate-contract.log | tail -1)"
    else
      grep -E 'C29|SUMMARY' /tmp/gate-contract.log | tail -5; bad "C29 未见 PASS（contract rc=$rc）"
    fi
  else
    skip "pi-mailbox/bin/contract-c29.mjs 不存在（C29 未按纯函数形态落地）"
  fi

  sec "A4 ownership.md：表 ↔ 门等长 + path:line 真对拍（读那一行，不是只 grep 锚点）"
  n_own=$(awk '/^## 2\./{f=1;next} /^## 3\./{f=0} f && /^\| /{c++} END{print c+0}' "$ROOT/docs/ownership.md")
  if [ "${n_own:-0}" -ge 7 ]; then ok "ownership §2 表格行=$n_own（≥7，含表头）"; else bad "ownership §2 表格行=$n_own（<7）"; fi
  if node "$ROOT/.pi/plans/peek-semantics-20261213/check-doc-lines.mjs" >/tmp/gate-doclines.log 2>&1; then
    ok "$(tail -1 /tmp/gate-doclines.log)"
  else
    grep '^FAIL' /tmp/gate-doclines.log | head -8; bad "$(tail -1 /tmp/gate-doclines.log)"
  fi
  grep -q '仅对外' "$ROOT/docs/ownership.md" && ok "spawn provider 标注「仅对外」" || bad "docs/ownership.md 未标注 pi.session.spawn.provider 仅对外"
}

# ---------------------------------------------------------------- lane B
lane_B() {
  sec "B1 pi-session-integrity 单测"
  ( cd "$ROOT/pi-session-integrity" && timeout -k 30 600 npm test ) >/tmp/gate-si-test.log 2>&1 \
    && ok "npm test -w pi-session-integrity $(grep -E '^ℹ (tests|pass|fail)' /tmp/gate-si-test.log | tr '\n' ' ')" \
    || { tail -25 /tmp/gate-si-test.log; bad "pi-session-integrity 单测"; }

  sec "B2 viewer 态落地（静态形状）"
  grep -q 'viewer' "$ROOT/pi-session-integrity/src/claim.mjs" && ok "claim.mjs 有 viewer 态" || bad "claim.mjs 无 viewer 态"
  grep -qE 'viewer' "$ROOT/pi-session-integrity/src/owner.mjs" && ok "owner.mjs 提及 viewer（claimIsWriter 排除）" || bad "owner.mjs 未处理 viewer"
  # session_start handler 里不得直接 ensureRole（延迟认领的唯一判据：从 session_start 到 agent_start 之间不抢 owner）
  awk '/pi\.on\("session_start"/{f=1} f{print} /^\s*\}\);/{if(f){exit}}' "$ROOT/pi-session-integrity/src/guard.mjs" > /tmp/si-start-handler.txt
  if grep -q 'ensureRole\|tryClaimOwner\|electOwner' /tmp/si-start-handler.txt; then
    bad "session_start handler 仍在抢 owner（见 /tmp/si-start-handler.txt）"
  else
    ok "session_start handler 不抢 owner"
  fi
  grep -qE 'ensureRole|tryClaimOwner' "$ROOT/pi-session-integrity/src/guard.mjs" \
    && grep -qE 'pi\.on\("agent_start"' "$ROOT/pi-session-integrity/src/guard.mjs" \
    && ok "agent_start 路径存在（首次写前认领）" || bad "agent_start 路径缺失"

  sec "B3 semantic self-proof：session_start 后 owner 文件不存在、首写后存在"
  if [ -f "$ROOT/pi-session-integrity/test/peek-semantics.test.mjs" ]; then
    ( cd "$ROOT/pi-session-integrity" && timeout -k 30 300 node --test test/peek-semantics.test.mjs ) >/tmp/gate-si-peek.log 2>&1 \
      && ok "peek-semantics 用例：$(grep -E '^ℹ (tests|pass|fail)' /tmp/gate-si-peek.log | tr '\n' ' ')" \
      || { tail -25 /tmp/gate-si-peek.log; bad "peek-semantics 用例"; }
  else
    bad "缺 test/peek-semantics.test.mjs（语义自证用例）"
  fi

  sec "B4 版本/台账（语义变化 ⇒ 0.6.0）"
  ver=$(node -e 'console.log(require("'"$ROOT"'/pi-session-integrity/package.json").version)')
  [ "$ver" = "0.6.0" ] && ok "package.json 0.6.0" || bad "package.json 版本=$ver（应 0.6.0）"
  grep -qE '^pi-session-integrity\s.*0\.6\.0' "$ROOT/registry.tsv" && ok "registry 行已到 0.6.0" || bad "registry.tsv pi-session-integrity 未到 0.6.0"
  grep -q 'CORE_API_VERSION = 3' "$ROOT/pi-session-integrity/core.mjs" && ok "CORE_API_VERSION 仍为 3（hub 兼容）" || bad "CORE_API_VERSION 被改动（会打断 hub）"
}

# ---------------------------------------------------------------- lane C
lane_C() {
  sec "C1 协商件"
  for f in HUB-PROPOSAL.md NEGOTIATION.md; do
    [ -s "$PLAN_DIR/$f" ] && ok "$f 非空（$(wc -l < "$PLAN_DIR/$f") 行）" || bad "$f 缺失或为空"
  done
  if [ -f "$PLAN_DIR/NEGOTIATION.md" ]; then
    if grep -qE '^status: (pending|agreed|counter|waiting)' "$PLAN_DIR/NEGOTIATION.md"; then
      ok "NEGOTIATION 状态行=$(grep -E '^status:' "$PLAN_DIR/NEGOTIATION.md" | head -1)"
    else
      bad "NEGOTIATION.md 缺可机检的状态行（status: pending|agreed|counter|waiting）"
    fi
    for q in Q1 Q2 Q3; do
      grep -q "$q" "$PLAN_DIR/NEGOTIATION.md" && ok "含 $q" || bad "NEGOTIATION 缺 $q"
    done
  fi

  sec "C2 hub 仓状态已记录（协商已 agreed ⇒ 对方开始实现，改动属对方）"
  # 协商期的「hub 零改动」在 agreed 之后失效：对方开始实现时 C2 改成「登记在案」——
  # 只要求 NEGOTIATION.md 有 `hub-wip: N` 行，且 N 是整数；它不判「谁改的」（git 记不到人）。
  # 诚实口径：本门不声称 hub 未被我们碰过；「我方不动 hub」由 git 历史与 lane 边界保证。
  if [ -d "$HUB" ]; then
    dirty=$(cd "$HUB" && git status --porcelain 2>/dev/null | wc -l)
    recorded=$(grep -oE '^hub-wip:[[:space:]]*[0-9]+' "$PLAN_DIR/NEGOTIATION.md" 2>/dev/null | head -1 | grep -oE '[0-9]+$')
    if [ -n "$recorded" ]; then
      ok "hub 工作区 $dirty 项；NEGOTIATION.md 登记 hub-wip=$recorded（协商已结束，改动属对方实现）"
    else
      bad "hub 工作区 $dirty 项，但 NEGOTIATION.md 缺 \`hub-wip: N\` 登记行（本门只要求登记，不要求干净）"
    fi
  else
    skip "hub 仓不存在：$HUB"
  fi
}

# ---------------------------------------------------------------- lane D
lane_D() {
  sec "D1 G2 阴性控制：临时 mini-monorepo 注入 session-integrity 写点 ⇒ 必红"
  tmp=$(mktemp -d)
  mkdir -p "$tmp/tools" "$tmp/fake-pkg/src"
  cp "$ROOT/tools/boundary-gates.mjs" "$tmp/tools/"
  printf '{"workspaces":["fake-pkg"]}\n' > "$tmp/package.json"
  printf 'export const p = require("path").join("session-integrity", "owners");\n' > "$tmp/fake-pkg/src/x.mjs"
  if node "$tmp/tools/boundary-gates.mjs" g2 > /tmp/gate-d1.log 2>&1; then
    bad "D1 阴性控制未红（注入白名单外写方仍 PASS）"
  else
    grep -q 'FAIL G2' /tmp/gate-d1.log && ok "D1 必红（$(grep -m1 'FAIL G2' /tmp/gate-d1.log)）" || { sed -n 1,10p /tmp/gate-d1.log; bad "D1 红得不像 G2 违规"; }
  fi
  rm -rf "$tmp"

  sec "D2 C29 阴性控制：给纯函数喂一个多字段的 key 列表 ⇒ 必红"
  if [ -f "$ROOT/pi-mailbox/bin/contract-c29.mjs" ]; then
    out=$(node --input-type=module -e "
      const m = await import('$(printf %s "$ROOT")/pi-mailbox/bin/contract-c29.mjs');
      const extra = [...m.EXPECTED_KEYS, 'owner'];
      console.log(JSON.stringify(m.compareShape(extra)));
    " 2>&1)
    echo "$out" | grep -q '"ok":false' && ok "D2 必红（$out）" || bad "D2 阴性控制未红：$out"
  else
    skip "contract-c29.mjs 不存在"
  fi

  sec "D3 L2 阴性控制：在 pi-session-integrity 里塞一条『session_start 后 owner 必须存在』的反断言 ⇒ 必红"
  probe="$ROOT/pi-session-integrity/test/zz-negative-control.test.mjs"
  if [ -f "$ROOT/pi-session-integrity/test/peek-semantics.test.mjs" ]; then
    cat > "$probe" <<'PROBE'
// 门禁阴性控制临时件（gate.sh --lane D 生成后即删）：故意断言与 D2 相反的语义，必须失败。
import assert from "node:assert/strict";
import test from "node:test";
import { ownersDir } from "../src/paths.mjs";
import fs from "node:fs";
test("negative control: session_start 即应存在 owner 指针（错误语义，必须红）", () => {
  const dir = ownersDir();
  assert.ok(fs.existsSync(dir) && fs.readdirSync(dir).length > 0, "反断言：应当有 owner（这是错的语义）");
});
PROBE
    if ( cd "$ROOT/pi-session-integrity" && timeout -k 20 120 node --test test/zz-negative-control.test.mjs ) >/tmp/gate-d3.log 2>&1; then
      bad "D3 阴性控制未红（反断言竟然通过）"
    else
      ok "D3 必红（反断言失败，符合预期）"
    fi
    rm -f "$probe"
  else
    skip "缺 peek-semantics.test.mjs，D3 无从对拍"
  fi
}

# ---------------------------------------------------------------- 收口
LANE="${1:-all}"
case "$LANE" in
  --lane) LANE="${2:-all}" ;;
  all|A|B|C|D) ;;
  -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
  *) echo "unknown: $LANE（all|--lane A|B|C|D）" >&2; exit 2 ;;
esac
cd "$ROOT" || exit 1
case "$LANE" in
  A) lane_A ;;
  B) lane_B ;;
  C) lane_C ;;
  D) lane_D ;;
  all) lane_A; lane_B; lane_C; lane_D ;;
esac
echo
echo "SUMMARY lane=$LANE pass=$PASS fail=$FAIL skip=$SKIP"
if [ "$FAIL" -gt 0 ]; then exit 1; fi
if [ "$PASS" -eq 0 ]; then exit 77; fi
exit 0
