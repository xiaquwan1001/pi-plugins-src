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
# 共用断言原语（ok/bad/skip/pack/contract/run_boxed/settings_wired/finish）；本批只留 A–D 的专属断言。
# 标签宽度 30、日志前缀 mono、timeout -k 5 —— 都是本批 gate 的历史口径，改 lib 里的默认值！
GATE_LABEL_WIDTH=30 GATE_LOG_PREFIX=mono GATE_KILL_AFTER=5
source "$ROOT/scripts/gate-lib.sh"
# 快照目录可用 MONOREPO_SNAPSHOT 覆盖，供「无快照」形态（CI/新机器）演练 A 段诚实 SKIP
SNAP="${MONOREPO_SNAPSHOT:-$HOME/backups/monorepo-20261206}"
# 当前工作树里的包（A 段比对 / B 段路径 / pack / 子包 CI 都按它跑）。
PKGS="pi-agent-handoff context-meter pi-file-write-guard pi-mailbox pi-auto web-search pi-wechat-gateway"
# 12-07 整体退役的两个 session 插件（session-lock / session-follow：目录已 rm，锁与 fork 职责并入
# pi-session-integrity）。它们不再进 PKGS —— 否则 B:path / B:pack 每轮必红，人就开始不信退出码。
# 备份快照与历史提交仍在，A 段按「整包 deliberately_removed」处理（见下面的 RETIRED_PKGS）：只报 SKIP 不报丢失。
#
# **显式常量名单，不再由「快照有 .files 且工作树没目录」动态推导**：那种推导下误删任一遍绿包也会变成 SKIP
# 而不是 FAIL（fail-open）。名单外的包在工作树里缺目录 ⇒ A:gone 判红（2026-12-08 复核 P2-c）。
RETIRED_PKGS="pi-session-lock pi-session-follow"
retired_pkgs() { # -> 退役包名（常量名单；再退役一个包就在这里加一行并写理由，不许改回动态推导）
  echo "$RETIRED_PKGS"
}
is_retired() { case " $RETIRED_PKGS " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
# 收敛时**故意删掉**的文件（子包 CI 合并到根 CI；子包 lock 合并到根 lock）——比对时从快照里剔除
DELIBERATELY_REMOVED='^(\.github/workflows/ci\.yml|package-lock\.json)$'
# plugin-audit-20261207 批：为修审计问题而**故意删除/搬迁**的文件（相对包根，ERE）。只登记「快照里有、本批
# 之后 HEAD 里不再有」的路径（新增文件本就不算丢失）。A 段比 HEAD 树，未提交的删除暂不出现——登记是为了 commit 后门仍绿。
deliberately_removed() { # deliberately_removed <pkg> -> ERE
  case "$1" in
    # 删 Python 补丁：pi-subagents 上游已合入 sessionSwitch（未发版），改为只读探测 + 提示，不再写别人 bundle
    pi-agent-handoff)  echo '^bin/pi-agent-handoff-patch$|^test/patch\.test\.mjs$' ;;
    # vitest → node:test：测试改由 npm run check 里的 node --test 驱动，vitest 配置随之删除
    # .gitlab-ci.yml：第 8 轮 A1-07 删除 —— 它只跑过一次的 USTC runner 专用入口（写死 $HOME/.local/share/pi-node），
    # 同一 job 已由根 CI 的 packages matrix 覆盖（`{ pkg: pi-file-write-guard, cmd: check }`），仓内无其它引用。
    pi-file-write-guard) echo '^vitest\.config\.ts$|^\.gitlab-ci\.yml$' ;;
    # 契约出口 src/contract.ts → src/contract.mjs（纯 JS，避免 node_modules 里 .ts 剥离报 ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING）
    pi-mailbox) echo '^src/contract\.ts$' ;;
    # wechat 0.5.0 删掉 mailbox 投递模式：src/mailbox.ts 整文件删除（入站只剩 inbox-queue 一条落点，
    # 见其 CHANGELOG `## Unreleased`）——比对时两侧剔除，否则这条永远红。
    pi-wechat-gateway) echo '^src/mailbox\.ts$' ;;
    # 内部 specifier 改 .ts 后不再需要 .js→.ts 的测试期解析钩子
    web-search) echo '^test/ts-resolve\.mjs$' ;;
    # pi-auto 2.0 去服务化（5548dd7 / c2de76f）：删 systemd/tmux/plan.json/脚本与旧 src 分层，唤醒改走 pi.sendUserMessage
    pi-auto) echo '^(ARCHIVED\.md|SCOPE\.md|agent-wrapper\.sh|ansi-strip|lib\.sh|nudge\.sh|pi-auto|pi-auto-daemon|pi-ctl|pi-ops|pi-orch|pi-run|projects\.conf|prompt\.md|run\.sh|systemd/pi-auto\.service|test/lib\.test\.sh|test/parity\.test\.mjs|test/schedule\.test\.sh|docs/demo\.png|docs/first-run\.png|scripts/[^/]+|src/contract/[^/]+|src/session/[^/]+|src/state\.ts)$' ;;
  esac
}
# settings.json 直装的包 = registry.tsv 里 install 列带 `settings.json:` 段的那些行（第 3 列物理路径的 basename）。
# 2026-12-09（第 7 轮 A4-F5）：原来写死 6 个名字，每加一个直装包就得改门 —— 门因此变成第二份真相
# （reload-queue / pi-undo / session-integrity 直装后这里仍是 6）。现读 registry，条数与名字都由数据决定。
INSTALLED="$(awk -F'\t' '!/^#/ && NF>=6 && $6 ~ /settings\.json:/ {n=split($3, a, "/"); print a[n]}' registry.tsv | tr '\n' ' ')"

# ---------- A 完整性
if [ -d "$SNAP" ]; then
  # 退役包：只证明「知道少了什么」，不假装清单一致（明细见 RETIRED_PKGS 的注释）
  for r in $(retired_pkgs); do
    skip "A:files:$r" "整包已退役（目录删除）：快照仅留作历史"
    skip "A:blob:$r"  "整包已退役（目录删除）：package.json 基线仅留作历史"
  done
  # 名单外的包缺目录 = 真回归（FAIL）。快照是「收敛前有哪些包」的唯一清单，别让下一次误删变 SKIP。
  gone=""
  for f in "$SNAP"/*.files; do
    r="$(basename "$f" .files)"
    [ -d "$r" ] || is_retired "$r" || gone="$gone $r"
  done
  [ -z "$gone" ] && ok "A:gone" "快照里的包都在工作树（除显式退役的 $(echo $RETIRED_PKGS | wc -w) 个）" \
    || bad "A:gone" "整包目录缺失但不在退役名单:$gone"
  for p in $PKGS; do
    [ -f "$SNAP/$p.files" ] || { bad "A:files:$p" "缺快照 $SNAP/$p.files"; continue; }
    # 比「文件清单」：证明收敛没丢文件（收敛当下 (blob,path) 逐条全等已由发布前复核一次性验证；之后各包正常演进）。
    base="$(git rev-parse "$(git log --merges --format='%H %s' | grep -F "Add '$p/'" | head -1 | cut -d' ' -f1)^2" 2>/dev/null)" \
      || { bad "A:files:$p" "找不到 subtree 导入提交"; continue; }
    # 本批故意删除/搬迁的路径（相对包根）——两侧都剔除，才叫「不丢」而非「不改基线就红」
    re_removed="$(deliberately_removed "$p" || true)"; re_all="$DELIBERATELY_REMOVED"
    [ -n "$re_removed" ] && re_all="$re_all|$re_removed"
    got="$(git ls-tree -r --name-only "HEAD:$p" | sed "s|^$p/||" | grep -Ev "$re_all" | LC_ALL=C sort)"
    want="$(git ls-tree -r --name-only "$base" | grep -Ev "$re_all" | LC_ALL=C sort)"
    if diff -q <(printf '%s\n' "$got") <(printf '%s\n' "$want") >/dev/null; then
      ok "A:files:$p" "$(printf '%s\n' "$got" | wc -l) 个文件清单一致"
    else
      # 只有**快照里的文件在 HEAD 里消失**才 FAIL，纯新增只报 INFO（否则发版批每批都得改基线，把「丢失」埋进噪声）。
      # LC_ALL=C：sort 与 comm 同一字节序，否则 comm 报 "not in sorted order" 并给错结果。
      lost="$(LC_ALL=C comm -13 <(printf '%s\n' "$got") <(printf '%s\n' "$want"))"
      added="$(LC_ALL=C comm -23 <(printf '%s\n' "$got") <(printf '%s\n' "$want"))"
      if [ -z "$lost" ]; then
        ok "A:files:$p" "快照 $(printf '%s\n' "$want" | wc -l) 个文件无丢失（本批新增 $(printf '%s\n' "$added" | grep -c . || true) 个）"
      else
        bad "A:files:$p" "丢了快照里的文件：$(printf '%s\n' "$lost" | head -6 | tr '\n' ' ')"
      fi
    fi
    if [ -d "$SNAP/$p.repo" ]; then
      # package.json 只允许 version 变（发版必须 bump）；其余字段（name/files/engines/deps/pi）任何漂移都算回归。
      # 基线：`.pi/plans/monorepo-20261206/pkgjson-expected/<pkg>.json`（有基线就与基线比，没基线才退回收敛快照）。
      norm() { node -e 'const p=JSON.parse(require("fs").readFileSync(0,"utf8"));delete p.version;process.stdout.write(JSON.stringify(p))'; }
      exp=".pi/plans/monorepo-20261206/pkgjson-expected/$p.json"; a="$(cat "$p/package.json" 2>/dev/null | norm)"
      if [ -f "$exp" ]; then b="$(cat "$exp" | norm)"; src="基线 $exp"; else b="$(git -C "$SNAP/$p.repo" show "HEAD:package.json" 2>/dev/null | norm)"; src="收敛快照"; fi
      if [ -n "$a" ] && [ "$a" = "$b" ]; then ok "A:blob:$p" "package.json 除 version 外与$src 一致"
      else bad "A:blob:$p" "package.json 除 version 外与$src 有漂移（发布面改动必须同步更新基线并写理由）"; fi
    fi
  done
  # 历史：提交总数 > 200 且 9 个包的 subtree 导入合并都在
  total="$(git rev-list --count HEAD)"
  # 9 = 收敛当天 subtree 导入的包数（含已退役的两个：历史不许改写，所以数提交图里的导入合并，不数当前 PKGS）
  merges="$(git log --merges --format=%s | grep -cE "^Add '[^/]+/' from commit" || true)"
  [ "${total:-0}" -gt 200 ] && [ "${merges:-0}" -eq 9 ] \
    && ok "A:history" "${total} 个提交 / 9 个 subtree 导入合并" \
    || bad "A:history" "提交数 ${total}、subtree 合并 ${merges}/9"
else
  skip "A:files:*" "缺备份快照 $SNAP（只能证明当前形态，无法比对收敛前）"
fi

# ---------- B 运行面
if [ -f "$GATE_SETTINGS" ]; then
  miss=0; inst_n=0
  for p in $INSTALLED; do
    inst_n=$((inst_n + 1))
    settings_wired "pi-plugins/$p" || { miss=$((miss+1)); bad "B:settings:$p" "settings.json 未引用"; }
  done
  for p in $PKGS; do [ -d "$p" ] || bad "B:path:$p" "目录缺失"; done
  if [ "$inst_n" -eq 0 ]; then bad "B:settings" "registry.tsv 未解析出任何 settings.json 段（第 6 列）"
  elif [ "$miss" -eq 0 ]; then ok "B:settings" "$inst_n 条直装路径仍被引用（现读 registry.tsv 的 settings.json 段；wechat 是 CLI/MCP，不直装）"
  fi
else
  skip "B:settings" "没有 $GATE_SETTINGS"
fi
GATE_ID_PREFIX='B:'
if [ "$FAST" = 0 ]; then for p in $PKGS; do pack "$p"; done; else skip "B:pack:*" "--fast"; fi

# B:registry：CLI 存在但**指向别处 checkout** 时判 SKIP（不是 FAIL）。
# 为什么：修 bin/pi-plugins 前它把 ROOT 硬写成 $HOME/pi-plugins，任何「CLI 已装、checkout 在别处」的机器
# 都会抛 FileNotFoundError → 假红，并顺着 plugin-audit-20261208 的 A:mono:fast 传染 CI 那条 lane（第 8 轮 A2-05）。
if ! command -v pi-plugins >/dev/null 2>&1; then
  skip "B:registry" "无 pi-plugins CLI"
else
  # CLI 的 ROOT = 它自己所在 `bin/` 的上一级（与 bin/pi-plugins 的新推导同式）
  cli="$(command -v pi-plugins)"; cli_real="$(readlink -f "$cli" 2>/dev/null || echo "$cli")"
  cli_root="$(cd "$(dirname "$cli_real")/.." 2>/dev/null && pwd)"
  reg_log="${TMPDIR:-/tmp}/$GATE_LOG_PREFIX-registry-$$.log"
  if [ "$cli_real" != "$(readlink -f "$ROOT/bin/pi-plugins" 2>/dev/null)" ] || [ ! -f "$cli_root/bin/pi-plugins" ]; then
    skip "B:registry" "pi-plugins CLI 指向别处（$cli_real → ${cli_root:-?}，本 checkout $ROOT）"
  else
    GATE_LOG="$reg_log" run_boxed 120 pi-plugins check; reg_rc=$?
    case "$reg_rc" in
      0) ok "B:registry" "registry/README 无漂移" ;;
      # build.py --check 在本机外 checkout（缺 settings.json）诚实 SKIP（rc=77）⇒ 本门也记 SKIP
      77) skip "B:registry" "$(tail -1 "$reg_log")" ;;
      *) if grep -qE 'FileNotFoundError|No such file' "$reg_log"; then
           skip "B:registry" "CLI 读不到自己 checkout 的 registry.tsv（指向别处）"
         else bad "B:registry" "$(tail -2 "$reg_log" | tr '\n' ' ')"; fi ;;
    esac
  fi
fi

# ---------- C 契约
GATE_ID_PREFIX='C:'
contract
gone="$(for p in $PKGS; do [ -e "$p/.github/workflows/ci.yml" ] && echo "$p"; done)"
[ -z "$gone" ] && ok "A:sub-ci-merged" "9 个子包 CI 已合并到根 CI" || bad "A:sub-ci-merged" "仍有子包 CI: $gone"
locks="$(git ls-files '*/package-lock.json' | head -3 | tr '\n' ' ')"
[ -z "$locks" ] && ok "A:single-lock" "只有一个根 lock" || bad "A:single-lock" "仍有子包 lock: $locks"

# ---------- D 仓库面
git rev-parse --git-dir >/dev/null 2>&1 && ok "D:git" "根是 git 仓（worktree 亦可）" || bad "D:git" "根不是 git 仓"
nested="$(for p in $PKGS; do [ -e "$p/.git" ] && echo "$p"; done)"
[ -z "$nested" ] && ok "D:no-nested-git" "子目录无嵌套 .git" || bad "D:no-nested-git" "仍有嵌套: $nested"
dirty_all="$(git status --porcelain | grep -v '^?? archive/pi-\(sessions-index\|undo\)-retired')"
if [ -z "$dirty_all" ]; then ok "D:clean" "工作区干净"
elif [ "${MONOREPO_ALLOW_DIRTY:-0}" = 1 ]; then
  # 只有调用方**显式**声明「这是提交前的整改批」才允许跳过（不得按仓里有无历史 LANE.md 自动降级——那会让脏树
  # 永远 SKIP，等于废掉这条检查）。提交后不加 env 复跑必须 PASS。
  skip "D:clean" "调用方声明 pre-commit（MONOREPO_ALLOW_DIRTY=1）：$(printf '%s\n' "$dirty_all" | wc -l) 个路径待 commit"
else
  bad "D:clean" "未提交: $(printf '%s\n' "$dirty_all" | head -5 | tr '\n' ' ')"
fi
if [ -f .github/workflows/ci.yml ]; then
  python3 -c "import yaml,sys; yaml.safe_load(open('.github/workflows/ci.yml'))" 2>/dev/null && ok "D:ci" "workflow 可解析" || bad "D:ci" "workflow YAML 解析失败"
  grep -q 'contract-check' .github/workflows/ci.yml && ok "D:ci-contract" "CI 里有契约 gate" || bad "D:ci-contract" "CI 未接契约 gate"
else
  bad "D:ci" "缺 .github/workflows/ci.yml"
fi
if command -v gh >/dev/null 2>&1; then
  run_boxed 90 gh api repos/xiaquwan1001/pi-plugins --jq '.private'; arch="$(cat "$GATE_LOG")"
  [ "$arch" = "true" ] && ok "D:repo" "远端 private=true" || skip "D:repo" "远端可见性未取到（gh 不可用/无网）"
else
  skip "D:repo" "无 gh"
fi

finish "fast=$FAST"
