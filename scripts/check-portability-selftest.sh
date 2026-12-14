#!/usr/bin/env bash
# check-portability 的阴性控制：证「注入坏值必红、好样本读出数」。
#
# 为什么需要它：这条门判的是「别人的机器拿到包能不能跑」，它的 FAIL 只有在真坏时才该出现；
# 如果它永远绿（或永远红），它就不算判据。这里在临时目录造 5 个假 monorepo fixture，
# 每个注入一类坏值，断言**红的那一类判据正是注入的那一类**（不是碰巧别的腿红）。
#
# 用法：bash scripts/check-portability-selftest.sh
# 退出码：0 全部符合预期 / 1 有不符合 / 77 缺 node/npm
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GATE="$ROOT/scripts/check-portability.mjs"
command -v node >/dev/null 2>&1 || { echo "SKIP 没有 node" >&2; exit 77; }
command -v npm >/dev/null 2>&1 || { echo "SKIP 没有 npm" >&2; exit 77; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fails=0

# fixture <名字> <pkg 目录名> <package.json 内容> [<要写的文件:内容>...]
make_fixture() {
	local name="$1" dir="$2" pkgjson="$3"
	shift 3
	local root="$TMP/$name"
	mkdir -p "$root/$dir"
	printf 'registry.tsv placeholder\n' >"$root/registry.tsv"
	printf '{"private":true,"workspaces":["%s"]}\n' "$dir" >"$root/package.json"
	printf '%s\n' "$pkgjson" >"$root/$dir/package.json"
	while [ $# -gt 0 ]; do
		local spec="$1"
		shift
		local rel="${spec%%:*}"
		mkdir -p "$(dirname "$root/$dir/$rel")"
		printf '%b\n' "${spec#*:}" >"$root/$dir/$rel"
	done
	echo "$root"
}

# expect <标签> <root> <期望: PASS|FAIL> <期望出现的判据码>
expect() {
	local label="$1" root="$2" want="$3" code="${4:-}"
	local out rc
	out="$(timeout 300 node "$GATE" --root "$root" 2>&1)"
	rc=$?
	# 注意 `--root` 的 fixture 里 npm pack 也要能跑：fixture 的 workspace 必须是真的目录
	if [ "$want" = PASS ] && [ "$rc" != 0 ]; then
		printf 'FAIL %-38s 期望 PASS，实际 rc=%s\n' "$label" "$rc"
		printf '%s\n' "$out" | sed -n '1,12p' | sed 's/^/     /'
		fails=$((fails + 1))
		return
	fi
	if [ "$want" = FAIL ] && [ "$rc" = 0 ]; then
		printf 'FAIL %-38s 期望 FAIL，实际 rc=0（判据不判别）\n' "$label"
		fails=$((fails + 1))
		return
	fi
	if [ -n "$code" ] && ! printf '%s' "$out" | grep -q "$code"; then
		printf 'FAIL %-38s 红了但不是 %s（注入的坏值没被对应判据接住）\n' "$label" "$code"
		printf '%s\n' "$out" | grep -E '^\s+P[1-6]' | sed 's/^/     /'
		fails=$((fails + 1))
		return
	fi
	printf 'PASS %-38s rc=%s%s\n' "$label" "$rc" "${code:+ 命中 $code}"
}

# A 好样本：声明的入口都在、import 都是相对或已声明、打包幂等
A="$(make_fixture good pkg \
	'{"name":"pkg-good","version":"1.0.0","type":"module","pi":{"extensions":["./index.mjs"]},"files":["index.mjs"],"peerDependencies":{"@earendil-works/pi-coding-agent":"*"}}' \
	'index.mjs:import { x } from "./src/util.mjs";\nexport default function () { return x; }' \
	'src/util.mjs:export const x = 1;')"
expect "好样本（应全绿）" "$A" PASS

# B 裸 import 未声明：必须红在 P2
B="$(make_fixture undeclared pkg \
	'{"name":"pkg-undeclared","version":"1.0.0","type":"module","pi":{"extensions":["./index.mjs"]},"files":["index.mjs"]}' \
	'index.mjs:import yaml from "yaml";\nexport const y = yaml;')"
expect "未声明的裸 import（P2）" "$B" FAIL "P2"

# C 声明的入口不在 tarball 里：必须红在 P1
C="$(make_fixture missing-entry pkg \
	'{"name":"pkg-missing","version":"1.0.0","type":"module","pi":{"extensions":["./index.mjs"]},"files":["README.md"]}' \
	'index.mjs:export default function () {}' \
	'README.md:# x')"
expect "pi.extensions 指的文件没进 tarball（P1）" "$C" FAIL "P1"

# D 宿主提供包写进 dependencies：必须红在 P2
D="$(make_fixture host-dep pkg \
	'{"name":"pkg-hostdep","version":"1.0.0","type":"module","pi":{"extensions":["./index.mjs"]},"files":["index.mjs"],"dependencies":{"typebox":"1.0.0"},"peerDependencies":{"@earendil-works/pi-coding-agent":"*"}}' \
	'index.mjs:export default function () {}')"
expect "宿主包写进 dependencies（P2）" "$D" FAIL "P2"

# E bin 在干净环境里崩：必须红在 P5
E="$(make_fixture broken-bin pkg \
	'{"name":"pkg-brokenbin","version":"1.0.0","type":"module","bin":{"pkg-brokenbin":"./bin/cli.mjs"},"files":["bin"],"peerDependencies":{"@earendil-works/pi-coding-agent":"*"}}' \
	'bin/cli.mjs:#!/usr/bin/env node\nthrow new TypeError("boom");')"
chmod +x "$TMP/broken-bin/pkg/bin/cli.mjs" 2>/dev/null
expect "bin 启动即崩（P5）" "$E" FAIL "P5"

# F 相对 import 逃出包根：必须红在 P3
F="$(make_fixture escape pkg \
	'{"name":"pkg-escape","version":"1.0.0","type":"module","pi":{"extensions":["./index.mjs"]},"files":["index.mjs"],"peerDependencies":{"@earendil-works/pi-coding-agent":"*"}}' \
	'index.mjs:import "../pkg/src/util.mjs";\nexport const z = 1;')"
expect "相对 import 逃出包根（P3）" "$F" FAIL "P3"

if [ "$fails" -gt 0 ]; then
	echo "SUMMARY fail=$fails（阴性控制不过 ⇒ 这条门还不能当判据用）" >&2
	exit 1
fi
echo "SUMMARY pass=6（好样本绿 + 5 类坏值各自红在对应判据）"
