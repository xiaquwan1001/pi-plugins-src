#!/usr/bin/env bash
# 仓根单入口：一条命令回答「这个仓库现在能不能发 / 能不能收尾」。
#
#   bash tools/verify.sh            # 默认 11 腿：契约 + 发布面 + 发布扫描 + catalog↔包 + 可移植性 + 干净 agentDir 单包安装/加载 + 其阴性控制 + 类型 + registry 内部一致性 + 仓级脚本离线单测 + 仓卫生（无 120000 软链 / verify 头注腿数）（约 1-2 分钟）
#   bash tools/verify.sh --tests    # 再加逐包实测用例数↔registry 对账（最慢，约 3-5 分钟）
#   bash tools/verify.sh --content  # 再加一条联网腿：npm 同版本 tarball ↔ 本地 pack 逐字节对拍
#
# 各腿入口说明见 scripts/README.md。
#
# 三态退出码（与 scripts/gate-lib.sh 的 finish 同口径）：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。
# 每腿只印一行（PASS/SKIP/FAIL + 该腿自己的汇总尾行），细节各自去跑对应脚本。
#
# 为什么是「薄编排」而不是新写判据：真判据已经在各脚本里（contract-check C1-C40（C36/C37 已随 pi-hub-live-relay 吸收进 hub 退役）、release-face 17 条、
# prepublish-scan 的 block/advisory、根 tsconfig typecheck）。
# 这里只做顺序、超时与三态收口，免得又多出一份会漂的第二真源。
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1

RUN_TESTS=0
RUN_CONTENT=0
while [ $# -gt 0 ]; do
	case "$1" in
		--tests) RUN_TESTS=1 ;;
		--content) RUN_CONTENT=1 ;;
		-h | --help) sed -n '2,10p' "$0"; exit 0 ;;
		*) echo "unknown arg: $1（--tests | --content | -h）" >&2; exit 2 ;;
	esac
	shift
done

fail=0
skip=0
pass=0
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
n=0

# run <标签> <命令…>：rc 0⇒PASS / 77⇒SKIP（诚实跳过，前置不成立）/ 其它⇒FAIL。
# 每腿都套 timeout -k：外部命令（npm/tsc/node）不许把门禁挂死。
run() {
	label="$1"
	shift
	n=$((n + 1))
	out="$TMP/$n.log"
	timeout -k 10 1800 "$@" >"$out" 2>&1
	rc=$?
	case "$rc" in
		0) pass=$((pass + 1)); level=PASS ;;
		77) skip=$((skip + 1)); level=SKIP ;;
		*) fail=$((fail + 1)); level=FAIL ;;
	esac
	last="$(grep -vE '^\s*$' "$out" | tail -1 | cut -c1-100)"
	printf '%-4s %-30s rc=%-3s %s\n' "$level" "$label" "$rc" "$last"
	[ "$level" = FAIL ] && cp "$out" "$TMP/last-fail.log" 2>/dev/null
	return 0
}

# 前置不成立时诚实 SKIP：没 node 就没有任何一条腿能跑，直接报 77 而不是 FAIL。
if ! command -v node >/dev/null 2>&1; then
	echo "SKIP 未找到 node（本仓全部判据都跑在 node 上）"
	exit 77
fi

run "contract（跨仓契约 C1-C40；C36/C37 已吸收退役）" node tests/contracts/contract-check.mjs
run "release-face（registry↔package.json）" bash scripts/check-release-face.sh --offline
run "prepublish-scan（发布面隐私/路径）" node scripts/prepublish-scan.mjs
run "catalog（catalog↔workspace/package.json）" node scripts/check-catalog.mjs
run "portability（tarball/import/打包/零配置）" node scripts/check-portability.mjs
run "clean-agent（干净 agentDir 单包安装/加载）" node scripts/check-clean-agent.mjs
run "clean-agent-selftest（阴性控制/无网 SKIP）" node scripts/check-clean-agent.mjs --selftest
run "typecheck（根 tsconfig 覆盖全部 .ts）" npm run typecheck --silent
run "registry-lint（registry 内部一致性）" node scripts/lint-registry.mjs --strict
run "script-tests（仓级脚本离线单测）" node --test scripts/ci-changed-selection.test.mjs scripts/check-installed-versions.test.mjs scripts/bench/test/*.test.mjs
run "repo-hygiene（无 120000 软链 + verify 头注腿数）" node scripts/check-repo-hygiene.mjs
if [ "$RUN_TESTS" = 1 ]; then
	run "release-face --tests（逐包实测测试）" bash scripts/check-release-face.sh --tests
fi
# 内容一致性要联网（取已发布 tarball），所以默认不跑：无网时它自己诚实 SKIP，不会把仓判红。
if [ "$RUN_CONTENT" = 1 ]; then
	run "release-face --content（同版本内容↔npm tarball）" bash scripts/check-release-face.sh --content
fi

printf 'SUMMARY pass=%d skip=%d fail=%d mode=%s\n' "$pass" "$skip" "$fail" "$([ "$RUN_TESTS" = 1 ] && echo full || echo fast)"
if [ "$fail" -gt 0 ]; then
	[ -f "$TMP/last-fail.log" ] && tail -20 "$TMP/last-fail.log"
	exit 1
fi
[ "$skip" -gt 0 ] && exit 77
exit 0
