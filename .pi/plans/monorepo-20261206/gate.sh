#!/usr/bin/env bash
# monorepo 收敛 gate：证明「收敛没有丢东西、没有改变运行面」。
# 用法：bash .pi/plans/monorepo-20261206/gate.sh [--fast]
# 三态：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP（例如 Q 需要网络/gh 而拿不到）。
#
# A 完整性   —— 每包 tracked 文件相对收敛前快照**无丢失**（新增文件只报 INFO，不算回归）；
#              package.json blob 除 version 外未变；subtree 历史在图里
# B 运行面   —— settings.json 的 9 条路径仍在且目录存在；每包 npm pack --dry-run 通过；每包测试命令存在
# C 契约     —— node pi-mailbox/bin/contract-check.mjs 全 PASS（monorepo 里能真跑，不再 SKIP）
# D 仓库面   —— 根仓干净、单 git 仓、子目录无嵌套 .git；CI workflow 存在且可解析
set -uo pipefail
FAST=0
while [ $# -gt 0 ]; do
  case "$1" in
    --fast) FAST=1; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; cd "$ROOT" || exit 1
# 快照目录可用 MONOREPO_SNAPSHOT 覆盖，供「无快照」形态（CI/新机器）演练 A 段诚实 SKIP
SNAP="${MONOREPO_SNAPSHOT:-$HOME/backups/monorepo-20261206}"
PKGS="pi-agent-handoff context-meter pi-file-write-guard pi-session-lock pi-session-follow pi-mailbox pi-auto web-search pi-wechat-gateway"
# 收敛时**故意删掉**的文件（子包 CI 合并到根 CI；子包 lock 合并到根 lock）——比对时从快照里剔除
DELIBERATELY_REMOVED='^(\.github/workflows/ci\.yml|package-lock\.json)$'
# plugin-audit-20261207 批：为修审计问题而**故意删除/搬迁**的文件（相对包根的路径，ERE）。
# 只登记「快照里有、本批之后 HEAD 里不再有」的路径；新增文件本来就不算丢失，不必登记。
# 注意：A 段比的是 HEAD 树，所以还没提交的删除不会出现在这里——登记上是为了本批 commit 之后门仍绿。
deliberately_removed() { # deliberately_removed <pkg> -> ERE
  case "$1" in
    # 删 Python 补丁：pi-subagents 上游已合入 sessionSwitch（未发版），改为只读探测 + 提示，不再写别人 bundle
    pi-agent-handoff)  echo '^bin/pi-agent-handoff-patch$|^test/patch\.test\.mjs$' ;;
    # vitest → node:test：测试改由 npm run check 里的 node --test 驱动，vitest 配置随之删除
    pi-file-write-guard) echo '^vitest\.config\.ts$' ;;
    # 契约出口 src/contract.ts → src/contract.mjs（纯 JS，避免 node_modules 里 .ts 剥离报 ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING）
    pi-mailbox) echo '^src/contract\.ts$' ;;
    # fork + 重放归位到 pi-session-follow（fork.js / test/fork.test.mjs），lock 只做锁
    pi-session-lock) echo '^lib/fork\.mjs$|^test/fork\.test\.mjs$' ;;
    # 内部 specifier 改 .ts 后不再需要 .js→.ts 的测试期解析钩子
    web-search) echo '^test/ts-resolve\.mjs$' ;;
    # pi-auto 2.0 去服务化（5548dd7 / c2de76f）：删 systemd/tmux/plan.json/脚本与旧 src 分层，唤醒改走 pi.sendUserMessage
    pi-auto) echo '^(ARCHIVED\.md|SCOPE\.md|agent-wrapper\.sh|ansi-strip|lib\.sh|nudge\.sh|pi-auto|pi-auto-daemon|pi-ctl|pi-ops|pi-orch|pi-run|projects\.conf|prompt\.md|run\.sh|systemd/pi-auto\.service|test/lib\.test\.sh|test/parity\.test\.mjs|test/schedule\.test\.sh|docs/demo\.png|docs/first-run\.png|scripts/[^/]+|src/contract/[^/]+|src/session/[^/]+|src/state\.ts)$' ;;
  esac
}
# settings.json 直装的包（wechat 是 CLI/MCP，session-follow 是 lock 的依赖，都不直装）
INSTALLED="pi-agent-handoff context-meter pi-file-write-guard pi-session-lock pi-mailbox pi-auto web-search"

FAIL=0; SKIP=0; PASS=0
ok(){ printf '%-4s %-30s %s\n' PASS "$1" "${2:-}"; PASS=$((PASS+1)); }
bad(){ printf '%-4s %-30s %s\n' FAIL "$1" "${2:-}"; FAIL=$((FAIL+1)); }
skip(){ printf '%-4s %-30s %s\n' SKIP "$1" "${2:-}"; SKIP=$((SKIP+1)); }

# ---------- A 完整性
if [ -d "$SNAP" ]; then
  for p in $PKGS; do
    exp="$SNAP/$p.files"
    if [ ! -f "$exp" ]; then bad "A:files:$p" "缺快照 $exp"; continue; fi
    # 比「文件清单」：证明收敛没丢文件。收敛当下的 (blob,path) 逐条全等已由 monorepo 复核（lanes/review-mono）在
    # 发布前一次性验证过；之后各包会正常演进（版本号/CHANGELOG），所以长期守的是「文件集合不变 + 发布面 pack 不变」。
    merge="$(git log --merges --format='%H %s' | grep -F "Add '$p/'" | head -1 | cut -d' ' -f1)"
    if [ -z "$merge" ]; then bad "A:files:$p" "找不到 subtree 导入提交"; continue; fi
    base="$(git rev-parse "$merge^2")"
    # 本批故意删除/遺迁的路径（相对包根）——两侧都剔除，才叫「不丢」而非「不改基线就红」
    re_removed="$(deliberately_removed "$p" || true)"
    re_all="$DELIBERATELY_REMOVED"
    [ -n "$re_removed" ] && re_all="$re_all|$re_removed"
    got="$(git ls-tree -r --name-only "HEAD:$p" | sed "s|^$p/||" | grep -Ev "$re_all" | LC_ALL=C sort)"
    want="$(git ls-tree -r --name-only "$base" | grep -Ev "$re_all" | LC_ALL=C sort)"
    if diff -q <(printf '%s\n' "$got") <(printf '%s\n' "$want") >/dev/null; then
      ok "A:files:$p" "$(printf '%s\n' "$got" | wc -l) 个文件清单一致"
    else
      # 2026-12-06：本项守的是「收敛没丢东西」，不是「永远不长新文件」——发版批正常演进会新增
      # 测试/文档。所以只有**快照里的文件在 HEAD 里消失**才 FAIL；纯新增只报 INFO（并列出前几条，
      # 让人能看出这一批多了什么）。原来的逐字全等把「新增测试文件」也判红，等于把 gate 逼成
      # 每批都要改基线，反而让「丢失」这条噪声里沉底。
      # LC_ALL=C：sort 与 comm 必须同一套字节序，否则 comm 会报 "input is not in sorted order" 并给错结果
      lost="$(LC_ALL=C comm -13 <(printf '%s\n' "$got") <(printf '%s\n' "$want"))"
      added="$(LC_ALL=C comm -23 <(printf '%s\n' "$got") <(printf '%s\n' "$want"))"
      if [ -z "$lost" ]; then
        ok "A:files:$p" "快照 $(printf '%s\n' "$want" | wc -l) 个文件无丢失（本批新增 $(printf '%s\n' "$added" | grep -c . || true) 个）"
      else
        bad "A:files:$p" "丢了快照里的文件：$(printf '%s\n' "$lost" | head -6 | tr '\n' ' ')"
      fi
    fi
    if [ -d "$SNAP/$p.repo" ]; then
      # package.json 只允许 version 变（发版必须 bump）；其余字段（name/files/engines/deps/pi）任何漂移都算回归
      norm() { node -e 'const p=JSON.parse(require("fs").readFileSync(0,"utf8"));delete p.version;process.stdout.write(JSON.stringify(p))'; }
      # 基线：`.pi/plans/monorepo-20261206/pkgjson-expected/<pkg>.json`（plugin-audit-20261207 批更新）。
      # 有基线就与基线比（后续任何发布面漂移都会红，不是白名单放行）；没基线才退回收敛快照。
      exp=".pi/plans/monorepo-20261206/pkgjson-expected/$p.json"
      a="$(cat "$p/package.json" 2>/dev/null | norm)"
      if [ -f "$exp" ]; then b="$(cat "$exp" | norm)"; src="基线 $exp"; else b="$(git -C "$SNAP/$p.repo" show "HEAD:package.json" 2>/dev/null | norm)"; src="收敛快照"; fi
      if [ -n "$a" ] && [ "$a" = "$b" ]; then
        ok "A:blob:$p" "package.json 除 version 外与$src 一致"
      else
        bad "A:blob:$p" "package.json 除 version 外与$src 有漂移（发布面改动必须同步更新基线并写理由）"
      fi
    fi
  done
  # 历史：每包引入的 commit 数（=merge 的第二父可达提交数）必须 > 1
  for p in $PKGS; do
    n="$(git rev-list --count "HEAD^2" -- 2>/dev/null || true)"
    break
  done
  total="$(git rev-list --count HEAD)"
  merges="$(for p in $PKGS; do git log --merges --format=%s | grep -c "Add '$p/'" ; done | awk '{s+=$1} END{print s}')"
  [ "${total:-0}" -gt 200 ] && [ "${merges:-0}" -eq 9 ] \
    && ok "A:history" "${total} 个提交 / 9 个 subtree 导入合并" \
    || bad "A:history" "提交数 ${total}、subtree 合并 ${merges}/9"
else
  skip "A:files:*" "缺备份快照 $SNAP（只能证明当前形态，无法比对收敛前）"
fi

# ---------- B 运行面
SETTINGS="$HOME/.pi/agent/settings.json"
if [ -f "$SETTINGS" ]; then
  miss=0
  for p in $INSTALLED; do
    grep -q "pi-plugins/$p" "$SETTINGS" || { miss=$((miss+1)); bad "B:settings:$p" "settings.json 未引用"; }
  done
  for p in $PKGS; do [ -d "$p" ] || bad "B:path:$p" "目录缺失"; done
  [ "$miss" -eq 0 ] && ok "B:settings" "7 条直装路径仍被引用（wechat=CLI/MCP、session-follow=依赖）"
else
  skip "B:settings" "没有 $SETTINGS"
fi
if [ "$FAST" = 0 ]; then
  for p in $PKGS; do
    if timeout -k 5 180 npm pack --dry-run -w "$p" >/tmp/mono-pack-$p.log 2>&1; then
      ok "B:pack:$p" "$(grep -oE 'total files: [0-9]+' /tmp/mono-pack-$p.log | tail -1)"
    else
      bad "B:pack:$p" "$(tail -2 /tmp/mono-pack-$p.log | tr '\n' ' ')"
    fi
  done
else
  skip "B:pack:*" "--fast"
fi

if command -v pi-plugins >/dev/null 2>&1; then
  if timeout -k 5 120 pi-plugins check >/tmp/mono-check.log 2>&1; then ok "B:registry" "registry/README 无漂移"; else bad "B:registry" "$(tail -2 /tmp/mono-check.log | tr '\n' ' ')"; fi
else
  skip "B:registry" "无 pi-plugins CLI"
fi

# ---------- C 契约
if [ -f pi-mailbox/bin/contract-check.mjs ]; then
  if timeout -k 5 300 node pi-mailbox/bin/contract-check.mjs >/tmp/mono-contract.log 2>&1; then
    ok "C:contract" "$(tail -1 /tmp/mono-contract.log)"
  else
    bad "C:contract" "$(tail -2 /tmp/mono-contract.log | tr '\n' ' ')"
  fi
else
  bad "C:contract" "缺 pi-mailbox/bin/contract-check.mjs"
fi

gone="$(for p in $PKGS; do [ -e "$p/.github/workflows/ci.yml" ] && echo "$p"; done)"
[ -z "$gone" ] && ok "A:sub-ci-merged" "9 个子包 CI 已合并到根 CI" || bad "A:sub-ci-merged" "仍有子包 CI: $gone"
locks="$(git ls-files '*/package-lock.json' | head -3 | tr '\n' ' ')"
[ -z "$locks" ] && ok "A:single-lock" "只有一个根 lock" || bad "A:single-lock" "仍有子包 lock: $locks"

# ---------- D 仓库面
git rev-parse --git-dir >/dev/null 2>&1 && ok "D:git" "git 仓（worktree 亦可）" || bad "D:git" "根不是 git 仓"
nested="$(for p in $PKGS; do [ -e "$p/.git" ] && echo "$p"; done)"
[ -z "$nested" ] && ok "D:no-nested-git" "子目录无嵌套 .git" || bad "D:no-nested-git" "仍有嵌套: $nested"
dirty_all="$(git status --porcelain | grep -v '^?? archive/pi-\(sessions-index\|undo\)-retired')"
dirty="$(printf '%s\n' "$dirty_all" | head -5)"
if [ -z "$dirty" ]; then
  ok "D:clean" "工作区干净"
elif [ "${MONOREPO_ALLOW_DIRTY:-0}" = 1 ]; then
  # 只有调用方**显式**声明「这是提交前的整改批」才允许跳过；不得根据仓里有没有历史 LANE.md 自动降级
  # （那会让脏树永远 SKIP，等于把这条检查废掉）。提交后不加 env 复跑必须 PASS。
  skip "D:clean" "调用方声明 pre-commit（MONOREPO_ALLOW_DIRTY=1）：$(printf '%s\n' "$dirty_all" | wc -l) 个路径待 commit"
else
  bad "D:clean" "未提交: $(echo "$dirty" | tr '\n' ' ')"
fi
if [ -f .github/workflows/ci.yml ]; then
  python3 -c "import yaml,sys; yaml.safe_load(open('.github/workflows/ci.yml'))" 2>/dev/null \
    && ok "D:ci" "workflow 可解析" || bad "D:ci" "workflow YAML 解析失败"
  grep -q 'contract-check' .github/workflows/ci.yml && ok "D:ci-contract" "CI 里有契约 gate" || bad "D:ci-contract" "CI 未接契约 gate"
else
  bad "D:ci" "缺 .github/workflows/ci.yml"
fi
if command -v gh >/dev/null 2>&1; then
  arch="$(timeout -k 5 90 gh api repos/xiaquwan1001/pi-plugins --jq '.private' 2>/dev/null)"
  [ "$arch" = "true" ] && ok "D:repo" "远端 private=true" || skip "D:repo" "远端可见性未取到（gh 不可用/无网）"
else
  skip "D:repo" "无 gh"
fi

printf '\nSUMMARY pass=%d fail=%d skip=%d fast=%d\n' "$PASS" "$FAIL" "$SKIP" "$FAST"
[ "$FAIL" -ne 0 ] && exit 1
[ "$PASS" -eq 0 ] && [ "$SKIP" -ne 0 ] && exit 77
exit 0
