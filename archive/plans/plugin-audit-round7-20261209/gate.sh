#!/usr/bin/env bash
# 第 7 轮审计整改批 gate（2026-12-09）。用法：
#   bash .pi/plans/plugin-audit-round7-20261209/gate.sh --list
#   bash .pi/plans/plugin-audit-round7-20261209/gate.sh --lane <w1|w2|w3|w4|w5|w6|all> [--fast]
# 三态：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。A = 静态不变量，S = 包测试/契约/typecheck/生成物。
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; cd "$ROOT" || exit 1
GATE_LABEL_WIDTH=44 GATE_LOG_PREFIX=pr7 GATE_KILL_AFTER=10
source "$ROOT/scripts/gate-lib.sh"

FAST=0; LANE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --lane) LANE="${2:-}"; shift 2 ;;
    --fast) FAST=1; shift ;;
    --list) echo "w1 w2 w3 w4 w5 w6 all"; exit 0 ;;
    -h|--help) sed -n '2,6p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done
[ -n "$LANE" ] || { echo "需要 --lane <name>（--list 看可选值）" >&2; exit 1; }

# agent 目录（工具类判据按它找 docs-health 等）：与 pi 同口径，可用 PI_CODING_AGENT_DIR 覆盖。
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"

# ── w1：pi-auto 排程死角 / 交棒确认 / boot 指针 / bg 泄漏
lane_w1() {
  sec A "pi-auto：settle 重新武装 / 交棒确认 / boot 指针 / bg 死索引"
  chk "A:w1 boot 陈旧 INBOX 不再吞指针" \
    "grep -q 'stale-archived' pi-auto/src/units/boot/index.ts"
  chk "A:w1 boot 认领后仍走拼简报" \
    "grep -q 'assembleBootBrief' pi-auto/src/units/boot/index.ts && [ \$(grep -c 'assembleBootBrief' pi-auto/src/units/boot/index.ts) -ge 1 ]"
  # 2026-12-10 交接解耦（.pi/plans/pi-auto-handoff-decoupling/AUDIT.md P2）：pending 状态机、
  # last-handoff 读侧、renew-handoff-done 通道全部搬到 pi-agent-handoff ⇒ 本 lane 反过来钉
  # 「pi-auto 里不许再长回来」。判据仍是「代码行命中」（`hasgrep_code` 不看注释），notgrep 看整树。
  notgrep "A:w1 pi-auto 不再自带 pending 状态机" 'pendingTimer|pendingSeq' pi-auto/src
  hasgrep_code "A:w1 交棒委派给 provider（handoff-bridge）" 'handoffSubmit|handoffCapability' pi-auto/src/units/session
  notgrep "A:w1 pi-auto 不读 last-handoff.json（写侧归 handoff）" 'last-handoff\.json' pi-auto/src
  notgrep "A:w1 pi-auto 不写 renew-handoff-done" 'renew-handoff-done' pi-auto/src
  notgrep "A:w1 pi-auto 不碰协议键 fromPid/fromSessionId" 'fromPid|fromSessionId' pi-auto/src
  hasgrep_code "A:w1 settle 兜底 env" 'PI_AUTO_SETTLE_FALLBACK_MS' pi-auto/src/units/session
  hasgrep_code "A:w1 aborted settle 有审计" 'idle-cleared' pi-auto/src/units/session/settle.ts
  chk "A:w1 交棒不可用仍重新武装 idle（先查 keepAlive）" \
    "grep -A4 'handoff-skip' pi-auto/src/units/session/settle.ts | grep -q 'armIdle' && grep -B2 -A4 'off-at-handoff-unavailable' pi-auto/src/units/session/settle.ts | grep -q 'keepAlive'"
  hasgrep_code "A:w1 死 pid 的 timers .bad 会回收" 'timers-bad-pruned' pi-auto/src/units/timer/store.ts
  chk "A:w1 坏件告警同进程只记一次" \
    "grep -qE 'salvageWarned|warnedFiles' pi-auto/src/units/timer/store.ts"
  hasgrep_code "A:w1 bg 死索引 prune 有审计" 'bg-index-pruned' pi-auto/src/units/bg
  chk "A:w1 bg prune 也发 bg-lost" \
    "grep -q 'bg-lost' pi-auto/src/units/bg/store.ts"
  chk "A:w1 once 复用 kit" \
    "grep -q 'from \"pi-plugin-kit\"' pi-auto/src/kit/schedule.ts"
  chk "A:w1 审计上限单源（kit 常量）" \
    "grep -q 'DEFAULT_LOG_MAX_BYTES' pi-auto/src/kit/paths.ts"
  hasgrep "A:w1 CHANGELOG 记了 contract 收窄" 'contract.*收窄|收窄.*contract|导出名' pi-auto/CHANGELOG.md
  chk "A:w1 新增审计出口有必落盘用例" \
    "grep -qE 'nudge-cancelled|wake-failed|idle-cleared' pi-auto/test/*.test.mjs"
  if [ "$FAST" = 0 ]; then pkgtest pi-auto; else skip "S:test:pi-auto" "--fast"; fi
}

# ── w2：kit README / mailbox 投递语义 / 契约门 C25–C26
lane_w2() {
  sec A "pi-plugin-kit × pi-mailbox：落选件附件 / orderOf / 空目录 GC / C25–C26"
  chk "A:w2 落选件附件并入 merged" \
    "grep -B4 -A8 'plan.dropped' pi-mailbox/src/delivery.ts | grep -q 'attachments'"
  hasgrep_code "A:w2 planDelivery 显式传数值 orderOf" 'orderOf:' pi-mailbox/src/delivery.ts
  hasgrep_code "A:w2 空死目录有自己的阈值" 'EMPTY_INBOX_DIR_AGE_MS' pi-mailbox/src/gc.ts
  notgrep "A:w2 mailbox 无永久 SKIP 用例" '缺写方模块' pi-mailbox/test
  hasgrep "A:w2 kit README 导出清单含 mergeBatch" 'mergeBatch' pi-plugin-kit/README.md
  notgrep "A:w2 kit README 不再说 pidAlive 恒 false" '恒 `false`' pi-plugin-kit/README.md
  hasgrep "A:w2 kit README 讲清 rotateLog 单代" 'rotateLog' pi-plugin-kit/README.md
  hasgrep_code "A:w2 契约门 C25 版本四方" 'C25' pi-mailbox/bin/contract-check.mjs
  hasgrep_code "A:w2 契约门 C26 matrix↔workspaces" 'C26' pi-mailbox/bin/contract-check.mjs
  chk "A:w2 C25 认得「本地 X 未发布」形态" \
    "grep -qE '未发布' pi-mailbox/bin/contract-check.mjs"
  if [ "$FAST" = 0 ]; then pkgtest pi-mailbox; pkgtest pi-plugin-kit
  else skip "S:test:pi-mailbox" "--fast"; skip "S:test:pi-plugin-kit" "--fast"; fi
}

# ── w3：handoff 派发审计 / last-handoff 写侧 / peer 下限 / si 冻结面标注
lane_w3() {
  sec A "handoff × session-integrity"
  hasgrep_code "A:w3 handoff 派发路径有 dispatch 审计" 'event: "dispatch"' pi-agent-handoff/extensions
  hasgrep_code "A:w3 last-handoff 写侧" 'last-handoff\.json' pi-agent-handoff/src
  hasgrep_code "A:w3 last-handoff 记录 fromPid" 'fromPid' pi-agent-handoff/src
  # 2026-12-10 起协议是**单向**的：handoff 写 `last-handoff.json`（{fromPid,fromSessionId,cwd,at}），
  # pi-auto 不再读它（能力/结果都问 provider）⇒ 判据从「两侧同名同键」改成「写侧唯一 + 读侧为零」。
  chk "A:w3 协议键只在 handoff 侧（fromPid/fromSessionId）" \
    "for k in fromPid fromSessionId; do grep -rqw \"\$k\" pi-agent-handoff/src || exit 1; grep -rqw \"\$k\" pi-auto/src && exit 1; done; exit 0"
  chk "A:w3 last-handoff.json 写侧唯一（pi-auto 不读）" \
    "grep -rq 'last-handoff\.json' pi-agent-handoff/src && ! grep -rq 'last-handoff\.json' pi-auto/src"
  chk "A:w3 新会话回读记 swapped" \
    "grep -q 'swapped' pi-agent-handoff/extensions/pi-agent-handoff.ts"
  chk "A:w3 handoff peer 下限 >=1.8.0" \
    "node -e 'const p=require(\"./pi-agent-handoff/package.json\");process.exit(p.peerDependencies?.[\"@earendil-works/pi-coding-agent\"]===\">=1.8.0\"?0:1)'"
  hasgrep "A:w3 si README 标了 escapeMode 遗留" 'escapeMode' pi-session-integrity/README.md
  if [ "$FAST" = 0 ]; then pkgtest pi-agent-handoff; pkgtest pi-session-integrity
  else skip "S:test:pi-agent-handoff" "--fast"; skip "S:test:pi-session-integrity" "--fast"; fi
}

# ── w4：context-meter 阈值 / reload-queue 诚实与复用 / wechat 启动退避
lane_w4() {
  sec A "context-meter × reload-queue × wechat"
  chk "A:w4 report 接受 thresholds" \
    "grep -qE 'function report\([^)]*thresholds' context-meter/extensions/pi-context-readout.ts"
  chk "A:w4 verdict 接受 thresholds" \
    "grep -qE 'function verdict\([^)]*thresholds' context-meter/extensions/pi-context-readout.ts"
  chk "A:w4 context peer >=1.8.0" \
    "node -e 'const p=require(\"./context-meter/package.json\");process.exit(p.peerDependencies?.[\"@earendil-works/pi-coding-agent\"]===\">=1.8.0\"?0:1)'"
  notgrep "A:w4 reload-queue 无 as never" 'as never' pi-reload-queue
  hasgrep_code "A:w4 reload-queue 派发失败落审计" 'dispatch-failed' pi-reload-queue
  chk "A:w4 reload-queue 复用 kit agentDir" \
    "node -e 'const p=require(\"./pi-reload-queue/package.json\");process.exit(p.dependencies?.[\"pi-plugin-kit\"]?0:1)'"
  chk "A:w4 reload-queue README 用例数=18" \
    "grep -q '18 条' pi-reload-queue/README.md && ! grep -q '17 条' pi-reload-queue/README.md"
  hasgrep_code "A:w4 wechat 启动轮询有退避" 'poll-retry|pollRetry|backoff' pi-wechat-gateway/src
  if [ "$FAST" = 0 ]; then pkgtest context-meter; pkgtest pi-reload-queue; pkgtest pi-wechat-gateway
  else skip "S:test:context-meter" "--fast"; skip "S:test:pi-reload-queue" "--fast"; skip "S:test:pi-wechat-gateway" "--fast"; fi
}

# ── w5：web-search CLI 契约/原子写/预算 / mcp 取消
lane_w5() {
  sec A "web-search × mcp-stdio-server"
  hasgrep_code "A:w5 CLI key/default 校验 provider" 'EXIT_USAGE' web-search/bin/websearch.mjs
  hasgrep_code "A:w5 setEnvValue 原子写" 'renameSync' web-search/config.ts
  chk "A:w5 web-search 用 kit agentDir" \
    "node -e 'const p=require(\"./web-search/package.json\");process.exit(p.dependencies?.[\"pi-plugin-kit\"]?0:1)'"
  hasgrep_code "A:w5 web_providers 非法 action 报错" 'action must be' web-search/tools.ts
  hasgrep_code "A:w5 web_search 有总预算" 'maxTotalMs|deadline' web-search/tools.ts
  hasgrep_code "A:w5 CLI 有 zone 子命令" 'saveCredential\([^)]*\"zone\"|\"zone\"' web-search/bin/websearch.mjs
  hasgrep_code "A:w5 exec 处理 spawn error" 'on\("error"' web-search/bin/exec.mjs
  notgrep "A:w5 无未使用的 pi-ai peer" 'pi-ai' web-search/package.json
  chk "A:w5 engines 对齐 22.19" \
    "node -e 'const p=require(\"./web-search/package.json\");process.exit(p.engines.node===\">=22.19.0\"?0:1)'"
  chk "A:w5 tarball 带 CHANGELOG" \
    "node -e 'const p=require(\"./web-search/package.json\");process.exit(p.files.includes(\"CHANGELOG.md\")?0:1)'"
  hasgrep_code "A:w5 mcp 支持 notifications/cancelled" 'notifications/cancelled' mcp-stdio-server/index.mjs
  hasgrep_code "A:w5 mcp 在途请求表" 'inflight' mcp-stdio-server/index.mjs
  chk "A:w5 mcp README 不再引用不存在的测试" \
    "! grep -q 'web-search/test/npm-install' mcp-stdio-server/README.md"
  if [ "$FAST" = 0 ]; then pkgtest web-search; pkgtest mcp-stdio-server
  else skip "S:test:web-search" "--fast"; skip "S:test:mcp-stdio-server" "--fast"; fi
}

# ── w6：发布面门 / registry / CI / 生成物
lane_w6() {
  sec A "发布面 / registry / CI / 生成物"
  chk "A:w6 新发布面门脚本存在" "[ -x scripts/check-release-face.sh ]"
  chk "A:w6 release-face 门能跑（无网也绿或诚实 SKIP）" \
    "timeout -k 10 120 bash scripts/check-release-face.sh --offline"
  chk "A:w6 CI 跑本批 gate" \
    "grep -q 'plugin-audit-round7-20261209' .github/workflows/ci.yml"
  chk "A:w6 CI 跑 release-face 门" \
    "grep -q 'check-release-face' .github/workflows/ci.yml"
  chk "A:w6 monorepo 门 settings 覆盖不再写死" \
    "! grep -q 'INSTALLED=\"pi-agent-handoff context-meter' .pi/plans/monorepo-20261206/gate.sh"
  chk "A:w6 monorepo 门从 registry 派生" \
    "grep -q 'registry.tsv' .pi/plans/monorepo-20261206/gate.sh"
  chk "A:w6 archive 门假红判据已删" \
    "! grep -q '无 renameSync 副本' .pi/plans/archive-and-design-remediation-20261208/gate.sh"
  chk "A:w6 build.py 有未登记白名单" \
    "grep -qE 'UNREGISTERED_WHITELIST|未登记白名单' build.py"
  # 本机外 checkout：build.py --check 诚实 SKIP（rc=77）⇒ 本门也记 SKIP。
  # 不许写成 `chk "…" "case … SKIP*) exit 0"`：那会被 chk 记成 **PASS**，等于谎报「验过生成物」（第 8 轮 A2-02）。
  gen_out="$(timeout -k 10 120 python3 build.py --check 2>&1)"; gen_rc=$?
  case "$gen_rc" in
    0) ok "A:w6 generation 无漂移" "$(printf '%s' "$gen_out" | tail -1)" ;;
    77) skip "A:w6 generation" "$(printf '%s' "$gen_out" | grep -m1 '^SKIP')" ;;
    *) bad "A:w6 generation 无漂移" "$(printf '%s' "$gen_out" | tail -2 | tr '\n' ' ')" ;;
  esac
  chk "A:w6 registry handoff 有 npm 段" "grep -q 'npm:pi-agent-handoff@' registry.tsv"
  # 2026-12-09 首发 npm 后判据跟着语义走（原判据「显式写未发布」已过时）：registry 的 npm 段必须与
  # package.json 的 version 一致 —— 有人把行改回「（未发布）」而现在 npm 上有版本，这条会红。
  chk "A:w6 registry reload-queue 的 npm 段与 package.json 同版本" \
    "v=\$(node -p \"require('./pi-reload-queue/package.json').version\"); grep -qE \"npm:pi-reload-queue@\${v//./\\.}([^0-9.]|\\$)\" registry.tsv"
  chk "A:w6 快照仓 pkgjson 基线同步 web-search 的 files" \
    "node -e 'const e=require(\"./.pi/plans/monorepo-20261206/pkgjson-expected/web-search.json\");const p=require(\"./web-search/package.json\");process.exit(JSON.stringify(e.files)===JSON.stringify(p.files)?0:1)'"
  # 三态：缺工具 ⇒ SKIP（不是 PASS）。`[ ! -x … ] && exit 0` 塞进 chk 会被记成 PASS（第 8 轮 A2-02）。
  docs_health="$AGENT_DIR/bin/docs-health"
  if [ ! -x "$docs_health" ]; then
    skip "A:w6 docs-health 0 FAIL" "无 $docs_health（本机外）"
  else
    dh_out="$(timeout -k 10 120 "$docs_health" --brief 2>&1)"
    case "$dh_out" in *'0 FAIL'*) ok "A:w6 docs-health 0 FAIL" "$(printf '%s' "$dh_out" | tail -1)" ;;
      *) bad "A:w6 docs-health 0 FAIL" "$(printf '%s' "$dh_out" | tail -2 | tr '\n' ' ')" ;; esac
  fi
  if [ "$FAST" = 0 ]; then
    GATE_LOG="/tmp/$GATE_LOG_PREFIX-contract.log"
    if run_boxed 300 node pi-mailbox/bin/contract-check.mjs; then
      if grep -qE '^SUMMARY pass=(2[7-9]|[3-9][0-9]) fail=0' "$GATE_LOG"; then ok "S:contract ≥27" "$(grep '^SUMMARY' "$GATE_LOG")"
      else bad "S:contract ≥27" "$(grep '^SUMMARY' "$GATE_LOG")"; fi
    else bad "S:contract ≥27" "$(grep -E '^FAIL' "$GATE_LOG" | head -3 | tr '\n' ' ')"; fi
    chk "S:README 用例数与实测一致" "timeout -k 10 600 bash scripts/check-release-face.sh --tests"
    GATE_LOG="/tmp/$GATE_LOG_PREFIX-tsc.log"
    if run_boxed 600 npx tsc -p tsconfig.json --noEmit; then ok "S:typecheck"; else bad "S:typecheck" "$(tail -3 "$GATE_LOG" | tr '\n' ' ')"; fi
  else
    skip "S:contract ≥27" "--fast"; skip "S:README 用例数" "--fast"; skip "S:typecheck" "--fast"
  fi
}

lane_all() { lane_w1; lane_w2; lane_w3; lane_w4; lane_w5; lane_w6; }

case "$LANE" in
  w1) lane_w1 ;; w2) lane_w2 ;; w3) lane_w3 ;; w4) lane_w4 ;; w5) lane_w5 ;; w6) lane_w6 ;;
  all) lane_all ;;
  *) echo "unknown lane: $LANE" >&2; exit 1 ;;
esac
finish "fast=$FAST lane=$LANE"
