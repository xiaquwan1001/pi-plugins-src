#!/usr/bin/env bash
# 插件间 API 对外收敛 gate（2026-12-14）——slug: api-surface-20261214
#
# 用法：
#   bash .pi/plans/api-surface-20261214/gate.sh            # A 段（静态不变量）+ S 段（分层自测）
#   bash .pi/plans/api-surface-20261214/gate.sh --fast     # 只跑 A 段（不跑包测试/全量 verify）
# 三态退出：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。
#
# A 段 = 能一眼判红的静态不变量（出口清单 / 版本常量 / 诊断分支 / 文档登记）；
# S 段 = 分层自测（typecheck / contract-check / 9 个改动包的用例 / verify.sh 全量）。
# 每条 A 都对应 PLAN.md 的一节；阴性控制写在注释里（A3 会真的构造 version=2 的 provider）。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; cd "$ROOT" || exit 1
GATE_LABEL_WIDTH=40 GATE_LOG_PREFIX=apisurf GATE_KILL_AFTER=10
source "$ROOT/scripts/gate-lib.sh"

FAST=0
while [ $# -gt 0 ]; do
  case "$1" in
    --fast) FAST=1; shift ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1（--fast | -h）" >&2; exit 1 ;;
  esac
done

# ───────────────────────────── A1 发布面：7 个零消费方出口已收窄，真消费出口保留
sec A "发布面（exports 清单）"
GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-a1.out"
if node - >"$GATE_LOG" 2>&1 <<'NODE'
const fs = require("node:fs");
const removed = {
  "pi-agent-handoff": "./handoff-api",
  "pi-auto": "./contract",
  "pi-session-spawn": "./api",
  "pi-reload-queue": "./queue",
  "pi-hub-status": "./status",
  "web-search": "./tools",
  "pi-plugins-ecosystem": "./status",
};
const kept = {
  "pi-mailbox": ["./contract", "./addressing"],
  "pi-session-integrity": ["./core"],
  "pi-plugins-ecosystem": ["./catalog"],
};
const bad = [];
for (const [dir, sub] of Object.entries(removed)) {
  const pkg = JSON.parse(fs.readFileSync(`${dir}/package.json`, "utf8"));
  if (pkg.exports && pkg.exports[sub]) bad.push(`${dir} 仍导出 ${sub}（零消费方出口没收窄）`);
  if (!pkg.exports || !pkg.exports["."]) bad.push(`${dir} 连 "." 都没了`);
}
for (const [dir, subs] of Object.entries(kept)) {
  const pkg = JSON.parse(fs.readFileSync(`${dir}/package.json`, "utf8"));
  for (const sub of subs) if (!pkg.exports?.[sub]) bad.push(`${dir} 丢了真消费出口 ${sub}`);
}
if (bad.length) { console.error(bad.join("\n")); process.exit(1); }
NODE
then ok "A1 出口清单（7 收窄 / 3 保留）"
else bad "A1 出口清单（7 收窄 / 3 保留）" "$(tail -2 "$GATE_LOG" | tr '\n' ' ')"; fi

# ───────────────────────────── A2 版本常量：规范名导出且旧名 alias 同值
sec A "版本口径（<面>_API_VERSION + alias）"
GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-a2.out"
if node - >"$GATE_LOG" 2>&1 <<'NODE'
const { pathToFileURL } = require("node:url");
const { resolve } = require("node:path");
(async () => {
  const load = (p) => import(pathToFileURL(resolve(p)).href);
  const bad = [];
  const contract = await load("pi-mailbox/src/contract.mjs");
  if (contract.MAILBOX_API_VERSION !== 2) bad.push("pi-mailbox MAILBOX_API_VERSION != 2");
  if (contract.CONTRACT_VERSION !== contract.MAILBOX_API_VERSION) bad.push("pi-mailbox 旧名 alias 漂了");
  const core = await load("pi-session-integrity/core.mjs");
  if (core.SESSION_INTEGRITY_API_VERSION !== 3) bad.push("pi-session-integrity 规范名 != 3");
  if (core.CORE_API_VERSION !== core.SESSION_INTEGRITY_API_VERSION) bad.push("pi-session-integrity 旧名 alias 漂了");
  const spawn = await load("pi-session-spawn/src/spawn-api.mjs");
  if (spawn.SPAWN_API_VERSION !== 1) bad.push("pi-session-spawn 规范名 != 1");
  if (spawn.SPAWN_PROVIDER_VERSION !== spawn.SPAWN_API_VERSION) bad.push("pi-session-spawn 旧名 alias 漂了");
  if (bad.length) { console.error(bad.join("\n")); process.exit(1); }
})();
NODE
then ok "A2 三个面规范名 + 旧名 alias 同值"
else bad "A2 三个面规范名 + 旧名 alias 同值" "$(tail -2 "$GATE_LOG" | tr '\n' ' ')"; fi

hasgrep_code "A2 handoff 导出 HANDOFF_API_VERSION" "export const HANDOFF_API_VERSION = 1" pi-agent-handoff/src/provider.ts
hasgrep_code "A2 handoff 注册处用常量" "version: HANDOFF_API_VERSION" pi-agent-handoff/src/provider.ts
hasgrep_code "A2 auto 侧镜像常量" "export const HANDOFF_PROVIDER_API_VERSION = 1" pi-auto/src/units/session/handoff-bridge.ts
notgrep "A2 无内联 provider 版本判断" "version === 1 \?" pi-agent-handoff/src pi-auto/src pi-session-spawn/src

# ───────────────────────────── A3 版本失配可诊断（真跑阴性控制）
sec A "失配诊断（no-provider vs version-mismatch）"
GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-a3.out"
if node - >"$GATE_LOG" 2>&1 <<'NODE'
const { pathToFileURL } = require("node:url");
const { resolve } = require("node:path");
(async () => {
  const spawn = await import(pathToFileURL(resolve("pi-session-spawn/src/spawn-api.mjs")).href);
  const bad = [];
  const target = {};
  const missing = spawn.resolveSpawnProvider(target);
  if (missing.ok || missing.reason !== "no-provider") bad.push(`没装时应报 no-provider，实际 ${JSON.stringify(missing)}`);
  // 阴性控制：把 version 改成 2，必须报 version-mismatch（退回 no-provider 或 ok 都算坏）
  target[spawn.SPAWN_PROVIDER_KEY] = { version: 2 };
  const mism = spawn.resolveSpawnProvider(target);
  if (mism.ok) bad.push("version=2 被当成可用 provider");
  else if (mism.reason !== `version-mismatch:2:${spawn.SPAWN_API_VERSION}`) bad.push(`version=2 应报 version-mismatch:2:${spawn.SPAWN_API_VERSION}，实际 ${mism.reason}`);
  // 正样本：同版本必须 ok
  target[spawn.SPAWN_PROVIDER_KEY] = { version: spawn.SPAWN_API_VERSION };
  if (!spawn.resolveSpawnProvider(target).ok) bad.push("同版本 provider 解析失败");
  if (bad.length) { console.error(bad.join("\n")); process.exit(1); }
})();
NODE
then ok "A3 resolveSpawnProvider 三态（无/失配/匹配）"
else bad "A3 resolveSpawnProvider 三态（无/失配/匹配）" "$(tail -3 "$GATE_LOG" | tr '\n' ' ')"; fi

hasgrep_code "A3 auto 侧结构化查找" "export function resolveHandoffProvider" pi-auto/src/units/session/handoff-bridge.ts
hasgrep_code "A3 auto 侧版本失配文案分支" "version-mismatch" pi-auto/src/units/session/handoff-bridge.ts pi-auto/src/policy/handoff-policy.ts
hasgrep_code "A3 spawn 侧版本失配分支" "version-mismatch:" pi-session-spawn/src/spawn-api.mjs
notgrep "A3 不再把版本失配说成没加载（bridge 里只有 no-provider 分支用 NO_PROVIDER）" "found\\.version !== 1 \\? found : undefined" pi-auto/src

# ───────────────────────────── A4 文档/台账登记（出口与版本常量可回查）
sec A "登记（ownership / registry）"
hasgrep "A4 ownership 有对外契约段" "^## 4\\. 对外契约面" docs/ownership.md
for name in MAILBOX_API_VERSION SESSION_INTEGRITY_API_VERSION SPAWN_API_VERSION HANDOFF_API_VERSION version-mismatch; do
  hasgrep "A4 ownership 列出 $name" "$name" docs/ownership.md
done
hasgrep "A4 ownership 记了摘掉的出口" "pi-agent-handoff/handoff-api" docs/ownership.md
# 逐行锚定：同一行必须既有该包的 npm 段又有「本地 X 未发布」——否则任一包命中就能让九条都假绿。
for triple in "pi-agent-handoff pi-agent-handoff 0.12.0" "pi-auto pi-auto-unattended 4.0.0" "pi-mailbox pi-mailbox 0.11.0" "pi-session-integrity pi-session-integrity 0.7.0" "pi-session-spawn pi-session-spawn 0.2.0" "pi-reload-queue pi-reload-queue 0.2.0" "pi-hub-status pi-hub-status 0.2.0" "pi-web-search-local pi-web-search-local 0.4.0" "pi-plugins-ecosystem pi-plugins-ecosystem 0.2.0"; do
  set -- $triple
  chk "A4 registry $2 标记本地 $3" "awk -F'\t' '\$1==\"$1\"' registry.tsv | grep -q 'npm:$2@[0-9]' && awk -F'\t' '\$1==\"$1\"' registry.tsv | grep -qF '（本地 $3 未发布）'"
done

# ───────────────────────────── S 分层自测
sec S "分层自测"
if [ "$FAST" = 1 ]; then
  skip "S:*" "--fast（只跑 A 段）"
else
  typecheck "S:typecheck"
  contract "S:contract-check（C1–C29）"
  for pkg in pi-agent-handoff pi-auto pi-mailbox pi-session-integrity pi-session-spawn pi-reload-queue pi-hub-status web-search pi-plugins-ecosystem; do
    pkgtest "$pkg"
  done
  GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-verify.log"
  if run_boxed 1800 bash tools/verify.sh; then
    ok "S:verify.sh（11 腿）" "$(grep -E '^SUMMARY|^PASS|^FAIL' "$GATE_LOG" | tail -1)"
  else
    bad "S:verify.sh（11 腿）" "$(grep -E '^FAIL' "$GATE_LOG" | head -3 | tr '\n' ' ')"
  fi
fi

finish "fast=$FAST"
