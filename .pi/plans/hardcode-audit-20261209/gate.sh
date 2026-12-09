#!/usr/bin/env bash
# 第 8 轮（硬编码 / 本机数据 查漏补缺）整改门。
#
# 用法：bash .pi/plans/hardcode-audit-20261209/gate.sh [--lane all|audit|all --fast]
# 三态退出码（scripts/gate-lib.sh finish）：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。
#
# 口径：本门只判**可机检的不变量**，判断「哪些是本机数据」的分类与裁定在 PLAN.md / REPORT.md。
#   - A 段：与机器无关的静态不变量（发布面扫描、快照闸门、包目录无家目录字面量、门在外来 HOME 下不假红）。
#   - S 段：扫描器阴性控制（注入坏值 ⇒ 必须红），证明判据不是永远绿。
# --fast 只跑 A 段（跳过需要真导快照/逐包测试的步子）。
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; cd "$ROOT" || exit 1
GATE_LABEL_WIDTH=44 GATE_LOG_PREFIX=hardcode GATE_KILL_AFTER=10
source "$ROOT/scripts/gate-lib.sh"

FAST=0
for a in "$@"; do
  case "$a" in
    --fast) FAST=1 ;;
    --lane) ;;
    all|audit) ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown arg: $a" >&2; exit 1 ;;
  esac
done

PKGS="$(node -e 'process.stdout.write((require("./package.json").workspaces||[]).join(" "))' 2>/dev/null)"
[ -n "$PKGS" ] || PKGS="pi-agent-handoff context-meter pi-file-write-guard pi-session-integrity pi-mailbox pi-auto pi-undo web-search pi-wechat-gateway pi-reload-queue pi-plugin-kit mcp-stdio-server"

# 测试 fixture 里合法的占位家目录（不是本机数据）：/home/me、/home/u、/home/<you>、<home>
FIXTURE_ALLOW='/home/(me|u|user|you|alice|bob)(/|"|$)'

# ───────────────────────────── A：静态不变量 ─────────────────────────────
sec A "发布面 / 快照 / 包目录字面量"

# ① 现有发布面扫描（tarball 清单 × 12 workspace）必须 0 block
GATE_LOG="/tmp/$GATE_LOG_PREFIX-scan.out"
if run_boxed 300 node scripts/prepublish-scan.mjs; then
  ok "A:scan" "$(grep -oE 'block=[0-9]+|advisory=[0-9]+' "$GATE_LOG" | tr '\n' ' ')"
else
  bad "A:scan" "$(grep -E '^SUMMARY' "$GATE_LOG" | tail -1)"
fi

# ② 12 个包目录（源码+docs+package.json）不得出现真实家目录 / 真实邮箱 / 手机号 / LAN IP。
#    判据必须自证扫描面非空（A2-01）：目录缺失或一个文件都没扫到 ⇒ SKIP/FAIL，绝不静默 PASS。
SCANNED=0
for d in $PKGS; do
  [ -d "$d" ] && SCANNED=$((SCANNED + $(find "$d" -type f \( -name '*.ts' -o -name '*.mts' -o -name '*.mjs' -o -name '*.js' \
    -o -name '*.md' -o -name '*.json' -o -name '*.sh' -o -name '*.service' \) 2>/dev/null | wc -l)))
done
literal_hits(){
  local d
  for d in $PKGS; do
    [ -d "$d" ] || { echo "pkg-missing $d"; continue; }
    grep -rInE '/home/[A-Za-z0-9._-]+|/Users/[A-Za-z0-9._-]+' "$d" \
      --include='*.ts' --include='*.mts' --include='*.mjs' --include='*.js' \
      --include='*.md' --include='*.json' --include='*.sh' --include='*.service' 2>/dev/null \
      | grep -vE "$FIXTURE_ALLOW" \
      | grep -vE "$d/[^:]*test/" | sed "s#^#pkg-literal #"
  done
}
hits="$(literal_hits)"
if [ "$SCANNED" -lt 50 ]; then
  bad "A:no-home-literal" "扫描面只有 $SCANNED 个文件（<50）⇒ 判据没真正跑"
elif [ -z "$hits" ]; then ok "A:no-home-literal" "扫 $SCANNED 个文件，无家目录字面量（测试 fixture 白名单除外）"
else bad "A:no-home-literal" "$(printf '%s\n' "$hits" | head -3 | tr '\n' ' ')"; fi

lan_hits="$(git ls-files | grep -E "^($(echo $PKGS | tr ' ' '|'))/" \
  | xargs grep -InE '\b(192\.168|10\.[0-9]+\.[0-9]+|172\.(1[6-9]|2[0-9]|3[01]))\.[0-9]+\.[0-9]+\.[0-9]+' 2>/dev/null \
  | grep -vE "$FIXTURE_ALLOW" | head -5)"
git_file_count="$(git ls-files | grep -cE "^($(echo $PKGS | tr ' ' '|'))/")"
if [ "$git_file_count" -lt 50 ]; then bad "A:no-lan-ip" "包目录只枚举到 $git_file_count 个跟踪文件 ⇒ 判据没真正跑"
elif [ -z "$lan_hits" ]; then ok "A:no-lan-ip" "$git_file_count 个跟踪文件无私网地址"
else bad "A:no-lan-ip" "$(printf '%s\n' "$lan_hits" | head -2 | tr '\n' ' ')"; fi

# ③ 门禁在外来 HOME（无 ~/.pi/agent/settings.json、无 registry 之外的私有件）下不得 FAIL：只许过 / 诚实 SKIP。
#    这是第 7 轮 CI 那类「本机路径导致 15 条假红」的回归判据。
FAKE_HOME="$(mktemp -d "${TMPDIR:-/tmp}/hardcode-home-XXXXXX")"
GATE_LOG="/tmp/$GATE_LOG_PREFIX-foreign.out"
HOME="$FAKE_HOME" run_boxed 240 bash scripts/check-release-face.sh --offline
rc=$?
case "$rc" in
  0) ok "A:foreign-home" "外来 HOME 下离线门 $(grep -cE '^PASS' "$GATE_LOG") pass / 0 fail" ;;
  77) skip "A:foreign-home" "外来 HOME 下只有诚实 SKIP（rc=77）" ;;
  *) bad "A:foreign-home" "rc=$rc $(grep -E '^FAIL' "$GATE_LOG" | head -2 | tr '\n' ' ')" ;;
esac
rm -rf "$FAKE_HOME"

# ④ 门禁/工具/取证脚本不得把本机家目录写死成默认值（A2-07 的宽口径：不只 /home/<u>/pi-plugins）。
#    允许 fixture 占位符；scripts/ 里只允许「规则表」在未跟踪的 private-patterns.local.mjs 中持有字面量。
GATE_LOG="/tmp/$GATE_LOG_PREFIX-plans.out"
if grep -rInE '/home/(?!me|u|user|you|alice|bob)[A-Za-z0-9._-]+' .pi/plans --include='*.sh' 2>/dev/null \
   | grep -vE "$FIXTURE_ALLOW" >"$GATE_LOG"; then
  bad "A:gate-no-host-literal" "$(head -2 "$GATE_LOG" | tr '\n' ' ')"
else ok "A:gate-no-host-literal" "计划门无 /home/<user> 字面量"; fi

# ④b 已跟踪的 scripts/ 不得含真实用户名/私活项目名（私有字面量只许放未跟踪的 *.local.mjs）
GATE_LOG="/tmp/$GATE_LOG_PREFIX-scripts.out"
# 规则表与自测样本本身就是「模式串」的自指文件（它们含 /home/<name> 的**正则形态**），与扫描器的
# SELF_ALLOW_FILES 同口径放行；private-patterns.local.mjs 未跟踪，本就不在 ls-files 里。
if git ls-files scripts | grep -vE '^(scripts/private-patterns\.mjs|scripts/private-patterns\.local\.example\.mjs|scripts/prepublish-scan\.mjs)$' \
   | xargs grep -InE '(/home/[A-Za-z0-9._-]+|xuqianhui|pi-hub-suite)' 2>/dev/null \
   | grep -vE "$FIXTURE_ALLOW" | grep -vE '^scripts/private-patterns\.mjs:' >"$GATE_LOG"; then
  bad "A:scripts-no-private" "$(head -2 "$GATE_LOG" | tr '\n' ' ')"
else ok "A:scripts-no-private" "scripts/ 无本机用户/私活项目字面量"; fi

if [ "$FAST" = 1 ]; then
  finish "fast=1 lane=A"
fi

# ⑤ 端到端：真跑一次公开快照导出，其内置隐私扫描闸门必须 rc=0（覆盖 H1/H2/H4）。
#    导出走 `git archive HEAD` ⇒ 工作树脏时它证明的是 HEAD 而不是本轮改动，必须诚实 SKIP
#    （否则「改完还没提交」会变成假绿，反过来也会把已提交的修复判成红）。
OUT="$(mktemp -d "${TMPDIR:-/tmp}/hardcode-snapshot-XXXXXX")/out"
if ! git diff --quiet || ! git diff --cached --quiet; then
  skip "A:snapshot" "工作树有未提交改动（导出基于 HEAD，不反映本轮改动）⇒ 提交后再跑"
elif run_boxed 420 bash scripts/export-public-snapshot.sh "$OUT"; then
  ok "A:snapshot" "$(grep -E '^OK' "$GATE_LOG" | tail -1)"
else
  bad "A:snapshot" "$(grep -E '^(HIT|FAIL)' "$GATE_LOG" | head -3 | tr '\n' ' ')"
fi

# ⑤a 工作树版发布面扫描：不依赖 commit，直接扫「去掉内部件后的工作树副本」。
#     根 README.md 与 ci.yml 排除：导出脚本会重写它们（README 重生成、ci.yml 删内部 step），
#     扫原稿只会得到「未重写形态」的假红；它们的最终形态由 A:snapshot 在干净提交后判。
#    这是本批最常用的一条（改完立刻能判），集合与快照第 2 步的 rm 名单一致。
WT="$(mktemp -d "${TMPDIR:-/tmp}/hardcode-worktree-XXXXXX")"
if rsync -a --exclude .git --exclude node_modules --exclude __pycache__ --exclude .pi \
     --exclude archive --exclude sessions.md --exclude build.py --exclude registry.tsv \
     --exclude bin --exclude .no-backlinks --exclude 'scripts/private-patterns.local.mjs' \
     --exclude README.md --exclude .github/workflows/ci.yml \
     --exclude scripts/export-public-snapshot.sh --exclude scripts/npm-retire-deps-chain.sh \
     ./ "$WT"/ 2>/dev/null; then
  GATE_LOG="/tmp/$GATE_LOG_PREFIX-worktree.out"
  if run_boxed 420 node scripts/prepublish-scan.mjs --scan-dir "$WT"; then
    ok "A:scan-worktree" "$(grep -oE 'files=[0-9]+ block=[0-9]+' "$GATE_LOG" | tail -1)"
  else
    bad "A:scan-worktree" "$(grep -E '^(BLOCK|HIT)|block=[1-9]' "$GATE_LOG" | head -3 | tr '\n' ' ')"
  fi
else
  skip "A:scan-worktree" "rsync 复制工作树失败"
fi
rm -rf "$WT"

# ⑤b 快照里不得出现本机 SSOT / 内部计划 / 内部记忆（A3-04/05）
if [ -d "$OUT" ]; then
  leak="$(find "$OUT" -maxdepth 2 \( -name 'registry.tsv' -o -name 'sessions.md' -o -name 'MEMORY.md' \
    -o -name '.pi' -o -name 'archive' \) -print 2>/dev/null | head -3)"
  if [ -z "$leak" ]; then ok "A:snapshot-no-ssot" "快照不含 registry.tsv/sessions.md/MEMORY.md/.pi/archive"
  else bad "A:snapshot-no-ssot" "$leak"; fi
  # 用扫描器判（规则表里对 `.pi/plans` 有精确放行：pi-auto 的产品常量与 scanner 自己的注释），
  # 不再用裸 grep —— 裸 grep 会把这两处合法常量当泄漏，制造假红。
  GATE_LOG="/tmp/$GATE_LOG_PREFIX-snapscan.out"
  if run_boxed 420 node scripts/prepublish-scan.mjs --scan-dir "$OUT"; then
    ok "A:snapshot-clean-tree" "扫描器：$(grep -oE 'files=[0-9]+ block=[0-9]+' "$GATE_LOG" | tail -1)"
  else
    bad "A:snapshot-clean-tree" "$(grep -E '^(BLOCK|HIT)' "$GATE_LOG" | head -3 | tr '\n' ' ')"
  fi
else
  skip "A:snapshot-no-ssot" "快照导出失败，无从检查"
  skip "A:snapshot-clean-tree" "快照导出失败，无从检查"
fi
rm -rf "$(dirname "$OUT")"

# ⑥ docs/*.png 是「渲染成像素的终端输出」：文本 grep 与 tarball 面都看不到（A1-01..05）。
#    判据 = tesseract OCR 后按同一组本机数据正则判；阴性控制 = 现场渲染一张含 /home/<user> 的 PNG，OCR 必须命中。
if ! command -v tesseract >/dev/null 2>&1; then
  skip "A:png-ocr" "无 tesseract ⇒ 诚实 SKIP（不假绿）"
else
  png_scan(){
    local f="$1" txt
    txt="$(timeout -k 5 60 tesseract "$f" - 2>/dev/null)"
    # 本机数据 + 私活/未发布第三方名（A1-04/05：扩展清单与私有 pool 名同样不该出现在公开图里）
    # OCR 会把 `~` 与 `/` 读成空格（实测 `~/x` → `~ /x`），所以路径类按「家目录用户名/pi-plugins」判。
    printf '%s\n' "$txt" | grep -nE '/home/|xuqianhui|pi-plugins|boot-agents|nudge\.sh|ustc-pool|ustc-dsf|@agentoon|@inobit|better-custom-provider|session-lock|sudo-ttl|firefox-browser-prompt|wxid_[A-Za-z0-9]{6,}' \
      | sed "s#^#$f: #"
  }
  # 阴性控制：PIL 画一张含泄漏串的图，OCR 必须读出
  NC="$(mktemp -d "${TMPDIR:-/tmp}/hardcode-ocr-XXXXXX")"
  python3 - "$NC/probe.png" <<'PY' 2>/dev/null || true
import sys
from PIL import Image, ImageDraw, ImageFont
font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", 22)
img = Image.new("RGB", (760, 70), (17, 17, 27))
ImageDraw.Draw(img).text((12, 20), "path: /home/xuqianhui/.pi/agent/x.env", fill=(205, 214, 244), font=font)
img.save(sys.argv[1])
PY
  nc_txt="$(timeout -k 5 60 tesseract "$NC/probe.png" - 2>/dev/null)"
  # OCR 会把 q 读成 g（实测 xuqianhui → xugianhui）；判据取「home 与 ianhui 同时出现」。
  nc_hit="$(printf '%s\n' "$nc_txt" | grep -iE 'ianhui' | head -1)"
  rm -rf "$NC"
  if [ -z "$nc_hit" ] || ! printf '%s\n' "$nc_txt" | grep -qi 'home'; then
    bad "A:png-ocr" "阴性控制失败：OCR 读不出注入的 /home/<user> ⇒ 判据无判别力"
  else
    png_hits="$(for f in */docs/demo.png; do [ -f "$f" ] && png_scan "$f"; done 2>/dev/null)"
    png_count="$(ls -1 */docs/demo.png 2>/dev/null | wc -l)"
    if [ "$png_count" -eq 0 ]; then bad "A:png-ocr" "一张 docs/demo.png 都没找到 ⇒ 判据没跑"
    elif [ -z "$png_hits" ]; then ok "A:png-ocr" "$png_count 张 demo.png OCR 后无本机路径/私有 pool 名（阴性控制已自证）"
    else bad "A:png-ocr" "$(printf '%s\n' "$png_hits" | head -3 | tr '\n' ' ')"; fi
  fi
fi

# ───────────────────────────── S：判据阴性控制 ─────────────────────────────
sec S "扫描器阴性控制（坏样本必须红）"
# 每条规则一个坏样本：写到临时目录后调扫描器的「规则自测」入口；实现见 scripts/prepublish-scan.mjs --self-test
# 三态（A2-03）：rc=0 且 fail=0 ⇒ PASS；rc=77 ⇒ 诚实 SKIP；其余（含「未知参数」rc=2、崩溃）⇒ FAIL。
# 不允许「任何失败都映射成 SKIP」——那样规则回归永远不会被发现。
GATE_LOG="/tmp/$GATE_LOG_PREFIX-selftest.out"
run_boxed 180 node scripts/prepublish-scan.mjs --self-test
rc=$?
case "$rc" in
  0) ok "S:scanner-self-test" "$(grep -oE 'cases=[0-9]+ ?fail=[0-9]+' "$GATE_LOG" | tail -1)" ;;
  77) skip "S:scanner-self-test" "扫描器显式声明本环境无法自测（rc=77）" ;;
  2) bad "S:scanner-self-test" "扫描器不认 --self-test（能力缺失，阴性控制没有落地）" ;;
  *) bad "S:scanner-self-test" "rc=$rc $(tail -2 "$GATE_LOG" | tr '\n' ' ')" ;;
esac

finish "lane=all"
