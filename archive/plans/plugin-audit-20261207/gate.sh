#!/usr/bin/env bash
# plugin-audit-20261207 整改 gate（唯一可执行验收口径）
#
# 用法：
#   bash .pi/plans/plugin-audit-20261207/gate.sh --list
#   bash .pi/plans/plugin-audit-20261207/gate.sh --lane wechat
#   bash .pi/plans/plugin-audit-20261207/gate.sh --lane all
#
# 退出码：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP（前提拿不到）
# 纪律：只读源码 + 跑测试/打包；不改产品代码；每条 FAIL 必须能指回文件。
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
cd "$ROOT" || exit 1

# 断言原语（ok/bad/skip/chk/notgrep/hasgrep/pkgtest/pack/finish）来自 scripts/gate-lib.sh；
# 本文件只留本批的 lane 白名单与断言。日志名沿用 pa07-* 口径（/tmp/pa07-chk.out 等）。
GATE_LOG_PREFIX=pa07
source "$ROOT/scripts/gate-lib.sh"

lane_shared(){
  # S9：扩展调用 pi.sendUserMessage 必须给 deliverAs。pi 在 streaming 时缺 streamingBehavior 会抛 "Agent is already
  # processing..."（2026-12-07 实踩：pi-auto 的 timer/bg 唤醒被静默吞掉）。
  if node -e '
const {execFileSync}=require("node:child_process");
const files=execFileSync("git",["ls-files","*.ts","*.js","*.mjs"],{encoding:"utf8"}).trim().split("\n")
  .filter(f=>f && !f.includes("/test/") && !f.includes("node_modules") && !f.startsWith("archive/")
    && !f.endsWith("bin/contract-check.mjs") && !f.includes("tsconfig"));
const bad=[];
const fs=require("node:fs");
for(const f of files){
  if(!fs.existsSync(f)) continue;                 // 已删除但尚未提交（index 里还在）
  const lines=fs.readFileSync(f,"utf8").split("\n");
  lines.forEach((l,i)=>{
    if(!/sendUserMessage\(/.test(l)) return;
    if(/deliverAs/.test(l)) return;
    if(/^\s*(\*|\/\/)/.test(l)) return;
    if(/sendUserMessage:\s*/.test(l)) return;          // 测试/契约里的假实现
    if(/function sendUserMessage|type SendUserMessage|SendUserMessage\s*=/.test(l)) return;
    bad.push(f+":"+(i+1)+": "+l.trim());
  });
}
if(bad.length){console.log(bad.slice(0,6).join("\n"));process.exit(1)}
' >/tmp/pa07-bare.out 2>&1; then ok "S9-sendUserMessage带deliverAs"; else bad "S9-sendUserMessage带deliverAs" "$(head -3 /tmp/pa07-bare.out | tr '\n' ' ')"; fi
}

lane_wechat(){
  hasgrep W1-install-模板化 'process\.execPath' pi-wechat-gateway/src/main.ts
  notgrep W2-unit-无本机路径 'pi-plugins|7890|/home/' pi-wechat-gateway/systemd/pi-wechat-gateway.service
  hasgrep W3-unit-EnvironmentFile 'EnvironmentFile' pi-wechat-gateway/systemd/pi-wechat-gateway.service
  hasgrep W4-首装含-linger 'enable-linger' pi-wechat-gateway/src/main.ts pi-wechat-gateway/README.md
  hasgrep W5-install-自检 'ExecStart|execStart' pi-wechat-gateway/src/main.ts pi-wechat-gateway/test
  hasgrep W6-退出码口径 '78' pi-wechat-gateway/src/main.ts
  chk W7-exports节点 "node -e \"const p=require('./pi-wechat-gateway/package.json');process.exit(p.exports?0:1)\""
  pkgtest pi-wechat-gateway
  pack pi-wechat-gateway
}

lane_web(){
  notgrep S1-源码无-js-specifier 'from \"\./[^\"]+\.js\"' web-search/index.ts web-search/config.ts web-search/providers.ts web-search/client.ts web-search/tools.ts
  chk S2-测试无-resolve钩子 "test ! -f web-search/test/ts-resolve.mjs"
  notgrep S3-jiti-无pi安装树回退 'share|install tree|pi-node|@earendil-works' web-search/bin/jiti.mjs
  hasgrep S4-jiti仍是声明依赖 '\"jiti\"' web-search/package.json
  notgrep S5-keyring-无同步子进程 'execFileSync|spawnSync' web-search/config.ts
  chk S6-exports节点 "node -e \"const p=require('./web-search/package.json');process.exit(p.exports&&p.exports['.']?0:1)\""
  chk S7-repository-directory "node -e \"const p=require('./web-search/package.json');process.exit(p.repository&&p.repository.directory==='web-search'?0:1)\""
  hasgrep S8-退出码口径 'EXIT_(USAGE|PRECOND|ENV|CONFIG)' web-search/bin/websearch.mjs
  pkgtest web-search
  pack web-search
}

lane_handoff(){
  chk H1-python补丁已删 "test ! -e pi-agent-handoff/bin/pi-agent-handoff-patch"
  notgrep H2-无python依赖 'python' pi-agent-handoff/package.json pi-agent-handoff/bin pi-agent-handoff/README.md
  hasgrep H3-上游sessionSwitch探测 'sessionSwitch' pi-agent-handoff/extensions
  notgrep H4-不再改别人的env 'PI_SUBAGENTS_SWITCH_(ANSWER|POLICY|PROMPT|TIMEOUT)' pi-agent-handoff/extensions
  chk H5-validate不再依赖补丁 "! grep -q 'pi-agent-handoff-patch' pi-agent-handoff/package.json"
  hasgrep H6-README记上游门槛 'sessionSwitch' pi-agent-handoff/README.md pi-agent-handoff/CHANGELOG.md
  pkgtest pi-agent-handoff
  pack pi-agent-handoff
}

lane_mailbox(){
  chk M1-contract出口 "node -e \"const p=require('./pi-mailbox/package.json');process.exit(p.exports&&p.exports['./contract']?0:1)\""
  chk M2-bin是node "head -1 pi-mailbox/bin/mailbox-send | grep -q node"
  chk M3-无pycache "test ! -d pi-mailbox/bin/__pycache__"
  notgrep M4-无import时固化根 'const (MAILBOX|PRESENCE_DIR|INBOX_DIR|LOG_DIR) *=' pi-mailbox/index.ts pi-mailbox/src
  hasgrep M5-follow复用契约 'pi-mailbox/contract' pi-session-follow/lib
  hasgrep M6-lock复用契约 'pi-mailbox/contract' pi-session-lock/core.mjs
  hasgrep M7-日志轮转原子 'rename' pi-mailbox/src pi-mailbox/index.ts
  chk M8-contract是纯mjs "test -f pi-mailbox/src/contract.mjs && test ! -f pi-mailbox/src/contract.ts"
  hasgrep M9-bin引mjs 'src/contract\.mjs' pi-mailbox/bin/mailbox-send
  chk M10-安装态门禁 "test -f pi-mailbox/test/npm-install.test.mjs"
  pkgtest pi-mailbox
  pkgtest pi-session-follow
  pkgtest pi-session-lock
  pack pi-mailbox
}
lane_lockfollow(){
  chk L1-fork已移出lock "test ! -f pi-session-lock/lib/fork.mjs"
  chk L2-fork在follow "test -f pi-session-follow/fork.js"
  chk L3-follow导出fork "node -e \"const p=require('./pi-session-follow/package.json');process.exit(p.exports&&p.exports['./fork']?0:1)\""
  hasgrep L4-paseo独立文件 'paseo' pi-session-lock/lib/integrations
  notgrep L5-core不含paseo实现 'function detectPaseo' pi-session-lock/core.mjs
  hasgrep L6-README口径 '只做锁|only.*lock' pi-session-lock/README.md
  pkgtest pi-session-lock
  pkgtest pi-session-follow
  pack pi-session-lock
  pack pi-session-follow
}

lane_small(){
  notgrep C1-context无规则号 '规则 23' context-meter/extensions
  hasgrep C2-context可配置 'PI_CONTEXT_READOUT_ADVICE|ADVICE' context-meter/extensions context-meter/README.md
  hasgrep C3-guard-legacy已标注 'deprecated|Deprecated' pi-file-write-guard/src/config.ts
  pkgtest pi-file-write-guard check
  hasgrep C4-auto清孤儿bg 'prune.*[Bb]g|pruneDeadBg' pi-auto/src/units/bg pi-auto/src/units/session
  hasgrep C5-auto-audit轮转 'rotate|LOG_MAX|audit\.log\.1' pi-auto/src/kit
  pkgtest context-meter
  pkgtest pi-auto
  pack pi-auto
}
lane_gates(){
  # 提交前（脏树）显式声明 pre-commit；提交后本命令不带 env，D:clean 必须自己 PASS。
  d=""; [ -n "$(git status --porcelain)" ] && d="MONOREPO_ALLOW_DIRTY=1 "
  chk G1-monorepo门 "${d}bash .pi/plans/monorepo-20261206/gate.sh --fast"
  chk G2-契约门 "node pi-mailbox/bin/contract-check.mjs"
  hasgrep G3-CI跑monorepo门 'monorepo-20261206/gate\.sh' .github/workflows/ci.yml
  hasgrep G4-CI跑契约门 'contract-check\.mjs' .github/workflows/ci.yml
  chk G5-无nested-node_modules "test ! -d pi-file-write-guard/node_modules"
  chk G6-lock与package.json一致 'cp package-lock.json /tmp/pa07-lock.bak && timeout -k 10 180 npm install --package-lock-only --ignore-scripts --no-audit --no-fund >/dev/null 2>&1 && cmp -s /tmp/pa07-lock.bak package-lock.json' 
  chk G7-registry无漂移 "timeout -k 10 120 pi-plugins check"
  for p in pi-agent-handoff context-meter pi-mailbox pi-auto web-search pi-wechat-gateway pi-session-lock pi-session-follow; do pkgtest "$p"; done
  pkgtest pi-file-write-guard check
}

lane_types(){
  typecheck T1-根typecheck
  hasgrep T2-CI有typecheck 'npm run typecheck' .github/workflows/ci.yml
  chk T3-每包tsconfig "for d in pi-agent-handoff context-meter pi-mailbox pi-auto web-search pi-wechat-gateway pi-session-lock pi-file-write-guard; do test -f \$d/tsconfig.json || exit 1; done"
}

LANES="wechat web handoff mailbox lockfollow small gates types"

ALL=0; TARGET=""
while [ $# -gt 0 ]; do
  case "$1" in
    --list) echo "$LANES"; exit 0 ;;
    --lane) TARGET="${2:-}"; shift 2 ;;
    --lane=*) TARGET="${1#--lane=}"; shift ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done
[ -z "$TARGET" ] && { echo "用法：--lane <$LANES|all>" >&2; exit 2; }
[ "$TARGET" = "all" ] && ALL=1

run_lane(){
  lane_shared
  case "$1" in
    wechat|web|handoff|mailbox|lockfollow|small|gates|types) "lane_$1" ;;
    *) echo "unknown lane: $1" >&2; GATE_FAIL=$((GATE_FAIL+1)) ;;
  esac
}

if [ "$ALL" -eq 1 ]; then for l in $LANES; do run_lane "$l"; done
else run_lane "$TARGET"; fi

finish "lane=$TARGET"
