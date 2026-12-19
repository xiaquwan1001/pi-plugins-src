#!/usr/bin/env bash
# 发布面门：一条命令回答「registry.tsv 声称的发布面，在这台机器/这份源码上成立吗」。
#
# 用法：
#   bash scripts/check-release-face.sh                    # 离线（默认）：legacy 软链 / systemd 单元 / npm 段 ↔ package.json
#   bash scripts/check-release-face.sh --offline          # 同上（显式写出来）
#   bash scripts/check-release-face.sh --tests            # 逐个跑包测试，用例数与 registry 的「用例 N」对账
#   bash scripts/check-release-face.sh --verify-snapshot  # 公开快照仓 raw package.json 的 version ↔ 本地
#   bash scripts/check-release-face.sh --content        # 联网：`npm pack <name>@<ver>`（已发布）↔ 本地 pack，逐字节对拍
#   bash scripts/check-release-face.sh --machine          # 强制按「本机外 checkout」判（跳过 legacy/systemd 向量）
# 三态退出码（与 scripts/gate-lib.sh 的 finish 一致）：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。
#
# 口径（判据为什么长这样）：
#   - registry.tsv 是 SSOT：第 3 列物理路径、第 4 列原位软链、第 6 列 install 段（settings.json / npm / systemd user /
#     CLI）。README 里这些只是文字，只有机检才能证明「照着 registry 找得到 / 装得上」。
#   - npm 段的三种合法形态与 tests/contracts/contract-check.mjs 的 C25 同源：`npm:pkg@ver`（已发布 =
#     package.json version）、`npm:pkg@ver（本地 X 未发布）`（ver 已发布、X = package.json）、`npm:pkg（未发布）`。
#     这里不联网，不向 npm 求证，只保证「registry 与 package.json 自洽」。
#   - 「用例 N」= `node --test` 的 `ℹ tests`（该包用例**总数**，与网络/环境无关，所以能当基线）；
#     `（+M skip）` 是其中按环境可能变 skip 的条数（web-search 的 live 连通性用例、wechat 的 pi-auto 跨包对拍），
#     判据取 `pass + skip == N` 且 `skip <= M` —— 不要求 skip 恰好等于 M（断网时它变 skip，不是红）。
#   - 无 systemd / 无网一律诚实 SKIP，不 FAIL：CI 容器与新机器上这些前置本来就可能不成立。
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; cd "$ROOT" || exit 1
GATE_LABEL_WIDTH=38 GATE_LOG_PREFIX=release-face GATE_KILL_AFTER=10
source "$ROOT/scripts/gate-lib.sh"

MODE="offline"
MACHINE=0
for a in "$@"; do
  case "$a" in
    --offline | "") MODE="offline" ;;
    --tests) MODE="tests" ;;
    --verify-snapshot) MODE="snapshot" ;;
    --content) MODE="content" ;;
    --machine) MACHINE=1 ;;
    -h | --help) sed -n '2,26p' "$0"; exit 0 ;;
    *) echo "unknown arg: $a（--offline | --tests | --verify-snapshot | --content | --machine）" >&2; exit 1 ;;
  esac
done
[ "${PI_RELEASE_FACE_MACHINE:-0}" = 1 ] && MACHINE=1

REG="registry.tsv"
SNAPSHOT_REPO="xiaquwan1001/pi-plugins-src"
SNAPSHOT_BRANCH="main"
# 12 个 workspace（registry 与根 package.json 的差集由 contract-check C26 与 monorepo 门看，这里只取清单）
PKGS="$(node -e 'process.stdout.write((require("./package.json").workspaces||[]).join(" "))' 2>/dev/null)"
[ -n "$PKGS" ] || PKGS="pi-agent-handoff context-meter pi-file-write-guard pi-session-integrity pi-mailbox pi-auto pi-undo web-search pi-wechat-gateway pi-reload-queue pi-plugin-kit mcp-stdio-server"

# row_by_dir <包目录> <列号>：按第 3 列物理路径的 basename 取该行的第 N 列（TSV；注释行与空行跳过）。
# 为什么不用第 1 列 name：registry 的 name 是**插件名**，多数与目录名不同（context-meter 那行叫
# pi-context-readout、pi-undo 那行叫 pi-undo-stack、web-search 那行叫 pi-web-search-local）。
row_by_dir() {
  awk -F'\t' -v d="$1" -v c="$2" '!/^#/ && NF >= c { n = split($3, a, "/"); if (a[n] == d) { print $c; exit } }' "$REG"
}

# ───────────────────────────── 离线（默认）─────────────────────────────
# ① 第 4 列 legacy 软链 / ② 第 6 列 systemd user 单元 / ③ 第 6 列 npm 段 ↔ package.json
lane_offline() {
  sec A "registry 的发布面在真机上成立"
  if [ ! -f "$REG" ]; then
    # 公开快照仓里 registry.tsv 被 export 脚本剔除 ⇒ 没有可机检的 SSOT，只能诚实 SKIP（不假红也不假绿）
    skip "A:registry" "缺 $REG（公开快照/非开发仓形态）⇒ 无从机检"
    return
  fi

  # 本机外 checkout（CI / 别人机器 / 仓库放在别处）：registry 的物理路径与 ~ 下的软链/单元都不成立，
  # 那些向量诚实 SKIP，只保留「registry ↔ package.json」这条与环境无关的判据。
  # 判据**不看 settings.json**（那是「装没装 pi」的代理，会在装了 pi 但仓库在别处的新机器上假红）：
  #   FOREIGN=0 ⇔ git 的 toplevel 就是本脚本所在 checkout，且 registry 第 3 列物理路径的 basename
  #   指向的目录就是本 checkout 里的同名包目录。`--machine` / `PI_RELEASE_FACE_MACHINE=1` 是显式逃生口。
  FOREIGN="$MACHINE"
  if [ "$FOREIGN" = 0 ]; then
    top="$(git -C "$ROOT" rev-parse --show-toplevel 2>/dev/null)"
    if [ -z "$top" ] || [ "$(readlink -f "$top" 2>/dev/null)" != "$(readlink -f "$ROOT" 2>/dev/null)" ]; then
      FOREIGN=1
    else
      while IFS= read -r p; do
        [ -n "$p" ] || continue
        want="$(readlink -f "${p/#\~/$HOME}" 2>/dev/null)"
        here="$(readlink -f "$ROOT/$(basename "${p%/}")" 2>/dev/null)"
        if [ -z "$want" ] || [ "$want" != "$here" ]; then
          FOREIGN=1
          break
        fi
      done < <(awk -F'\t' '!/^#/ && NF >= 3 { print $3 }' "$REG")
    fi
  fi

  while IFS=$'\t' read -r name path legacy; do
    if [ "$legacy" = "-" ] || [ -z "$legacy" ]; then continue; fi
    if [ "$FOREIGN" = 1 ]; then
      skip "A:legacy:$name" "本机外 checkout（registry 路径不指向本 checkout）⇒ 原位软链无从机检"
      continue
    fi
    l="${legacy/#\~/$HOME}"; p="${path/#\~/$HOME}"
    if [ ! -L "$l" ]; then
      if [ -e "$l" ]; then bad "A:legacy:$name" "$legacy 存在但不是软链"
      else bad "A:legacy:$name" "缺原位软链 $legacy"; fi
      continue
    fi
    got="$(readlink -f "$l")"; want="$(readlink -f "$p")"
    if [ -n "$want" ] && [ "$got" = "$want" ]; then
      ok "A:legacy:$name" "$legacy -> ${want/#$HOME/\~}"
    else
      bad "A:legacy:$name" "$legacy -> ${got/#$HOME/\~}，但第 3 列是 ${want/#$HOME/\~}"
    fi
  done < <(awk -F'\t' '!/^#/ && NF >= 4 { print $1 "\t" $3 "\t" $4 }' "$REG")

  while IFS=$'\t' read -r name install; do
    while IFS= read -r unit; do
      if [ -z "$unit" ]; then continue; fi
      if [ "$FOREIGN" = 1 ]; then
        skip "A:systemd:$name" "本机外 checkout ⇒ 已装单元无从机检"
        continue
      fi
      if ! command -v systemctl >/dev/null 2>&1; then
        skip "A:systemd:$name" "无 systemctl（容器/非 systemd 机器）"
        continue
      fi
      GATE_LOG="/tmp/$GATE_LOG_PREFIX-systemd-$name.log"
      if run_boxed 30 systemctl --user cat "$unit"; then
        ok "A:systemd:$name" "$unit 已装"
      elif grep -qiE 'Failed to connect to bus|XDG_RUNTIME_DIR|System has not been booted with systemd|Operation not permitted' "$GATE_LOG"; then
        skip "A:systemd:$name" "本机没有 systemd --user 总线（诚实 SKIP）"
      else
        bad "A:systemd:$name" "单元 $unit 未装：$(tail -1 "$GATE_LOG")"
      fi
    done < <(printf '%s\n' "$install" | tr ';' '\n' |
      sed -n 's/^[[:space:]]*systemd user:[[:space:]]*\([^（(]*\)[[:space:]]*.*$/\1/p')
  done < <(awk -F'\t' '!/^#/ && NF >= 6 { print $1 "\t" $6 }' "$REG")

  GATE_LOG="/tmp/$GATE_LOG_PREFIX-npm.log"
  if ! node - "$REG" "$ROOT" >"$GATE_LOG" 2>&1 <<'JS'
const fs = require("node:fs");
const path = require("node:path");
const repoRoot = process.argv[3] || process.cwd();
const rows = fs
	.readFileSync(process.argv[2], "utf8")
	.split("\n")
	.filter((line) => line.trim() && !line.startsWith("#"))
	.map((line) => line.split("\t"));
for (const cols of rows) {
	if (cols.length < 6) continue;
	const name = cols[0].trim();
	let dir = cols[2].trim().replace(/^~/, process.env.HOME);
	// 本机外 checkout：第 3 列指向别人的家目录 ⇒ 等价物是仓库根下的同名目录（basename 是包目录名）
	if (!fs.existsSync(path.join(dir, "package.json"))) {
		const local = path.join(repoRoot, path.basename(dir));
		if (fs.existsSync(path.join(local, "package.json"))) dir = local;
	}
	const manifestPath = path.join(dir, "package.json");
	let manifest;
	try {
		manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
	} catch {
		if (cols[5].includes("npm:")) console.log(`FAIL A:npm:${name} 缺 ${manifestPath}`);
		continue;
	}
	for (const seg of cols[5].split(";").map((s) => s.trim())) {
		if (!seg.startsWith("npm:")) continue;
		// 形态三：`npm:<pkg>（未发布）` —— 没有已发布版本，只要求包名对得上
		const unpub = /^npm:([^\s@（(]+)\s*（未发布）/.exec(seg);
		if (unpub) {
			const pkg = unpub[1];
			if (manifest.name !== pkg) console.log(`FAIL A:npm:${name} npm 包名 ${pkg} ≠ package.json name ${manifest.name}`);
			else console.log(`OK A:npm:${name} ${pkg} 未发布（无已发布版本可比）`);
			continue;
		}
		// 形态一/二：`npm:<pkg>@<ver>`，可带 `（本地 <X> 未发布）`
		const m = /^npm:([^\s@]+)@([0-9][0-9A-Za-z.\-]*)/.exec(seg);
		if (!m) {
			console.log(`FAIL A:npm:${name} 无法解析的 npm 段：${seg.slice(0, 40)}`);
			continue;
		}
		const pkg = m[1];
		const published = m[2];
		const local = /（本地\s*([0-9][0-9A-Za-z.\-]*)\s*未发布）/.exec(seg);
		const problems = [];
		if (manifest.name !== pkg) problems.push(`npm 包名 ${pkg} ≠ package.json name ${manifest.name}`);
		if (local) {
			if (local[1] !== manifest.version) problems.push(`括号内本地 ${local[1]} ≠ package.json ${manifest.version}`);
			if (published === manifest.version) problems.push(`标了「本地 ${local[1]} 未发布」，npm 段却与 package.json 同版本`);
		} else if (published !== manifest.version) {
			problems.push(`registry npm ${pkg}@${published} ≠ package.json ${manifest.version}`);
		}
		if (problems.length > 0) console.log(`FAIL A:npm:${name} ${problems.join(" | ")}`);
		else console.log(`OK A:npm:${name} ${pkg}@${local ? `${local[1]}（已发布 ${published}）` : published}`);
	}
}
JS
  then
    bad "A:npm" "npm 段解析失败：$(tail -1 "$GATE_LOG")"
  else
    while read -r kind id note; do
      case "$kind" in
        OK) ok "$id" "$note" ;;
        FAIL) bad "$id" "$note" ;;
        *) skip "${id:-A:npm}" "${note:-无 npm 段}" ;;
      esac
    done <"$GATE_LOG"
  fi
}

# ───────────────────────────── --tests ─────────────────────────────
# 逐包 npm test，把 `ℹ pass` / `ℹ skipped` 与 registry 第 8 列的「用例 N（+M skip）」对账。
lane_tests() {
  sec S "逐包实测用例数 ↔ registry 的「用例 N（+M skip）」"
  if [ ! -f "$REG" ]; then
    skip "S:tests" "缺 $REG（公开快照/非开发仓形态）⇒ 无对账基准"
    return
  fi
  for p in $PKGS; do
    GATE_LOG="/tmp/$GATE_LOG_PREFIX-test-$p.log"
    if ! run_boxed "${GATE_TEST_SECS:-600}" npm test -w "$p"; then
      bad "S:test:$p" "$(tail -2 "$GATE_LOG" | tr '\n' ' ')"
      continue
    fi
    got_tests="$(awk '/^ℹ tests /{print $3; exit}' "$GATE_LOG")"
    got_pass="$(awk '/^ℹ pass /{print $3; exit}' "$GATE_LOG")"
    got_skip="$(awk '/^ℹ skipped /{print $3; exit}' "$GATE_LOG")"
    got_fail="$(awk '/^ℹ fail /{print $3; exit}' "$GATE_LOG")"
    if [ -z "$got_tests" ] || [ -z "$got_fail" ] || [ -z "$got_pass" ]; then
      bad "S:test:$p" "没解析出 node --test 的 SUMMARY（跑的是别的 runner？）"
      continue
    fi
    if [ "$got_fail" -ne 0 ]; then
      bad "S:test:$p" "实测 fail=$got_fail"
      continue
    fi
    got_skip="${got_skip:-0}"
    summary="$(row_by_dir "$p" 8)"
    want_tests="$(printf '%s' "$summary" | sed -n 's/.*用例 \([0-9]\{1,\}\).*/\1/p')"
    want_skip="$(printf '%s' "$summary" | sed -n 's/.*+\([0-9]\{1,\}\) .*skip.*/\1/p')"
    want_skip="${want_skip:-0}"
    if [ -z "$want_tests" ]; then
      bad "S:test:$p" "registry 该行没写「用例 N」（实测 tests=$got_tests pass=$got_pass skip=$got_skip）"
    elif [ "$got_tests" != "$want_tests" ]; then
      bad "S:test:$p" "registry 写的是 用例 $want_tests，实测 ℹ tests=$got_tests（pass=$got_pass skip=$got_skip）"
    elif [ $((got_pass + got_skip)) -ne "$got_tests" ]; then
      bad "S:test:$p" "实测 pass+skip=$((got_pass + got_skip)) ≠ ℹ tests=$got_tests"
    elif [ "$got_skip" -gt "$want_skip" ]; then
      bad "S:test:$p" "实测 skip=$got_skip 超过 registry 声明的 +$want_skip（有用例跑成不了？）"
    elif [ "$got_skip" -gt 0 ]; then
      ok "S:test:$p" "用例 $got_tests（+$got_skip skip，声明上限 +$want_skip）"
    else
      ok "S:test:$p" "用例 $got_tests"
    fi
  done
}

# ───────────────────────────── --verify-snapshot ─────────────────────────────
# 公开快照仓的 package.json version 必须与本地一致（发版后忘了推快照 ⇒ 公开源码指向旧版本）。
lane_snapshot() {
  sec Q "公开快照仓 $SNAPSHOT_REPO@$SNAPSHOT_BRANCH 的 package.json version ↔ 本地"
  # 包清单只认 export-public-snapshot.sh 的 PKGS（快照里到底有哪 12 个包由它决定）
  SNAP_PKGS="$(sed -n 's/^PKGS="\(.*\)"$/\1/p' scripts/export-public-snapshot.sh)"
  if [ -z "$SNAP_PKGS" ]; then
    bad "Q:pkgs" "从 scripts/export-public-snapshot.sh 取不到 PKGS（脚本形状变了？）"
    return
  fi
  # 判据为什么分两层（2026-12-12 改）
  #   ① raw.githubusercontent.com 便宜，但它既是 CDN（发版后可能还缓存旧快照几分钟），又会对「一口气拉 12 个包」
  #      回 429 —— 原实现「第一个抓取失败 ⇒ 后面全部 SKIP」实测把一次 429 变成 6 个包「未比对」；
  #   ② 原来拿 api.github.com 兜 CDN 缓存，匿名配额只有 60/h —— 12-12 实测 remaining=0 后整段退化。
  # 现在：raw 只当快路径（每包最多 3 次、1s 退避）；凡是「抓取失败 / raw 比本地旧」的包
  # 由**一次浅克隆**（~5MB，不发 API 请求）复核。克隆也拿不到才 SKIP（无网不 FAIL），其余照常 PASS/FAIL。
  work="$GATE_TMP/$GATE_LOG_PREFIX-snap-$GATE_RUN"; rm -rf "$work"; mkdir -p "$work/raw"
  snap_local_ver(){ node -e 'process.stdout.write(require("./"+process.argv[1]).version)' "$1" 2>/dev/null; }
  snap_file_ver(){ node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).version)' "$1" 2>/dev/null; }
  : >"$work/raw.tsv"; pending=0; total=0
  for p in $SNAP_PKGS; do
    total=$((total + 1))
    if [ ! -f "$p/package.json" ]; then
      bad "Q:snapshot:$p" "本地缺 $p/package.json"
      continue
    fi
    local_ver="$(snap_local_ver "$p/package.json")"
    remote_ver=""; raw_status="neterr"
    for _attempt in 1 2 3; do
      GATE_LOG="$work/raw/$p.log"
      if run_boxed 45 curl -sS --max-time 30 -o "$work/raw/$p.json" -w '%{http_code}' \
        "https://raw.githubusercontent.com/$SNAPSHOT_REPO/$SNAPSHOT_BRANCH/$p/package.json"; then
        case "$(tail -1 "$GATE_LOG")" in
          200)
            remote_ver="$(snap_file_ver "$work/raw/$p.json")"
            if [ -n "$remote_ver" ]; then raw_status="ok"; else raw_status="neterr"; fi
            [ "$raw_status" = "ok" ] && break
            ;;
          404) raw_status="absent"; break ;; # 快照仓里真没这个包，重试没意义
        esac
      fi
      sleep 1
    done
    # 分隔符用 `|` 而不是 TAB：TAB 属于 IFS 的空白类，`read` 会把「连续两个 TAB」塌成一列
    # （remote_ver 为空时 raw_status 会串到 remote_ver 上 —— 2026-12-12 首次运行就踩到）
    printf '%s|%s|%s|%s\n' "$p" "$local_ver" "$remote_ver" "$raw_status" >>"$work/raw.tsv"
    if [ "$raw_status" = "absent" ] || { [ "$raw_status" = "ok" ] && [ "$remote_ver" != "$local_ver" ]; }; then
      pending=$((pending + 1))
    fi
  done
  # 只有真需要复核时才克隆，且只克隆一次
  clone_dir="$work/clone"
  have_clone=0
  if [ "$pending" -gt 0 ]; then
    GATE_LOG="$work/clone.log"
    if run_boxed 180 git clone --quiet --depth 1 "https://github.com/$SNAPSHOT_REPO" "$clone_dir"; then have_clone=1; fi
  fi
  checked=0; net_fail=0
  while IFS='|' read -r p local_ver remote_ver raw_status; do
    [ -n "$p" ] || continue
    if [ "$raw_status" = "ok" ] && [ "$local_ver" = "$remote_ver" ]; then
      ok "Q:snapshot:$p" "$local_ver 一致"
      checked=$((checked + 1))
      continue
    fi
    if [ "$raw_status" = "absent" ]; then
      # 404 不是「无网」：export-public-snapshot.sh 的 PKGS 里有它、已推的快照仓里没它。
      extra=""; [ "$have_clone" = 1 ] && [ ! -f "$clone_dir/$p/package.json" ] && extra="（浅克隆确认：快照仓无此目录）"
      bad "Q:snapshot:$p" "快照仓缺该包${extra}（export PKGS 有、已推快照没）"
      continue
    fi
    if [ "$have_clone" = 1 ] && [ -f "$clone_dir/$p/package.json" ]; then
      true_ver="$(snap_file_ver "$clone_dir/$p/package.json")"
      if [ "$local_ver" = "$true_ver" ]; then
        ok "Q:snapshot:$p" "$local_ver 一致（raw 给的是 ${remote_ver:-抓取失败}，浅克隆已是新值）"
        checked=$((checked + 1))
      else
        bad "Q:snapshot:$p" "本地 $local_ver ≠ 快照 $true_ver（发版后没推快照）"
      fi
      continue
    fi
    if [ "$raw_status" = "neterr" ]; then
      skip "Q:snapshot:$p" "抓取失败（raw 3 次 + 浅克隆都没拿到；无网不 FAIL）"
      net_fail=$((net_fail + 1))
    else
      # 拿得到 raw 却说它旧、又没法克隆复核：判 FAIL 但把不确定性写进说明（不许悄悄当绿）
      bad "Q:snapshot:$p" "本地 $local_ver ≠ 快照 $remote_ver（浅克隆不可用，未能排除 CDN 缓存）"
    fi
  done <"$work/raw.tsv"
  if [ "$checked" -gt 0 ]; then
    ok "Q:snapshot" "$checked/$total 个包的 version 与快照一致"
  fi
  if [ "$net_fail" -gt 0 ]; then
    skip "Q:snapshot:net" "$net_fail/$total 个包因网络不可达未能比对（无网不 FAIL）"
  fi
}

# ───────────────────────────── --content ─────────────────────────────
# 同一个版本号，npm 上的 tarball 必须与本地 pack 逐字节一致。
# 为什么需要这条（2026-12-13 实测）：14 个 workspace 版本号 14/14 与 npm 一致，但 5 个包的**内容**不同
# （kit 文案、guard 的 bash 面、mailbox 的 ./addressing 导出、handoff 的 providers/ 重构、wechat 的 README）
# —— 版本号对账只能证明「发过版」，证明不了「发的是这份源码」。
# 口径：本地 `npm pack`（按 files 字段）↔ `npm pack <name>@<ver>`（registry 上的真包），各自解包后 diff -rq；
# 差异数 >0 即 FAIL。无网 / 取不到已发布包 ⇒ 该包 SKIP（不 FAIL），整段无网 ⇒ 段级 SKIP。
lane_content() {
  sec C "npm 同版本 tarball ↔ 本地 pack（发版后改源码没 bump = 内容漂移）"
  if [ ! -f "$REG" ]; then
    skip "C:content" "缺 $REG（公开快照/非开发仓形态）⇒ 无对账对象"
    return
  fi
  GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-content-probe.out"
  if ! run_boxed 60 npm view pi-plugin-kit version; then
    skip "C:content" "npm 不可达 ⇒ 取不到已发布 tarball（无网不 FAIL）"
    return
  fi
  work="$GATE_TMP/$GATE_LOG_PREFIX-content-$GATE_RUN"; rm -rf "$work"; mkdir -p "$work"
  ok_n=0; bad_n=0; skip_n=0
  for p in $PKGS; do
    [ -f "$p/package.json" ] || { bad "C:content:$p" "本地缺 package.json"; bad_n=$((bad_n + 1)); continue; }
    name="$(node -e 'process.stdout.write(require("./"+process.argv[1]+"/package.json").name)' "$p" 2>/dev/null)"
    ver="$(node -e 'process.stdout.write(require("./"+process.argv[1]+"/package.json").version)' "$p" 2>/dev/null)"
    d="$work/$p"; mkdir -p "$d/local" "$d/npm"
    GATE_LOG="$d/pack-local.log"
    ( cd "$p" && run_boxed 300 npm pack --silent --pack-destination "$d/local" ) || {
      bad "C:content:$p" "本地 npm pack 失败"; bad_n=$((bad_n + 1)); continue; }
    GATE_LOG="$d/pack-npm.log"
    if ! run_boxed 300 npm pack --silent --pack-destination "$d/npm" "$name@$ver"; then
      skip "C:content:$p" "取不到 $name@$ver 的 tarball（未发布/无网）"; skip_n=$((skip_n + 1)); continue
    fi
    if ! ls "$d/npm"/*.tgz >/dev/null 2>&1 || ! ls "$d/local"/*.tgz >/dev/null 2>&1; then
      skip "C:content:$p" "两次 pack 没留下 tgz（npm 版本不支持 --pack-destination？）"; skip_n=$((skip_n + 1)); continue
    fi
    tar -xzf "$d/local"/*.tgz -C "$d/local" 2>/dev/null || { bad "C:content:$p" "本地 tgz 解不开"; bad_n=$((bad_n + 1)); continue; }
    tar -xzf "$d/npm"/*.tgz -C "$d/npm" 2>/dev/null || { bad "C:content:$p" "npm tgz 解不开"; bad_n=$((bad_n + 1)); continue; }
    GATE_LOG="$d/diff.log"
    diff -rq "$d/local/package" "$d/npm/package" >"$GATE_LOG" 2>&1
    n_diff="$(grep -c . "$GATE_LOG")"
    if [ "$n_diff" -eq 0 ]; then
      ok "C:content:$p" "$name@$ver 内容一致"
      ok_n=$((ok_n + 1))
    else
      bad "C:content:$p" "$name@$ver 有 $n_diff 处差异：$(head -2 "$GATE_LOG" | sed 's|.*/package/||' | tr '\n' ' ')"
      bad_n=$((bad_n + 1))
    fi
  done
  ok "C:content" "一致 $ok_n / 漂移 $bad_n / 跳过 $skip_n（共 $(echo $PKGS | wc -w) 包）"
  rm -rf "$work"
}

case "$MODE" in
  offline) lane_offline ;;
  tests) lane_tests ;;
  snapshot) lane_snapshot ;;
  content) lane_content ;;
esac
finish "mode=$MODE"
