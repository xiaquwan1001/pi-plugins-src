#!/usr/bin/env bash
# 发布面门：一条命令回答「registry.tsv 声称的发布面，在这台机器/这份源码上成立吗」。
#
# 用法：
#   bash scripts/check-release-face.sh                    # 离线（默认）：legacy 软链 / systemd 单元 / npm 段 ↔ package.json
#   bash scripts/check-release-face.sh --offline          # 同上（显式写出来）
#   bash scripts/check-release-face.sh --tests            # 逐个跑包测试（实测 pass/skip/fail，全部通过即绿）
#   bash scripts/check-release-face.sh --content <发布提交全 SHA> [--public]  # 对拍已核实基线；仅 --public 读公网元数据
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
RELEASE_SHA=
PUBLIC=0
while [ $# -gt 0 ]; do
  case "$1" in
    --offline | --tests) MODE=${1#--} ;;
    --content)
      [[ -z $RELEASE_SHA ]] || exit 1
      [[ -n ${2:-} ]] || { echo 'SKIP --content 需要明确的发布提交全 SHA' >&2; exit 77; }
      [[ $2 =~ ^[0-9a-f]{40}$ ]] || { echo 'FAIL 需要发布提交全 SHA' >&2; exit 1; }
      MODE=content; RELEASE_SHA=$2; shift ;;
    --public) PUBLIC=1 ;;
    --machine) MACHINE=1 ;;
    -h | --help) sed -n '2,17p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
  shift
done
if [[ $MODE != content && ( $PUBLIC = 1 || -n $RELEASE_SHA ) ]]; then
  echo 'FAIL --public 仅用于 --content，不能与其他模式混用' >&2
  exit 1
fi
[ "${PI_RELEASE_FACE_MACHINE:-0}" = 1 ] && MACHINE=1

REG="registry.tsv"
# 离线检查与逐包测试仍校验当前 workspace；发布对拍只取已核实的发布提交。
if [ "$MODE" != content ]; then
  PKGS="$(node -e 'process.stdout.write((require("./package.json").workspaces||[]).join(" "))' 2>/dev/null)"
  if [ -z "$PKGS" ]; then
    echo "FAIL pkgs 读不到 package.json 的 workspaces（node 不可用或 package.json 损坏）" >&2
    exit 1
  fi
fi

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
        # 拆出去的独立通用仓（~/agent-utility/npm-packages/...）不在本 checkout 的包目录里，不参与 foreign 判定。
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
	if (cols.length < 6 || cols[6]?.trim() === "退役") continue;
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
# 用 B1 从固定提交导出，不在开发工作树内 pack。只核对明确绑定该提交的发布记录。
lane_content() {
  sec C "发布提交 $RELEASE_SHA ↔ 已核实 SRI"
  local tool rc
  for tool in node npm git tar timeout; do
    command -v "$tool" >/dev/null || { skip C:content "未找到 $tool"; return; }
  done
  timeout -k 10 1800 node --input-type=module - "$RELEASE_SHA" "$PUBLIC" <<'JS'
import { baselinePaths, readBaseline } from './scripts/release/baseline.mjs';
import { buildSnapshot } from './scripts/release/snapshot.mjs';
const [ref, online] = process.argv.slice(2);
const root = process.cwd();
async function check() {
  const baseline = readBaseline(baselinePaths(root).baselineFile);
  const entries = Object.entries(baseline.packages).filter(([, p]) => p.sourceCommit === ref);
  if (!entries.length) throw Error('基线没有绑定该发布提交的包，不能以开发提交代替');
  const { manifest, source } = await buildSnapshot({ root, ref, baselineId: baseline.baselineId });
  if (source.commit !== ref || source.dirty !== false) throw Error('快照与发布提交不符');
  for (const [name, released] of entries) {
    const pkg = manifest.packages[name];
    const spec = name + '@' + released.version;
    if (pkg?.version !== released.version || pkg.sri !== released.sri) throw Error(spec + ' 缺包或版本/SRI 不符');
    console.log(spec + ' 发布提交 SRI 一致');
  }
  if (online !== '1') return;
  // 显式只读诊断：固定 npmjs，不读取 npm 配置、不跟随重定向、不下载包体。
  const registry = 'https://registry.npmjs.org/';
  for (const [name, released] of entries) {
    if (released.registry !== registry) throw Error('拒绝对非 npmjs 基线做公网诊断');
    const url = registry + encodeURIComponent(name) + '/' + encodeURIComponent(released.version);
    let response;
    try {
      response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
    } catch {
      throw Object.assign(Error(name + ' npm 元数据不可达'), { exitCode: 77 });
    }
    if (!response.ok) throw Error(name + ' npm HTTP ' + response.status);
    const pkg = await response.json();
    if (pkg.name !== name || pkg.version !== released.version || pkg.dist?.integrity !== released.sri)
      throw Error(name + ' npm 元数据与基线不符');
  }
}
try { await check(); } catch (err) {
  process.exitCode = err.code === 'BASELINE_MISSING' || err.exitCode === 77 ? 77 : 1;
  console.error(err.message);
}
JS
  rc=$?
  case "$rc" in
    0) ok C:content "$RELEASE_SHA 一致" ;;
    77) skip C:content '缺少发布对拍前置' ;;
    *) bad C:content "发布对拍失败 rc=$rc" ;;
  esac
}

case "$MODE" in
  offline) lane_offline ;;
  tests) lane_tests ;;
  content) lane_content ;;
esac
finish "mode=$MODE"
