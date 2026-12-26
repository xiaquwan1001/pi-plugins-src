#!/usr/bin/env bash
# 发布面门：一条命令回答「registry.tsv 声称的发布面，在这台机器/这份源码上成立吗」。
#
# 用法：
#   bash scripts/check-release-face.sh                    # 离线（默认）：legacy 软链 / systemd 单元 / npm 段 ↔ package.json
#   bash scripts/check-release-face.sh --offline          # 同上（显式写出来）
#   bash scripts/check-release-face.sh --tests            # 逐个跑包测试（实测 pass/skip/fail，全部通过即绿）
#   bash scripts/check-release-face.sh --content        # 联网：`npm pack <name>@<ver>`（已发布）↔ 本地 pack，逐字节对拍
#   bash scripts/check-release-face.sh --machine          # 强制按「本机外 checkout」判（跳过 legacy/systemd 向量）
# 三态退出码（与 scripts/gate-lib.sh 的 finish 一致）：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。
#
# 口径（判据为什么长这样）：
#   - registry.tsv 是 SSOT：第 3 列物理路径、第 4 列原位软链、第 6 列 install 段（settings.json / npm / systemd user /
#     CLI）。README 里这些只是文字，只有机检才能证明「照着 registry 找得到 / 装得上」。
#   - npm 段只记包名 `npm:pkg`（不绑版本；版本真源是 git / npm view，本机已装看 pi list）。
#     这里不联网，只保证 registry 的包名与 package.json name 自洽。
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
    --content) MODE="content" ;;
    --machine) MACHINE=1 ;;
    -h | --help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "unknown arg: $a（--offline | --tests | --content | --machine）" >&2; exit 1 ;;
  esac
done
[ "${PI_RELEASE_FACE_MACHINE:-0}" = 1 ] && MACHINE=1

REG="registry.tsv"
# 27 个 workspace（registry 与根 package.json 的差集由 contract-check C26 与 monorepo 门看，这里只取清单）
PKGS="$(node -e 'process.stdout.write((require("./package.json").workspaces||[]).join(" "))' 2>/dev/null)"
[ -n "$PKGS" ] || PKGS="pi-agent-handoff context-meter pi-bash-guard pi-bash-timeout pi-file-write-guard pi-session-integrity pi-mailbox pi-session-registry pi-auto-unified/pi-auto pi-auto-unified/pi-auto-bg pi-auto-unified/pi-auto-timer pi-auto-unified/pi-auto-core pi-auto-unified/pi-auto-lease pi-auto-unified/pi-auto-boot pi-undo web-search pi-reload-queue pi-plugin-kit pi-peer-agent pi-plugins-ecosystem pi-taskboard pi-session-inject pi-source-gate pi-project-rules pi-pool-signal pi-hub-live-relay pi-last-report"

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
    skip "A:registry" "缺 $REG（非开发仓形态）⇒ 无从机检"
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
        # 拆出去的独立通用仓（agent-tools/...）不在本 checkout 的包目录里，不参与 foreign 判定。
        pkgdir="$ROOT/$(basename "${p%/}")"
        [ -d "$pkgdir" ] || continue
        want="$(readlink -f "${p/#\~/$HOME}" 2>/dev/null)"
        here="$(readlink -f "$pkgdir" 2>/dev/null)"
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
  if ! FOREIGN="$FOREIGN" node - "$REG" "$ROOT" >"$GATE_LOG" 2>&1 <<'JS'
const fs = require("node:fs");
const path = require("node:path");
const repoRoot = process.argv[3] || process.cwd();
const foreign = process.env.FOREIGN === "1";
let wsByBase = new Map();
try {
	const rp = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
	for (const w of rp.workspaces || []) wsByBase.set(path.basename(w), path.join(repoRoot, w));
} catch {}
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
		const local = wsByBase.get(path.basename(dir)) || path.join(repoRoot, path.basename(dir));
		if (fs.existsSync(path.join(local, "package.json"))) dir = local;
	}
	const manifestPath = path.join(dir, "package.json");
	let manifest;
	try {
		manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
	} catch {
		if (cols[5].includes("npm:")) {
			// 本机外 checkout（CI）：拆出去的独立通用仓不在本 checkout 里 ⇒ 诚实 SKIP，不假红。
			if (foreign) console.log(`SKIP A:npm:${name} 本机外 checkout 且不在本 checkout（独立仓/已迁出）`);
			else console.log(`FAIL A:npm:${name} 缺 ${manifestPath}`);
		}
		continue;
	}
	for (const seg of cols[5].split(";").map((s) => s.trim())) {
		if (!seg.startsWith("npm:")) continue;
		// 只认包名（不绑版本）；老写法 npm:pkg@ver 也剥掉 @ver 后只比包名。
		const m = /^npm:([^\s@（(]+)/.exec(seg);
		if (!m) {
			console.log(`FAIL A:npm:${name} 无法解析的 npm 段：${seg.slice(0, 40)}`);
			continue;
		}
		const pkg = m[1];
		if (manifest.name !== pkg) console.log(`FAIL A:npm:${name} npm 包名 ${pkg} ≠ package.json name ${manifest.name}`);
		else console.log(`OK A:npm:${name} ${pkg}（不绑版本）`);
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
# 逐包 npm test：实测 fail=0 且 pass+skip == tests 即绿（不依赖 registry 里的用例计数）。
lane_tests() {
  sec S "逐包实测测试（fail=0）"
  for p in $PKGS; do
    logkey="${p//\//_}"
    GATE_LOG="/tmp/$GATE_LOG_PREFIX-test-$logkey.log"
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
    if [ $((got_pass + got_skip)) -ne "$got_tests" ]; then
      bad "S:test:$p" "实测 pass+skip=$((got_pass + got_skip)) ≠ ℹ tests=$got_tests"
      continue
    fi
    ok "S:test:$p" "用例 $got_tests（pass=$got_pass skip=$got_skip）"
  done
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
    skip "C:content" "缺 $REG（非开发仓形态）⇒ 无对账对象"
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
  content) lane_content ;;
esac
finish "mode=$MODE"
