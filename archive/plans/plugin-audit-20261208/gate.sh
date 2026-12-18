#!/usr/bin/env bash
# 第 6 轮插件审计整改 gate（2026-12-08）：原生复用 / systemd 衔接 / 跨插件依赖显式化 / 抽象拆分。
#
# 用法：
#   bash .pi/plans/plugin-audit-20261208/gate.sh --list
#   bash .pi/plans/plugin-audit-20261208/gate.sh --lane <name>      # 单 lane
#   bash .pi/plans/plugin-audit-20261208/gate.sh --lane all         # 全量（含 monorepo 全量门）
#   bash .pi/plans/plugin-audit-20261208/gate.sh --lane all --fast  # 跳 S 段（不跑每包测试/pack）
# 三态退出：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。
#
# A 段 = 静态不变量（可疑就能一眼判红，不需要跑测试）；S 段 = 分层自测（包测试 / typecheck / pack）。
# 每条 A 都对应 REPORT 的一条 P1/P2，注释里写「为什么这样判」。lane 边界见 PLAN.md 的 lane 表。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; cd "$ROOT" || exit 1
GATE_LABEL_WIDTH=34 GATE_LOG_PREFIX=pa6 GATE_KILL_AFTER=10
source "$ROOT/scripts/gate-lib.sh"

FAST=0
LANE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --lane) LANE="${2:-}"; shift 2 ;;
    --fast) FAST=1; shift ;;
    --list) LANES_LIST="gates undo small switch hub kit mcp split-si split-handoff autowake docs"; echo "$LANES_LIST" | tr ' ' '\n'; exit 0 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done
[ -n "$LANE" ] || { echo "需要 --lane <name>（--list 看可选值）" >&2; exit 1; }

AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
# hub 是**外部项目**（跨仓）：位置从 PI_HUB_DIR 取，未设时用老默认路径；不存在一律 SKIP，不许判红。
HUB="${PI_HUB_DIR:-$HOME/pi-hub-suite/pi-hub}"

# ───────────────────────────────────────────── lane: gates（R1.1 + C19 + CI）
# 判据：monorepo 门重回应有的语义 —— 退役包必须从快照基线里「显式删除」，不能靠人肉无视。
lane_gates() {
  sec A "门基线（R1.1）"
  chk "A:mono:pkgs 不再含退役包" \
    "! sed -n 's/^PKGS=//p' '$ROOT/.pi/plans/monorepo-20261206/gate.sh' | grep -qE 'pi-session-(lock|follow)'"
  # 退役包必须是**显式常量名单**：原来是「快照有 .files 且工作树无目录 ⇒ SKIP」的动态推导，误删任一遍绿包会变成
  # SKIP 而不是 FAIL（fail-open）。名单外的包缺失由 monorepo 门里的 A:gone 判红。
  chk "A:mono:退役名单是显式常量" \
    "grep -qE '^RETIRED_PKGS=\"pi-session-lock pi-session-follow\"' '$ROOT/.pi/plans/monorepo-20261206/gate.sh'"
  chk "A:mono:deliberately-removed 有记录" \
    "grep -qE 'DELIBERATELY_REMOVED|deliberately_removed' '$ROOT/.pi/plans/monorepo-20261206/gate.sh' && grep -qE 'src/mailbox\.ts' '$ROOT/.pi/plans/monorepo-20261206/gate.sh'"
  GATE_LOG="/tmp/$GATE_LOG_PREFIX-mono.log"
  # 工作树在本批完成前必然是脏的（lane 边做边检）⇒ 用 pre-commit 口径跳 D:clean，其余全跑。
  if MONOREPO_ALLOW_DIRTY=1 run_boxed 600 bash .pi/plans/monorepo-20261206/gate.sh --fast; then
    ok "A:mono:fast rc=0" "$(grep -E '^SUMMARY' "$GATE_LOG" | tail -1)"
  else bad "A:mono:fast rc=0" "$(grep -E '^FAIL' "$GATE_LOG" | head -3 | tr '\n' ' ')"; fi
  chk "A:ci 跑 gate" "grep -qE 'gate\.sh' '$ROOT/.github/workflows/ci.yml'"

  sec A "systemd 单元渲染（C19）"
  # 为什么这样判：仓库只放占位符模板，真实单元是 install 渲染出来的 ⇒ 必须机检「渲染后没有 @…@ 残留、
  # ExecStart 指向包内 bin、配置类退出码被排除」。模板漂移上一轮已经悄悄发生过（已装单元与模板不一致）。
  hasgrep "A:c19 检查已接线" "C19" "$ROOT/pi-mailbox/bin/contract-check.mjs"
  GATE_LOG="/tmp/$GATE_LOG_PREFIX-c19.log"
  if run_boxed 600 node pi-mailbox/bin/contract-check.mjs; then
    ok "A:c19 contract-check rc=0" "$(grep -E '^SUMMARY' "$GATE_LOG" | tail -1)"
  else bad "A:c19 contract-check rc=0" "$(grep -E '^FAIL' "$GATE_LOG" | head -3 | tr '\n' ' ')"; fi
  if [ "$FAST" = 0 ]; then pkgtest pi-mailbox; else skip "S:test:pi-mailbox" "--fast"; fi
}

# ───────────────────────────────────────────── lane: undo（R1.2）
# 判据：/undo 不许再碰 ReadonlySessionManager 之外的接口。宿主对「user 条目」的特判是
# newLeafId = parentId（dist/core/agent-session.js resolveTreeNavigationTarget），parentId 为 null 时
# 宿主自己走 resetLeaf + _refreshFinalizedContext ⇒ 扩展只要 navigateTree(userEntryId) 就能连
# 「撤销首条消息」一起做对，不需要 cast、不需要哨兵以外的任何兼容。
lane_undo() {
  sec A "undo 只走原生树导航"
  notgrep "A:undo 无 resetLeaf" "resetLeaf" pi-undo/extensions pi-undo/src
  notgrep "A:undo 无类型逃逸" "sessionManager as unknown as" pi-undo/extensions pi-undo/src
  hasgrep_code "A:undo 用 navigateTree" "navigateTree" pi-undo/extensions/undo.ts
  chk "A:undo exports 已补" \
    "node -e \"const p=require('./pi-undo/package.json');if(!p.exports)process.exit(1);\""
  if [ "$FAST" = 0 ]; then pkgtest pi-undo; else skip "S:test:pi-undo" "--fast"; fi
}

# ───────────────────────────────────────────── lane: small（R1.3 上下文单一主人 + R2.9）
# 判据：催办只有一个主人（pi-auto）。context-meter 退成纯读数面 ⇒ 源码里不该再有注入路径。
lane_small() {
  sec A "context-meter 纯读数"
  notgrep "A:ctx 无 sendMessage 注入" "pi\.sendMessage" context-meter/extensions
  notgrep "A:ctx 无 turn_end 注入钩子" "turn_end|agent_before_settle" context-meter/extensions
  hasgrep "A:ctx 工具仍在" "registerTool" context-meter/extensions/pi-context-readout.ts
  hasgrep "A:ctx 命令仍在" "registerCommand" context-meter/extensions/pi-context-readout.ts
  chk "A:ctx 包名/字号未变" \
    "node -e \"const p=require('./context-meter/package.json');if(p.name!=='pi-context-readout')process.exit(1);\""
  sec A "reload-queue 类型口子"
  hasgrep "A:rl 快捷键常量在 src" 'SHORTCUT' pi-reload-queue/src/queue.ts
  if [ "$FAST" = 0 ]; then pkgtest context-meter; pkgtest pi-reload-queue; else skip "S:test:context-meter" "--fast"; skip "S:test:pi-reload-queue" "--fast"; fi
}

# ───────────────────────────────────────────── lane: switch（用户新增回归）
# 判据两段：① 已装 pi-subagents 真的支持 sessionSwitch（否则配了也不读）；② 本机配置真的把
# 无人值守的换会话答成 "take"（= Switch and take the work，子代理跟随）。两条缺一条就等于回归重现。
lane_switch() {
  sec A "pi-subagents 换会话策略（回归）"
  GATE_LOG="/tmp/$GATE_LOG_PREFIX-switch.log"
  if node - "$AGENT_DIR" <<'NODE' >"$GATE_LOG" 2>&1
const fs = require("node:fs"), path = require("node:path");
const agentDir = process.argv[2];
// ① 配置真的答成 take（promptTimeoutMs 必须有限，否则无人值守仍会无限等）
const cfgPath = path.join(agentDir, "extensions", "subagent", "config.json");
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const sw = cfg.sessionSwitch ?? {};
if (sw.timeoutAnswer !== "take") { console.error(`sessionSwitch.timeoutAnswer=${sw.timeoutAnswer}`); process.exit(1); }
if (!(Number.isInteger(sw.promptTimeoutMs) && sw.promptTimeoutMs > 0)) { console.error(`promptTimeoutMs=${sw.promptTimeoutMs}`); process.exit(1); }
// ② 已装 pi-subagents 真的读它（源码里出现 sessionSwitch 校验）
// 先看 settings.json 真正加载的那份：回归的形状就是「配置在、加载的那份不读」。只看 ~/work 下任意检出会给假绿。
const settingsRoots = [];
try {
  const entries = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")).packages ?? [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (typeof entry !== "string") continue;
    const dir = entry.startsWith("npm:")
      ? path.join(agentDir, "npm", "node_modules", entry.slice("npm:".length).replace(/@[^@/]*$/, ""))
      : path.resolve(agentDir, entry);
    try {
      if (JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).name === "pi-subagents") settingsRoots.push(dir);
    } catch { /* 不是包目录 */ }
  }
} catch { /* 没有 settings.json，退回旧位置 */ }
const roots = [...settingsRoots, path.join(agentDir, "npm", "node_modules", "pi-subagents")];
// 源检出只有 config.ts，打包安装只有 config.js：一次 readFileSync 两个文件会让这条判据永远红，改成分开读。
const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
const hit = roots.find((r) => fs.existsSync(r) && /sessionSwitch/.test(
  read(path.join(r, "src/extension/config.ts")) + read(path.join(r, "src/extension/config.js"))));
if (!hit) { console.error("已装 pi-subagents 不读 sessionSwitch（需要 7db673d4+ 的源）"); process.exit(1); }
console.log(`ok ${path.relative(agentDir, hit)} timeoutAnswer=take promptTimeoutMs=${sw.promptTimeoutMs}`);
NODE
  then ok "A:switch 配置生效" "$(tail -1 "$GATE_LOG")"
  else bad "A:switch 配置生效" "$(tail -2 "$GATE_LOG" | tr '\n' ' ')"; fi
  hasgrep "A:switch 回归用例存在" "sessionSwitch|session_before_switch" pi-agent-handoff/test
  # 判据：README 里能粘进别人配置的东西只能是上游真收的两个键。`"policy"` 是 JSON 键的写法 ⇒ 出现即红：
  # 上游 `validateSessionSwitchConfig` 多一个键就抛，而本机 config 带 `FAIL_CLOSED_CONFIG_KEYS`（
  # modelResponseAliases / checkpointBeforeDeadlineMs）⇒ 照 README 写会让整份子代理配置失效（不是只少一行）。
  # 同一节还必须同时给出两个真键：只写 timeoutAnswer 而没 promptTimeoutMs 仍然是不生效。
  chk "A:switch README 不教 \"policy\" 键" "! grep -q '\"policy\"' pi-agent-handoff/README.md"
  chk "A:switch README 同节给出两个真键" \
    "awk '/pi-subagents. bridge/,/## Security and limits/' pi-agent-handoff/README.md | grep -q promptTimeoutMs && awk '/pi-subagents. bridge/,/## Security and limits/' pi-agent-handoff/README.md | grep -q timeoutAnswer"
  # 换 `settings.packages`（或换 pi-subagents 版本）必须重启 pi（`/reload` 换不掉已加载模块）—— 文件测不出行为，只能测「说过」。
  chk "A:switch README 写明要重启 pi" "grep -q 'needs a restart of pi' pi-agent-handoff/README.md"
  if [ "$FAST" = 0 ]; then pkgtest pi-agent-handoff; else skip "S:test:pi-agent-handoff" "--fast"; fi
}

# ───────────────────────────────────────────── lane: hub（R2.1 + R2.3）
# 判据：主人指针的**格式知识只有一处**（pi-session-integrity），hub 用它的导出面而不是抄一份。
lane_hub() {
  sec A "跨仓依赖显式化"
  # 整条 lane 的前提是 hub checkout 在本机：没有就是「本机外」，统一一条 SKIP（不给不存在的路径做 grep/require）。
  if [ ! -d "$HUB" ]; then
    skip "A:hub:*" "无 $HUB（本机外；设 PI_HUB_DIR 指向 hub checkout 再跑）"
    return
  fi
  # 命中里注释多于代码（首条命中就是注释）⇒ 用 hasgrep_code：只删实现留注释不算「导入了 core」。
  hasgrep_code "A:hub 用 pi-session-integrity/core" "pi-session-integrity/core" "$HUB/src/session-owner.mjs"
  chk "A:hub 声明依赖" \
    "node -e \"const p=require('$HUB/package.json');if(!(p.dependencies||{})['pi-session-integrity'])process.exit(1);\""
  notgrep "A:hub 无 key 算法副本" "createHash\(\"sha256\"\)" "$HUB/src/session-owner.mjs"
  hasgrep "A:pi-auto 写明启动面" "pi-hub" pi-auto/README.md
  if [ "$FAST" = 0 ]; then
    GATE_LOG="/tmp/$GATE_LOG_PREFIX-hub.log"
    if run_boxed 300 bash -c "cd '$HUB' && node test/check-syntax.mjs && node test/owner-attach.mjs"; then
      ok "S:hub:owner-attach" "$(tail -2 "$GATE_LOG" | tr '\n' ' ')"
    else bad "S:hub:owner-attach" "$(tail -3 "$GATE_LOG" | tr '\n' ' ')"; fi
  else skip "S:hub:owner-attach" "--fast"; fi
}

# ───────────────────────────────────────────── lane: kit（R3.1）
# 判据：/proc stat 解析与原子写在 kit 之外不再出现（这两类已经漂移过：audit.log 轮转后补、常量手抄）。
lane_kit() {
  sec A "叶子工具包"
  chk "A:kit 存在且进 workspace" \
    "test -f pi-plugin-kit/package.json && grep -q '\"pi-plugin-kit\"' package.json"
  notgrep "A:kit 之外无 /proc stat 解析" 'proc/self/stat|/proc/\$\{pid\}/stat' \
    pi-auto/src pi-agent-handoff/extensions pi-agent-handoff/src pi-file-write-guard/src pi-session-integrity pi-plugin-kit/src
  # 原子写（tmp+rename）也必须只剩 kit 一份：上面那条只抓 `/proc`，4 份原子写副本它一个也看不见
  # （P2-①：`pi-auto/src/units/{bg,timer}/store.ts`、`pi-session-integrity/src/paths.mjs`、`pi-mailbox/src/contract.mjs`）。
  # 判据取「同一文件里既有 `writeFileSync` 又有 `renameSync`」这个成对形状：单看 `renameSync` 会误伤
  # pi-mailbox 的投递/轮转（它们 rename 的是收件箱文件，不是 JSON 落盘）。
  # 白名单 `pi-mailbox/src/contract.mjs`：对外契约的第二真源 —— 外部仓直接 import 它的裸 `.mjs`，
  # 加 `pi-plugin-kit` 依赖会在没有 node_modules 的宿主里解析失败；那份实现属于契约本身，不是副本回流。
  # 认领中（2026-12-08）：白名单外的 3 个文件仍是待清的副本，属 `code-fix` lane 的 P2 去重；
  # 它们清掉之前这条**诚实地红**，不要删判据（删了注释里的承诺就又变成假话）。
  chk "A:kit 之外无原子写副本（writeFileSync+renameSync）" \
    "hits=\$(for d in pi-auto/src pi-agent-handoff/src pi-agent-handoff/extensions pi-file-write-guard/src pi-session-integrity pi-mailbox/src; do \
       for f in \$(grep -rl 'writeFileSync' \"\$d\" 2>/dev/null); do grep -q 'renameSync' \"\$f\" && echo \"\$f\"; done; done \
       | grep -v '^pi-mailbox/src/contract.mjs\$'); \
     [ -z \"\$hits\" ] || { echo \"non-kit-atomic-write:\" \$hits; exit 1; }"
  for p in pi-auto pi-agent-handoff pi-file-write-guard pi-session-integrity; do
    chk "A:dep:$p → kit" \
      "node -e \"const d=require('./$p/package.json').dependencies||{};if(!d['pi-plugin-kit'])process.exit(1);\""
  done
  if [ "$FAST" = 0 ]; then
    pkgtest pi-auto; pkgtest pi-agent-handoff; pkgtest pi-file-write-guard; pkgtest pi-session-integrity
  else skip "S:kit:4 包测试" "--fast"; fi
}

# ───────────────────────────────────────────── lane: mcp（R3.2）
# 判据：两个 stdio MCP server 共用同一份骨架（协议版本仍由 C18 与 pi-mcp 对拍）。
lane_mcp() {
  sec A "MCP 骨架共用"
  hasgrep "A:mcp wechat 用共享骨架" "mcp-stdio-server|@earendil-works/pi-mcp" pi-wechat-gateway/src/mcp.ts
  hasgrep_code "A:mcp web-search 用共享骨架" "mcp-stdio-server|@earendil-works/pi-mcp" web-search/mcp-server.mjs
  chk "A:mcp 骨架包存在" "test -f mcp-stdio-server/package.json"
  if [ "$FAST" = 0 ]; then pkgtest pi-wechat-gateway; pkgtest web-search; else skip "S:mcp:2 包测试" "--fast"; fi
}

# ───────────────────────────────────────────── lane: split-si（R3.3）
# 判据：导出面（CORE_API_VERSION + key 函数）不变，主文件瘦下来。
lane_split_si() {
  sec A "session-integrity 拆分"
  chk "A:si core 变薄" "test \$(wc -l < pi-session-integrity/core.mjs) -lt 200"
  chk "A:si 导出面不变" "node --input-type=module -e \"
const m = await import('./pi-session-integrity/core.mjs');
const need=['CORE_API_VERSION','STATE_DIRNAME','sessionKey','readOwner','ownerAlive','tryClaimOwner','openWriters','writeClaim','readClaim'];
const miss=need.filter(k=>!(k in m));
if(m.CORE_API_VERSION!==3) throw new Error('CORE_API_VERSION='+m.CORE_API_VERSION);
if(miss.length) throw new Error('missing '+miss.join(','));
console.log('ok');
\""
  if [ "$FAST" = 0 ]; then pkgtest pi-session-integrity; else skip "S:test:pi-session-integrity" "--fast"; fi
}

# ───────────────────────────────────────────── lane: split-handoff（R3.4）
# 判据：状态机/配置外移后入口只装配；落盘走原子写（不再 writeFileSync 半截）。
lane_split_handoff() {
  sec A "handoff 拆分"
  chk "A:handoff 入口变薄" "test \$(wc -l < pi-agent-handoff/extensions/pi-agent-handoff.ts) -lt 380"
  chk "A:handoff 状态文件模块" "test -f pi-agent-handoff/src/last-handoff.ts"
  notgrep "A:handoff 无半截写" "fs\.writeFileSync\(LAST_HANDOFF_FILE" pi-agent-handoff/extensions
  if [ "$FAST" = 0 ]; then pkgtest pi-agent-handoff; else skip "S:test:pi-agent-handoff" "--fast"; fi
}

# ───────────────────────────────────────────── lane: autowake（reload 后自唤醒，2026-12-08 用户追加）
# 判据：reload 结束一轮后必须有人重新排程。事实依据：pi-auto 的 armIdle 只在 settle 里调，
# 而 reload_runtime 是 terminate:true（本轮回合已结束）⇒ 旧实现里 on+reload 等于「许可了但没人叫」。
lane_autowake() {
  sec A "reload 后必须重新排程"
  hasgrep "A:auto 启动后重排 idle" "rearmAfterStart|rearmIdleAfterStart" pi-auto/extensions/pi-auto.ts pi-auto/src/units/session
  hasgrep "A:auto on=立即接上" "armIdle|wakeIdle|resumeNow" pi-auto/src/units/session/switch.ts
  hasgrep "A:rl 工具文案讲续轮" "auto_switch|续轮|重载后" pi-reload-queue/extensions/pi-reload-queue.ts
  hasgrep_code "A:auto 回归用例存在" "rearmAfterStart|rearmIdleAfterStart" pi-auto/test
  # 判据：`startup` 不排程（人刚开的空会话不该 5 分钟后被 steer 一条消息）；只有换实例的启动才重排。
  hasgrep "A:auto startup 只审计不排程" "startup-rearm-skip" pi-auto/src/units/session/start.ts pi-auto/test
  if [ "$FAST" = 0 ]; then pkgtest pi-auto; pkgtest pi-reload-queue; else skip "S:autowake:2 包测试" "--fast"; fi
}

# ───────────────────────────────────────────── lane: docs（收口）
lane_docs() {
  sec A "注册表/文档"
  # 三态：缺工具/本机外 checkout ⇒ SKIP。⚠ 不许用 `[ ! -x … ] && exit 0`：那会被 `chk` 记成 PASS（第 8 轮 A2-02）。
  gen_out="$(timeout -k 10 120 python3 build.py --check 2>&1)"; gen_rc=$?
  case "$gen_rc" in
    0) ok "A:registry 与目录一致" "$(printf '%s' "$gen_out" | tail -1)" ;;
    # build.py --check 在本机外 checkout（缺 settings.json）诚实 SKIP（rc=77）
    77) skip "A:registry 与目录一致" "$(printf '%s' "$gen_out" | grep -m1 '^SKIP')" ;;
    *) bad "A:registry 与目录一致" "$(printf '%s' "$gen_out" | tail -2 | tr '\n' ' ')" ;;
  esac
  docs_health="$AGENT_DIR/bin/docs-health"
  if [ ! -x "$docs_health" ]; then
    skip "A:docs-health 0 FAIL" "无 $docs_health（本机外）"
  else
    dh_out="$(timeout -k 10 120 "$docs_health" --brief 2>&1)"
    case "$dh_out" in *'0 FAIL'*) ok "A:docs-health 0 FAIL" "$(printf '%s' "$dh_out" | tail -1)" ;;
      *) bad "A:docs-health 0 FAIL" "$(printf '%s' "$dh_out" | tail -2 | tr '\n' ' ')" ;; esac
  fi
  if [ "$FAST" = 0 ]; then
    sec S "全量"
    GATE_LOG="/tmp/$GATE_LOG_PREFIX-typecheck.log"
    if run_boxed 600 npm run typecheck; then ok "S:typecheck"; else bad "S:typecheck" "$(tail -3 "$GATE_LOG" | tr '\n' ' ')"; fi
    GATE_LOG="/tmp/$GATE_LOG_PREFIX-mono-full.log"
    if MONOREPO_ALLOW_DIRTY=1 run_boxed 900 bash .pi/plans/monorepo-20261206/gate.sh; then
      ok "S:mono:full rc=0" "$(grep -E '^SUMMARY' "$GATE_LOG" | tail -1)"
    else bad "S:mono:full rc=0" "$(grep -E '^FAIL' "$GATE_LOG" | head -3 | tr '\n' ' ')"; fi
  else skip "S:typecheck" "--fast"; skip "S:mono:full" "--fast"; fi
}

LANES="gates undo small switch hub kit mcp split-si split-handoff autowake docs"
if [ "$LANE" = all ]; then
  for l in $LANES; do "lane_$(echo "$l" | tr '-' '_')"; done
else
  case " $LANES " in *" $LANE "*) "lane_$(echo "$LANE" | tr '-' '_')" ;;
    *) echo "未知 lane: $LANE（--list 看可选值）" >&2; exit 1 ;; esac
fi
finish "fast=$FAST lane=$LANE"
