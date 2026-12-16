#!/usr/bin/env bash
# 仓根单入口：一条命令回答「这个仓库现在能不能发 / 能不能收尾」。
#
#   bash tools/verify.sh            # 默认 11 腿：G1+G2+G4 + 契约 + 发布面 + 发布扫描 + 随包 docs + 注册面↔台账 + catalog↔包 + 可移植性 + 类型（约 2 分钟）
#   bash tools/verify.sh --tests    # 再加逐包实测用例数↔registry 对账 + G3 skip 上限（最慢，约 3-5 分钟；13 腿）
#   bash tools/verify.sh --content  # 再加一条联网腿：npm 同版本 tarball ↔ 本地 pack 逐字节对拍（14 腿）
#   bash tools/verify.sh --only-g1 [--root <dir>]   # 只跑 G1（阴性控制/临时目录对拍用；根默认本仓）
#
# 注册面那条腿的入口是 scripts/check-registration-matrix.mjs（真源 .pi/responsibility/registration.tsv；
# 阴性控制 == scripts/check-registration-matrix-selftest.sh）。随包 docs 那条腿的入口是
# scripts/gate-docs.sh（清单由同目录 docs-manifest.sh 生成，不手抄）。
# 边界四条腿 G1（工具名唯一）/G2（状态根唯一写方）/G3（skip 上限棘轮）/G4（settle 派发者↔表）共用
# tools/boundary-gates.mjs，判据与白名单（含每项理由）都在那个文件里；
# G3 依赖 --tests 的结果，所以只在 --tests 模式跑。
# 各腿入口说明见 scripts/README.md、边界不变量与 owner 矩阵见 docs/ownership.md。
#
# 三态退出码（与 scripts/gate-lib.sh 的 finish 同口径）：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。
# 每腿只印一行（PASS/SKIP/FAIL + 该腿自己的汇总尾行），细节各自去跑对应脚本。
#
# 为什么是「薄编排」而不是新写判据：真判据已经在各脚本里（contract-check 27 条、release-face 17 条、
# prepublish-scan 的 block/advisory、registration-matrix 的双向差集、根 tsconfig typecheck）。
# 这里只做顺序、超时与三态收口，免得又多出一份会漂的第二真源。
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1

RUN_TESTS=0
RUN_CONTENT=0
ONLY_G1=0
SCAN_ROOT="$ROOT"
while [ $# -gt 0 ]; do
	case "$1" in
		--tests) RUN_TESTS=1 ;;
		--content) RUN_CONTENT=1 ;;
		--only-g1) ONLY_G1=1 ;;
		--root)
			[ -n "${2:-}" ] || { echo "--root 需要一个目录" >&2; exit 2; }
			SCAN_ROOT="$2"
			shift
			;;
		-h | --help) sed -n '2,15p' "$0"; exit 0 ;;
		*) echo "unknown arg: $1（--tests | --content | --only-g1 | --root <dir> | -h）" >&2; exit 2 ;;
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

# --only-g1：只跑 G1 并透传根（供阴性控制在临时目录里注入重名工具，期望红）。
if [ "$ONLY_G1" = 1 ]; then
	node tools/boundary-gates.mjs g1 --root "$SCAN_ROOT"
	exit $?
fi

run "G1（工具名唯一）" node tools/boundary-gates.mjs g1
run "G2（状态根唯一写方）" node tools/boundary-gates.mjs g2
run "G4（settle 派发者↔表）" node tools/boundary-gates.mjs g4
run "contract（跨仓契约 C1-C32）" node pi-mailbox/bin/contract-check.mjs
run "release-face（registry↔package.json）" bash scripts/check-release-face.sh --offline
run "prepublish-scan（发布面隐私/路径）" node scripts/prepublish-scan.mjs
run "docs-gate（随包 docs A/B/C）" bash scripts/gate-docs.sh
run "registration-matrix（注册面↔台账）" node scripts/check-registration-matrix.mjs --check
run "catalog（catalog↔workspace/package.json）" node scripts/check-catalog.mjs
run "portability（tarball/import/打包/零配置）" node scripts/check-portability.mjs
run "typecheck（根 tsconfig 覆盖全部 .ts）" npm run typecheck --silent
if [ "$RUN_TESTS" = 1 ]; then
	run "release-face --tests（用例数↔registry）" bash scripts/check-release-face.sh --tests
	# G3 复用上一条腿的日志（跑两遍逐包测试没意义）；单跑 `node tools/boundary-gates.mjs g3` 时它自己会拉起 --tests。
	run "G3（skip 上限↔实测，棘轮）" node tools/boundary-gates.mjs g3 --from-log "$TMP/$n.log"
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
