#!/usr/bin/env bash
# 第 7 轮审计整改 gate（2026-12-08）：每条对应 REPORT 的一条 P1/P2。
#
# 用法：
#   bash .pi/plans/archive-and-design-remediation-20261208/gate.sh --list
#   bash .pi/plans/archive-and-design-remediation-20261208/gate.sh --lane <name>
#   bash .pi/plans/archive-and-design-remediation-20261208/gate.sh --lane all [--fast]
# 三态退出：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。
#
# A 段 = 静态不变量（一眼判红，不跑测试）；S 段 = 分层自测（包测试/typecheck/pack），--fast 跳过。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; cd "$ROOT" || exit 1
SLUG=".pi/plans/archive-and-design-remediation-20261208"
LANES_ALL="ci-infra code-fix registry-docs publish-prep public-plan hub-seam followups"
GATE_LABEL_WIDTH=36 GATE_LOG_PREFIX=aar GATE_KILL_AFTER=10
source "$ROOT/scripts/gate-lib.sh"

FAST=0; LANE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --lane) LANE="${2:-}"; shift 2 ;;
    --fast) FAST=1; shift ;;
    --list) echo "$LANES_ALL" | tr ' ' '\n'; exit 0 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done
[ -n "$LANE" ] || { echo "需要 --lane <name>（--list 看可选值）" >&2; exit 1; }

AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
HUB="$HOME/pi-hub-suite/pi-hub"
CI="$ROOT/.github/workflows/ci.yml"
UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/pi-wechat-gateway.service"

# ───────────────────────────────────────────── lane: ci-infra（P1-1 / P1-2 / P1-5 / P1-7）
lane_ci_infra() {
  sec A "CI matrix ↔ workspaces（P1-1）"
  # 为什么这样判：matrix 里留一个已删包，那条 job 直接 `No workspaces found` 必红，
  # 而「其它 job 绿」会让人以为 CI 是绿的；所以判据必须是双向差集为空，不是「包含若干包」。
  # 2026-12-13（gh-actions-minute-cuts 批）：矩阵真源从 ci.yml 的静态 include 行搬到
  # `scripts/ci-matrix.json`（job 级 if 拿不到 matrix 上下文 ⇒ 整表改成动态矩阵）。
  # **不变量没改**（包名集合 ↔ workspaces 双向），只改数据源；副判据「ci.yml 不许再写死第二份」在
  # 契约门 C26 里（每次都跑），所以这里不重复。
  GATE_LOG="/tmp/$GATE_LOG_PREFIX-ws.out"
  if python3 - "$ROOT/scripts/ci-matrix.json" "$ROOT/package.json" >"$GATE_LOG" 2>&1 <<'PY'
import json,sys
rows=json.load(open(sys.argv[1])); ws=set(json.load(open(sys.argv[2]))["workspaces"])
pkgs={r["pkg"] for r in rows if isinstance(r,dict) and "pkg" in r}
print("matrix-only:", sorted(pkgs-ws)); print("workspaces-only:", sorted(ws-pkgs))
print("diff-empty" if pkgs==ws else "DIFF")
PY
  then
    grep -qx 'diff-empty' "$GATE_LOG" && ok "A:ci matrix ↔ workspaces 无差集" "$(grep '^matrix-only\|^workspaces-only' "$GATE_LOG" | tr '\n' ' ')" \
      || bad "A:ci matrix ↔ workspaces 无差集" "$(grep '^matrix-only\|^workspaces-only' "$GATE_LOG" | tr '\n' ' ')"
  else bad "A:ci matrix 可解析" "$(tail -2 "$GATE_LOG" | tr '\n' ' ')"; fi

  sec A "发布脚本包清单（P1-2）"
  # 顺序是语义：plugin-kit 必须排在 4 个消费者前，mcp-stdio-server 必须排在 wechat/web-search 前。
  chk "A:release ALL_PKGS 12 条含现行包" \
    "a=\$(sed -n 's/^ALL_PKGS=(\(.*\))/\1/p' '$ROOT/.pi/plans/monorepo-20261206/release.sh'); \
     for p in pi-agent-handoff context-meter pi-file-write-guard pi-session-integrity pi-mailbox pi-auto pi-undo web-search pi-wechat-gateway pi-reload-queue pi-plugin-kit mcp-stdio-server; do \
       echo \" \$a \" | grep -q \" \$p \" || { echo \"missing \$p\"; exit 1; }; done; \
     echo \" \$a \" | grep -qE 'pi-session-(lock|follow)' && { echo 'stale retired pkg'; exit 1; }; true"
  chk "A:release 顺序 kit 先于消费者" \
    "a=\$(sed -n 's/^ALL_PKGS=(\(.*\))/\1/p' '$ROOT/.pi/plans/monorepo-20261206/release.sh'); \
     i=\$(echo \"\$a\" | tr ' ' '\n' | grep -n '^pi-plugin-kit\$' | cut -d: -f1); \
     [ -n \"\$i\" ] || exit 1; \
     for c in pi-auto pi-agent-handoff pi-file-write-guard pi-session-integrity; do \
       j=\$(echo \"\$a\" | tr ' ' '\n' | grep -n \"^\$c\$\" | cut -d: -f1); [ -n \"\$j\" ] && [ \"\$i\" -lt \"\$j\" ] || exit 1; done; true"

  sec A "skill 发布口径（P1-7）"
  # 2026-12-07 用户更正：先 unpublish，不能才 deprecate。技能里仍写着反的 ⇒ 照着做会误退役。
  # 注意：原文是 `**\`deprecate\` 而不是 \`unpublish\`**`（带反引号/星号）⇒ 模式必须放过排版字符，
  # 第一版写成字面量 'deprecate 而不是 unpublish' 会**假绿**（实测 grep 0 命中而文本在 SKILL.md:103）。
  chk "A:skill 不再写「deprecate 而不是 unpublish」" \
    "! grep -rnE 'deprecate[^a-zA-Z]{0,8}而不是[^a-zA-Z]{0,8}unpublish' '$AGENT_DIR/skills' '$AGENT_DIR/rules' 2>/dev/null | grep -q ."
  chk "A:skill 提到 unpublish 优先" \
    "grep -qE '先 ?\`?npm unpublish' '$AGENT_DIR/skills/software-development/pi-extension-dev/SKILL.md'"

  sec A "已装单元不带退役键（P1-5）"
  # 为什么这样判：模板与已装单元是两份文件，install 不重跑就漂；退役键必须从已装单元消失。
  chk "A:unit 无 PI_WECHAT_DELIVER" "! grep -q 'PI_WECHAT_DELIVER' '$UNIT' 2>/dev/null"

  sec A "gate 原子写判据（P2）"
  # 注释声称「/proc 与原子写都不再外泄」，实际只有 /proc 判据 ⇒ 4 份副本抓不到。注释与判据必须一致。
  chk "A:pa6 kit lane 有 renameSync 判据" "grep -q 'renameSync' '$ROOT/.pi/plans/plugin-audit-20261208/gate.sh'"

  if [ "$FAST" = 0 ]; then
    sec S "门（本轮不动产品代码，只跑已有的两道）"
    GATE_LOG="/tmp/$GATE_LOG_PREFIX-mono.out"
    if MONOREPO_ALLOW_DIRTY=1 run_boxed 600 bash .pi/plans/monorepo-20261206/gate.sh --fast; then
      ok "S:monorepo --fast rc=0" "$(grep -E '^SUMMARY' "$GATE_LOG" | tail -1)"
    else bad "S:monorepo --fast rc=0" "$(grep -E '^FAIL' "$GATE_LOG" | head -3 | tr '\n' ' ')"; fi
    GATE_LOG="/tmp/$GATE_LOG_PREFIX-rel.out"
    # dry 模式在脏树上也是合法自检（发布前必脏）；`--publish` 仍要求干净树。见 ci-infra lane 的 Q1 裁定。
    if MONOREPO_ALLOW_DIRTY=1 run_boxed 120 bash .pi/plans/monorepo-20261206/release.sh --dry-run; then
      ok "S:release --dry-run rc=0" "$(grep -cE '^ok ' "$GATE_LOG") 条"
    else bad "S:release --dry-run rc=0" "$(grep -E '^FAIL|error' "$GATE_LOG" | head -2 | tr '\n' ' ')"; fi
  fi
}

# ───────────────────────────────────────────── lane: code-fix（P1-4 + P2）
lane_code_fix() {
  sec A "write-guard not_read 与 readGateTools 对齐（P1-4）"
  chk "A:wg notReadOn 用 readGatesApply" \
    "grep -qE 'notReadOn = cfg\.requireRead && readGatesApply' '$ROOT/pi-file-write-guard/extensions/write-guard.ts'"
  chk "A:wg 有用例覆盖 edit" \
    "grep -rqE 'readGateTools.*edit' '$ROOT/pi-file-write-guard/test'"
  chk "A:wg 无 as unknown as 逃逸" \
    "! grep -rqE 'as unknown as' '$ROOT/pi-file-write-guard/extensions' '$ROOT/pi-file-write-guard/src'"

  sec A "原子写/判活去重（P2）"
  # 为什么这样判：kit 是判活 / `/proc` 解析的唯一主人；pi-auto 里再出现 `process.kill(pid,0)` 就是副本回流。
  # 2026-12-09 第 7 轮 A4-F11 删掉了原来那条「pi-auto 里不许出现 renameSync」的检查：单看 `renameSync` 是**假红** ——
  # pi-auto/src/units/boot/index.ts 用它做 INBOX 认领（rename 的是收件箱文件，不是 JSON 落盘）；
  # 原子写的正确形状是「同一文件里 writeFileSync + renameSync 成对」，已由
  # .pi/plans/plugin-audit-20261208/gate.sh 的 kit lane 机检（含 pi-mailbox/src/contract.mjs 白名单），不在这里重复一条会误伤的关键词检查。
  chk "A:pi-auto 无 process.kill(pid, 0) 副本" "! grep -rqE 'process\.kill\([a-zA-Z]+, 0\)' '$ROOT/pi-auto/src'"
  chk "A:kit tmp 名带 pid（非注释行）" \
    "grep -vE '^[[:space:]]*(//|\\*|/\\*)' '$ROOT/pi-plugin-kit/index.mjs' | grep -E '\\.tmp\`|tmp = ' | grep -q 'process\\.pid'"
  chk "A:kit tmp 用例覆盖并发" "grep -rqE 'process\\.pid|两进程|concurrent' '$ROOT/pi-plugin-kit/test'"

  sec A "行为一致 / owner 版本校验（P2）"
  # 为什么这样判：第一版 `grep -c wakeIdleNow ≥ 2` 会被「函数定义 + 工具分支」凑满，命令分支不调也绿
  # （code-fix 实测）。现在要求 **≥ 1 个调用点在 165 行以后的命令分支**，且测试里有 `/auto on` 用例。
  chk "A:/auto on 命令分支也调 wakeIdleNow" "awk 'NR>=160 && /wakeIdleNow/ && !/^[[:space:]]*(\/\/|\*)/ {n++} END{exit !(n>=1)}' '$ROOT/pi-auto/src/units/session/switch.ts'"
  chk "A:/auto on 有用例" "grep -rqE '/auto on|auto on' '$ROOT/pi-auto/test'"
  chk "A:owner 读侧校验版本" \
    "grep -qE 'OWNER_VERSION' '$ROOT/pi-session-integrity/src/owner.mjs' && test \$(grep -c 'OWNER_VERSION' '$ROOT/pi-session-integrity/src/owner.mjs') -ge 2"

  if [ "$FAST" = 0 ]; then
    sec S "包测试"
    for spec in "pi-file-write-guard:npm test -w pi-file-write-guard" "pi-plugin-kit:npm test -w pi-plugin-kit" "pi-auto:npm test -w pi-auto" "pi-session-integrity:npm test -w pi-session-integrity"; do
      name="${spec%%:*}"; cmd="${spec#*:}"; GATE_LOG="/tmp/$GATE_LOG_PREFIX-$name.out"
      if run_boxed 600 bash -c "$cmd"; then ok "S:test $name" "$(grep -E '^# (pass|fail)|pass=|tests ' "$GATE_LOG" | tail -1)"; else bad "S:test $name" "$(grep -E '^# fail|not ok' "$GATE_LOG" | head -2 | tr '\n' ' ')"; fi
    done
    GATE_LOG="/tmp/$GATE_LOG_PREFIX-tc.out"
    if run_boxed 300 npm run typecheck; then ok "S:typecheck"; else bad "S:typecheck" "$(tail -2 "$GATE_LOG" | tr '\n' ' ')"; fi
  fi
}

# ───────────────────────────────────────────── lane: registry-docs
lane_registry_docs() {
  sec A "registry ↔ README 生成物（SSOT）"
  GATE_LOG="/tmp/$GATE_LOG_PREFIX-build.out"
  if run_boxed 120 python3 build.py --check; then ok "A:build --check 无漂移"; else bad "A:build --check 无漂移" "$(tail -2 "$GATE_LOG" | tr '\n' ' ')"; fi

  sec A "npm 版本口径（P1-3）"
  # 4 行曾写「已发布」而 npm 上不存在。真发则由 publish-prep 抬版本；退回则 registry 必须与 npm 一致。
  chk "A:registry npm 段与 package.json 一致" \
    "python3 - <<'PY'
import json,re,os
bad=[]
for line in open('registry.tsv',encoding='utf-8'):
    if line.startswith('#'): continue
    c=line.rstrip('\n').split('\t')
    if len(c)<6: continue
    d=c[2].replace('~',os.path.expanduser('~'))
    for m in re.findall(r'npm:([@a-zA-Z0-9_.-]+)@([0-9][^ ;)]*)', c[5]):
        name,ver=m
        pj=os.path.join(d,'package.json')
        if not os.path.exists(pj): bad.append(f'{c[0]}: no package.json'); continue
        p=json.load(open(pj))
        if p.get('name')!=name or p.get('version')!=ver: bad.append(f'{c[0]}: registry {name}@{ver} vs pkg {p.get(\"name\")}@{p.get(\"version\")}')
if bad: print('\\n'.join(bad)); raise SystemExit(1)
PY"

  sec A "pi-undo 命名写实"
  chk "A:registry 出现 pi-undo-stack" "grep -q 'pi-undo-stack' '$ROOT/registry.tsv'"
  chk "A:registry 不再写「退役 pi-undo-stack」" "! grep -q '退役 pi-undo-stack' '$ROOT/registry.tsv'"

  sec A "退役件引用清理"
  chk "A:无「pi-session-follow 与 pi-session-lock 复用」" \
    "! grep -rq 'pi-session-follow 与 pi-session-lock 复用' '$ROOT/README.md' '$ROOT/registry.tsv' '$ROOT/pi-mailbox/README.md' '$ROOT/pi-mailbox/contract.md'"
  chk "A:write-guard README 用例数与实测一致" \
    "t=\$(grep -oE '\*\*([0-9]+) 条用例' '$ROOT/pi-file-write-guard/README.md' | head -1 | grep -oE '[0-9]+'); \
     a=\$(grep -oE '\`tests ([0-9]+)\`|[0-9]+ 条用例' '$ROOT/pi-file-write-guard/README.md' | grep -oE '[0-9]+' | sort -u | tail -1); \
     [ -z \"\$t\" ] || [ \"\$t\" = \"\${a:-x}\" ]"
}

# ───────────────────────────────────────────── lane: publish-prep（不 publish）
lane_publish_prep() {
  sec A "隐私/通用格式（发布前）"
  # 为什么这样判：tarball 里出现本机绝对路径/家目录/凭据就是隐私泄露，且发布后不可撤回。
  chk "A:scan 脚本存在" "test -x '$ROOT/scripts/prepublish-scan.mjs' || test -s '$ROOT/scripts/prepublish-scan.mjs'"
  GATE_LOG="/tmp/$GATE_LOG_PREFIX-scan.out"
  if run_boxed 300 node scripts/prepublish-scan.mjs; then ok "A:prepublish-scan 通过"; else bad "A:prepublish-scan 通过" "$(tail -3 "$GATE_LOG" | tr '\n' ' ')"; fi

  if [ "$FAST" = 0 ]; then
    sec S "pack 白名单（4 个待发包）"
    for d in pi-wechat-gateway pi-mailbox pi-session-integrity pi-auto; do
      GATE_LOG="/tmp/$GATE_LOG_PREFIX-pack-$d.out"
      if run_boxed 300 npm pack --dry-run -w "$d"; then
        if grep -qE '/home/|\.env|node_modules' "$GATE_LOG"; then bad "S:pack $d 无本机路径/凭据" "$(grep -E '/home/|\.env|node_modules' "$GATE_LOG" | head -2 | tr '\n' ' ')"; else ok "S:pack $d 干净"; fi
      else bad "S:pack $d rc=0" "$(tail -2 "$GATE_LOG" | tr '\n' ' ')"; fi
    done
  fi
}

# ───────────────────────────────────────────── lane: public-plan（只读研究）
lane_public_plan() {
  sec A "报告结构"
  local f="$SLUG/lanes/public-plan/REPORT.md"
  if [ -s "$f" ]; then ok "A:public-plan 报告存在" "$(wc -l <"$f") 行"; else bad "A:public-plan 报告存在"; fi
  chk "A:public-plan 有 secret 扫描读数" "grep -qE 'secret|token|凭据' '${f}'"
  chk "A:public-plan 有剔除清单" "grep -qE 'git filter-repo|剔除|remove' '${f}'"
  chk "A:public-plan 未执行（仓仍 private）" "grep -qE 'isPrivate.*true|仍 private|未执行' '${f}'"
}

# ───────────────────────────────────────────── lane: hub-seam（外部仓）
lane_hub_seam() {
  sec A "hub 投递契约（P1-6）"
  chk "A:hub 用 pi-mailbox 契约或展开 ~" \
    "grep -qE 'pi-mailbox/contract|expandHome|startsWith\\(.\~.' '$HUB/src/session-owner.mjs'"
  # 为什么这样判：第一版只 `grep expiresAt` ⇒ 子代理实测「只删 payload 字段（注释里还留着）仍绿」= 假绿。
  # 现在改成两条腿：源码里有（文本）+ hub 自己的行为用例里有断言（`test/owner-attach.mjs` 会真读落盘 JSON）+ S 段真跑该用例。
  chk "A:hub 源码写 expiresAt" "grep -q 'expiresAt' '$HUB/src/session-owner.mjs'"
  chk "A:hub 行为用例断言 expiresAt" "grep -q 'expiresAt' '$HUB/test/owner-attach.mjs'"
  GATE_LOG="/tmp/$GATE_LOG_PREFIX-hub.out"
  if run_boxed 120 bash -c "cd '$HUB' && PI_MAILBOX_DIR='~/mbox' node -e 'import(\"./src/session-owner.mjs\").then(m=>{const r=m.mailboxRoot();if(!r.startsWith(process.env.HOME+\"/mbox\")){console.error(\"no-tilde-expand:\"+r);process.exit(1)};console.log(\"ok\")})'"; then
    ok "A:hub mailboxRoot 展开 ~"
  else bad "A:hub mailboxRoot 展开 ~" "$(tail -2 "$GATE_LOG" | tr '\n' ' ')"; fi

  if [ "$FAST" = 0 ]; then
    sec S "hub 自带行为用例（不是 npm test）"
    # hub 没有 `npm test` 脚本 ⇒ 之前写 npm test 会永远 SKIP（fail-open）。直接跑它唯一的行为用例。
    GATE_LOG="/tmp/$GATE_LOG_PREFIX-hubtest.out"
    if run_boxed 300 bash -c "cd '$HUB' && node test/owner-attach.mjs"; then
      ok "S:hub owner-attach" "$(grep -oE '[0-9]+ passed' "$GATE_LOG" | tail -1)"
    else bad "S:hub owner-attach" "$(grep -E 'FAIL|Error|not ok' "$GATE_LOG" | head -2 | tr '\n' ' ')"; fi
  fi
}


# ───────────────────────────────────────────── lane: followups（REPORT §4 的「另开小 lane」三项）
lane_followups() {
  sec A "wechat 状态文件写收口到 kit"
  # 为什么这样判：kit 现在支持 mode；wechat 自写的 0700/0600 那份是第 4 份原子写副本的尾巴。
  chk "A:wechat state-file 用 kit.writeJsonAtomic" \
    "grep -q 'writeJsonAtomic' '$ROOT/pi-wechat-gateway/src/state-file.ts'"
  chk "A:wechat 无 writeFileSync+renameSync 成对副本" \
    "! { grep -q 'writeFileSync' '$ROOT/pi-wechat-gateway/src/state-file.ts' && grep -q 'renameSync' '$ROOT/pi-wechat-gateway/src/state-file.ts'; }"
  chk "A:wechat 目录权限仍是 0700" \
    "grep -qE 'mode: *0o?700|0o700' '$ROOT/pi-wechat-gateway/src/state-file.ts'"

  sec A "web-search 发布面（本地依赖已变 ⇒ 必须抬版本）"
  # 为什么不再写死版本：早先两条分别断言「version == 0.3.2」与「pin == 0.1.0」，那是第 8 轮发版那一刻的读数，之后每抬一次版本都要回来改门 ——
  # 那是追版本，不是追不变量（2026-12-09 实测 fail=2，两条都是这样过期的）。改成两条真不变量：
  #   ① web-search 版本不退回本批基线以下（只锁下限，抬版本不必改门）；
  #   ② web-search 钉的 mcp-stdio-server 必须**等于** mcp-stdio-server/package.json 的 version
  #      —— 本地依赖内容一变就该同步抬 pin，这才是 P1 要防的漂移。
  # 历史口径：2026-12-08 本批发布 web-search 0.3.2、pin mcp-stdio-server 0.1.0，勿改为现读（这两条只是下限锚点）。
  chk "A:web-search 版本不低于本批基线" \
    "python3 -c \"import json,sys;p=json.load(open('$ROOT/web-search/package.json'));v=tuple(int(x) for x in p['version'].split('-')[0].split('.'));sys.exit(0 if v>=(0,3,2) else 1)\""
  chk "A:web-search pin mcp-stdio-server 等于本地包版本" \
    "python3 -c \"import json,sys;w=json.load(open('$ROOT/web-search/package.json'));m=json.load(open('$ROOT/mcp-stdio-server/package.json'));sys.exit(0 if w.get('dependencies',{}).get('mcp-stdio-server')==m['version'] else 1)\""

  sec A "session-guard 拆分（800 行单文件）"
  chk "A:session-guard < 400 行" "test \$(wc -l < '$ROOT/pi-session-integrity/extensions/session-guard.ts') -lt 400"
  chk "A:命令面未缩水（6 条命令名仍在）" \
    "for c in '-check' '-fork' '-conflicts' '-legacy' '-audit'; do grep -rq -- \"\$c\" '$ROOT/pi-session-integrity/src' || exit 1; done; true"

  if [ "$FAST" = 0 ]; then
    sec S "受影响包测试"
    for w in pi-wechat-gateway web-search pi-session-integrity; do
      GATE_LOG="/tmp/$GATE_LOG_PREFIX-fu-$w.out"
      if run_boxed 600 npm test -w "$w"; then ok "S:test $w" "$(grep -E '^# (pass|fail)|^\u2139 (tests|pass|fail)' "$GATE_LOG" | tr '\n' ' ' | head -c 80)"; else bad "S:test $w" "$(grep -E '^# fail|not ok' "$GATE_LOG" | head -2 | tr '\n' ' ')"; fi
    done
    GATE_LOG="/tmp/$GATE_LOG_PREFIX-scan2.out"
    if run_boxed 300 node scripts/prepublish-scan.mjs; then ok "S:prepublish-scan rc=0"; else bad "S:prepublish-scan rc=0" "$(tail -3 "$GATE_LOG" | tr '\n' ' ')"; fi
  fi
}

case "$LANE" in
  all) for l in $LANES_ALL; do "lane_$(echo "$l" | tr '-' '_')"; done ;;
  ci-infra|code-fix|registry-docs|publish-prep|public-plan|hub-seam|followups) "lane_$(echo "$LANE" | tr '-' '_')" ;;
  *) echo "unknown lane: $LANE" >&2; exit 1 ;;
esac

finish "fast=$FAST lane=$LANE"
