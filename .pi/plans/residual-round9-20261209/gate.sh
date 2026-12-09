#!/usr/bin/env bash
# 残留任务第 9 轮 gate（2026-12-09）。用法：
#   bash .pi/plans/residual-round9-20261209/gate.sh --list
#   bash .pi/plans/residual-round9-20261209/gate.sh --lane <w1|w2|w3|h1|all> [--fast]
#   bash .pi/plans/residual-round9-20261209/gate.sh --selftest      # 判据自证：坏样本必红、好样本必绿
# 三态：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。A = 静态不变量，S = 包测试/契约/typecheck/既有门/洁净扫描。
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; cd "$ROOT" || exit 1
GATE_LABEL_WIDTH=46 GATE_LOG_PREFIX=r9 GATE_KILL_AFTER=10
source "$ROOT/scripts/gate-lib.sh"

FAST=0; LANE=""; SELFTEST=0
while [ $# -gt 0 ]; do
  case "$1" in
    --lane) LANE="${2:-}"; shift 2 ;;
    --fast) FAST=1; shift ;;
    --list) echo "w1 w2 w3 h1 all"; exit 0 ;;
    --selftest) SELFTEST=1; shift ;;
    -h|--help) sed -n '2,7p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done
if [ "$SELFTEST" = 0 ] && [ -z "$LANE" ]; then
  echo "需要 --lane <name>（--list 看可选值）或 --selftest" >&2; exit 1
fi

PLAN_DIR="$ROOT/.pi/plans/residual-round9-20261209"

# ── 判据实现（可对任意路径求值，--selftest 用同一份实现打坏样本） ──────────────
# w1-a：异步 reject 走死信（deadLetterRejected + onRejected 依赖），且不再把件放回队列。
#
# 2026-12-09 review F1：旧判据只看 `where:` 之后 400 字，而**真实回退**（把死信改回 requeueClaimed）
# 发生在那行**之前** ⇒ 判据恒绿、只有用例红。窗口改成「异步 reject 回调起点 → `where:` 之后 600 字」，
# 并且 stale-ctx 分流（件没进会话 ⇒ 放回）允许 requeueClaimed：先把那段 guard 整段剔掉再看。
dead_letter_ok(){ python3 - "$1" <<'PY'
import re, sys
src = open(sys.argv[1], encoding="utf-8").read()
need = [r"deadLetterRejected", r"onRejected", r"sendUserMessage-async"]
if not all(re.search(p, src) for p in need):
    sys.exit(1)
start = re.search(r'error:\s*unknown\)\s*=>\s*\{', src)   # 异步 reject 回调本身
after = re.compile(r'where:\s*"sendUserMessage-async"').search(src, start.start()) if start else None
if not after:
    sys.exit(1)
window = src[start.start():after.end() + 600]

def strip_guarded(text, guard):
    """把 `if (guard) { ... }` 整段剔掉（按花括号配平；用于 stale-ctx 放回这个合法的例外）。"""
    while True:
        m = re.search(guard, text)
        i = text.find("{", m.end()) if m else -1
        if i < 0:
            return text
        depth, j = 0, i
        while j < len(text):
            if text[j] == "{":
                depth += 1
            elif text[j] == "}":
                depth -= 1
                if depth == 0:
                    break
            j += 1
        text = text[:m.start()] + text[j + 1:]

body = strip_guarded(window, r'if\s*\(\s*isStaleCtx\(')
sys.exit(0 if "deadLetterRejected" in body and "requeueClaimed" not in body else 1)
PY
}
# w1-b：`from:"pi-auto"` 的跨批台账键带正文指纹（同 key 不同文不再误扣）。
dedupe_key_ok(){ python3 - "$1" <<'PY'
import re, sys
src = open(sys.argv[1], encoding="utf-8").read()
m = re.search(r"function dedupeLedgerKeyOf[\s\S]{0,900}?\n}", src)
sys.exit(0 if m and re.search(r"sha12\(", m.group(0)) else 1)
PY
}
# w3-a：存档门不再写死历史版本（web-search 版本 / mcp pin 都从 package.json 现读）。
archive_gate_dynamic_ok(){ python3 - "$1" <<'PY'
import re, sys
src = open(sys.argv[1], encoding="utf-8").read()
bad = re.search(r"==\s*'0\.3\.2'", src) or re.search(r"get\('mcp-stdio-server'\)\s*==\s*'0\.1\.0'", src)
ok = re.search(r"mcp-stdio-server/package\.json", src) is not None
sys.exit(0 if (ok and not bad) else 1)
PY
}

lane_w1() {
  sec A "w1 信箱投递语义（死信 / 幂等台账键）"
  if dead_letter_ok pi-mailbox/src/delivery.ts; then ok "A:w1 异步 reject 走死信不放回"
  else bad "A:w1 异步 reject 走死信不放回" "缺 deadLetterRejected/onRejected 或异步分支仍 requeueClaimed"; fi
  if dedupe_key_ok pi-mailbox/src/delivery.ts; then ok "A:w1 跨批台账键含 sha12"
  else bad "A:w1 跨批台账键含 sha12" "dedupeLedgerKeyOf 内没有 sha12("; fi
  hasgrep "A:w1 契约写明 .rejected（文档）" '\.json\.rejected|\.rejected' pi-mailbox/contract.md
  hasgrep_code "A:w1 扩展接上 onRejected 提示" 'onRejected' pi-mailbox/index.ts
  hasgrep_code "A:w1 用例覆盖异步 reject" 'sendUserMessage-async|rejected' pi-mailbox/test
  hasgrep_code "A:w1 CHANGELOG 记了语义变更" 'rejected|sha12' pi-mailbox/CHANGELOG.md
}

lane_w2() {
  sec A "w2 残留 2 取证（只读 lane）"
  local f="$PLAN_DIR/lanes/w2/FINDINGS.md"
  if [ -s "$f" ] && [ "$(wc -c <"$f")" -ge 1500 ]; then ok "A:w2 FINDINGS 有正文" "$(wc -c <"$f") bytes"
  else bad "A:w2 FINDINGS 有正文" "缺文件或 <1500 bytes"; fi
  hasgrep_code "A:w2 结论指回命令" '```bash|delivered\.log|session' "$f"
  chk "A:w2 写了现役生产者结论" "grep -qE '结论.{0,4}(无现役生产者|有现役生产者|退役|未确认)' '$f'"
}

lane_w3() {
  sec A "w3 门禁判据（版本现读 / 注释不算命中）"
  if archive_gate_dynamic_ok .pi/plans/archive-and-design-remediation-20261208/gate.sh; then
    ok "A:w3 存档门版本判据现读 package.json"
  else bad "A:w3 存档门版本判据现读 package.json" "仍有 0.3.2 / 0.1.0 字面量或未读 mcp package.json"; fi
  chk "A:w3 第 7 轮门代码判据改用 hasgrep_code" \
    "[ \$(grep -c '^  hasgrep_code ' .pi/plans/plugin-audit-round7-20261209/gate.sh) -ge 8 ]"
  chk "A:w3 符号型判据不再用裸 hasgrep" \
    "! grep -qE '^  hasgrep \"A:w1 pending' .pi/plans/plugin-audit-round7-20261209/gate.sh"
  chk "A:w3 无残留的旧版本文本判据" \
    "! grep -qE \"A:\\w+ 版本已抬到 0\\.3\\.2\" .pi/plans/*/gate.sh"
}

lane_h1() {
  sec A "h1 hub 协查件（mailbox 通信，不改外部仓）"
  local d="$PLAN_DIR/lanes/h1"
  if [ -s "$d/MESSAGE.md" ]; then ok "A:h1 协查正文落盘"; else bad "A:h1 协查正文落盘" "缺 MESSAGE.md"; fi
  if [ -s "$d/SEND.log" ] && grep -q 'file=' "$d/SEND.log"; then
    ok "A:h1 投递回执有 file=" "$(head -1 "$d/SEND.log")"
  else bad "A:h1 投递回执有 file=" "缺 SEND.log 或没有 file= 回执"; fi
  hasgrep "A:h1 要求项齐全" 'PI_HUB_UPLOAD_DIR' "$d/MESSAGE.md"
  hasgrep "A:h1 给了回信通道" 'mailbox-send' "$d/MESSAGE.md"
}

lane_all() { lane_w1; lane_w2; lane_w3; lane_h1; }

if [ "$SELFTEST" = 1 ]; then
  sec T "判据自证（坏样本必红 / 好样本必绿）"
  TMPD="$(mktemp -d "${TMPDIR:-/tmp}/r9-selftest-XXXXXX")"
  trap 'rm -rf "$TMPD"' EXIT
  # ① hasgrep_code：只命中注释必须 FAIL，代码行必须 PASS
  printf '// pendingTimer\n' >"$TMPD/comment.mjs"
  printf 'const pendingTimer = 1;\n' >"$TMPD/code.mjs"
  if ( GATE_PASS=0 GATE_FAIL=0 GATE_TMP="$TMPD" GATE_LOG_PREFIX=t; source "$ROOT/scripts/gate-lib.sh";
       hasgrep_code x pendingTimer "$TMPD/comment.mjs" >/dev/null; [ "$GATE_FAIL" -eq 1 ] && [ "$GATE_PASS" -eq 0 ] ); then
    ok "T:hasgrep_code 注释不算命中"
  else bad "T:hasgrep_code 注释不算命中"; fi
  if ( GATE_PASS=0 GATE_FAIL=0 GATE_TMP="$TMPD" GATE_LOG_PREFIX=t; source "$ROOT/scripts/gate-lib.sh";
       hasgrep_code x pendingTimer "$TMPD/code.mjs" >/dev/null; [ "$GATE_PASS" -eq 1 ] && [ "$GATE_FAIL" -eq 0 ] ); then
    ok "T:hasgrep_code 代码行命中"
  else bad "T:hasgrep_code 代码行命中"; fi
  # ② 死信判据：**真实回退样本**（把 delivery.ts 里那条死信调用改成 requeueClaimed）必须红。
  #    不再用合成样本：「塞一个 requeueClaimed 字面量在锚点之后」证明不了对真实回退有判别力。
  if [ -f pi-mailbox/src/delivery.ts ]; then
    cp pi-mailbox/src/delivery.ts "$TMPD/mutated-deadletter.ts"
    sed -i \
      's|deadLetterRejected(inboxDir, claimedByFile.get(f), f);|requeueClaimed(inboxDir, claimedByFile.get(f), f);|' \
      "$TMPD/mutated-deadletter.ts"
    if cmp -s pi-mailbox/src/delivery.ts "$TMPD/mutated-deadletter.ts"; then
      skip "T:死信判据对坏样本必红" "sed 没命中（死信调用换了写法？）"
    elif dead_letter_ok "$TMPD/mutated-deadletter.ts"; then bad "T:死信判据对坏样本必红"
    else ok "T:死信判据对坏样本必红"; fi
    if dead_letter_ok pi-mailbox/src/delivery.ts; then ok "T:死信判据对现状必绿"
    else bad "T:死信判据对现状必绿"; fi
  else skip "T:死信判据坏样本" "无 pi-mailbox/src/delivery.ts"; fi
  # ③ 存档门判据：写回旧字面量的副本必须红
  if [ -f .pi/plans/archive-and-design-remediation-20261208/gate.sh ]; then
    printf "p['version']=='0.3.2'\n" >"$TMPD/old-gate.sh"
    if archive_gate_dynamic_ok "$TMPD/old-gate.sh"; then bad "T:版本判据对旧字面量必红"
    else ok "T:版本判据对旧字面量必红"; fi
  else skip "T:版本判据坏样本" "缺存档门"; fi
fi

if [ -n "$LANE" ]; then
  case "$LANE" in
    w1) lane_w1 ;;
    w2) lane_w2 ;;
    w3) lane_w3 ;;
    h1) lane_h1 ;;
    all) lane_all ;;
    *) echo "unknown lane: $LANE" >&2; exit 1 ;;
  esac
fi

if [ "$SELFTEST" = 0 ] && [ "$LANE" = "all" ] && [ "$FAST" = 0 ]; then
  sec S "包测试 / 契约 / 类型 / 既有门 / 洁净扫描"
  pkgtest pi-mailbox
  pkgtest pi-plugin-kit
  pkgtest pi-auto
  contract
  typecheck
  GATE_ID_PREFIX="S:" chk "S:第 7 轮门仍全绿" \
    "bash .pi/plans/plugin-audit-round7-20261209/gate.sh --lane all --fast"
  GATE_ID_PREFIX="S:" chk "S:存档门仍全绿" \
    "bash .pi/plans/archive-and-design-remediation-20261208/gate.sh --lane all --fast"
  GATE_ID_PREFIX="S:" chk "S:洁净扫描自测" "node scripts/prepublish-scan.mjs --self-test"
  GATE_ID_PREFIX="S:" chk "S:洁净扫描 block=0" "node scripts/prepublish-scan.mjs"
fi

finish "fast=$FAST lane=${LANE:-selftest}"
