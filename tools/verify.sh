#!/usr/bin/env bash
# 仓根单入口：验开发提交，不要求该提交的内容已发布。工作树检查仍读本地文件。
#
#   bash tools/verify.sh            # 默认 11 腿：契约 + 发布面 + 发布扫描 + catalog↔包 + 可移植性 + 干净 agentDir 单包安装/加载 + 其阴性控制 + 类型 + registry 内部一致性 + 仓级脚本离线单测 + 仓卫生（无 120000 软链 / verify 头注腿数）（约 1-2 分钟）
#   bash tools/verify.sh --tests    # 再加逐包实测用例数↔registry 对账（最慢，约 3-5 分钟）
#   bash tools/verify.sh --content <发布提交全 SHA> [--public]  # 另对拍该提交的已核实基线；仅 --public 读公网元数据
#   bash tools/verify.sh --push-sha <待推全 SHA>  # 钩子传入，必须等于 HEAD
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
CONTENT_ARGS=()
PUBLIC=0
PUSH_SHA=
while [ $# -gt 0 ]; do
	case "$1" in
		--tests) RUN_TESTS=1 ;;
		--push-sha)
			[[ -z $PUSH_SHA && ${2:-} =~ ^[0-9a-f]{40}$ ]] || { echo 'FAIL 无效或重复的待推 SHA' >&2; exit 1; }
			PUSH_SHA=$2; shift ;;
		--content)
			[[ $RUN_CONTENT = 0 ]] || exit 1
			[[ -n ${2:-} ]] || { echo 'SKIP --content 需要明确的发布提交全 SHA' >&2; exit 77; }
			[[ $2 =~ ^[0-9a-f]{40}$ ]] || { echo 'FAIL 需要发布提交全 SHA' >&2; exit 1; }
			RUN_CONTENT=1; CONTENT_ARGS=(--content "$2"); shift ;;
		--public) PUBLIC=1 ;;
		-h | --help) sed -n '2,11p' "$0"; exit 0 ;;
		*) echo "unknown arg: $1（--tests | --content <sha> [--public] | -h）" >&2; exit 1 ;;
	esac
	shift
done
if [ "$PUBLIC" = 1 ]; then
	[ "$RUN_CONTENT" = 1 ] || { echo 'FAIL --public 仅用于 --content' >&2; exit 1; }
	CONTENT_ARGS+=(--public)
fi

fail=0
skip=0
pass=0
TMP="$(mktemp -d)" || exit 1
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
	# B3 的尾行只有计数；保留快照身份和缺失项，不把未安装掩盖成绿灯。
	grep -E '^(SNAPSHOT |SKIP local )' "$out" || :
	last="$(grep -vE '^\s*$' "$out" | tail -1 | cut -c1-100)"
	printf '%-4s %-30s rc=%-3s %s\n' "$level" "$label" "$rc" "$last"
	[ "$level" = FAIL ] && cp "$out" "$TMP/last-fail.log" 2>/dev/null
	return 0
}

for tool in node npm git tar timeout; do
	command -v "$tool" >/dev/null || { echo "SKIP 未找到 $tool"; exit 77; }
done
if [[ ! -x node_modules/.bin/tsc ]] && ! command -v tsc >/dev/null; then
	echo 'SKIP 未找到 tsc（需先准备工作区开发依赖）'
	exit 77
fi
# 一次解析，所有耗时步骤之后仍校验同一对象；绝不拿移动中的 HEAD 重选候选。
VERIFY_SHA=$(git rev-parse --verify 'HEAD^{commit}') || exit 1
if [[ -n $PUSH_SHA && $PUSH_SHA != "$VERIFY_SHA" ]]; then
	echo 'FAIL 待推 SHA 与 HEAD 不一致' >&2
	exit 1
fi

run "contract（跨仓契约 C1-C40；C36/C37 已吸收退役）" node tests/contracts/contract-check.mjs
run "release-face（registry↔package.json）" bash scripts/check-release-face.sh --offline
run "prepublish-scan（发布面隐私/路径）" node scripts/prepublish-scan.mjs
run "catalog（catalog↔workspace/package.json）" node scripts/check-catalog.mjs
run "portability（tarball/import/打包/零配置）" node scripts/check-portability.mjs
# B1 打包和 B3 两个独立单根在同一个超时内；不可省略来源（无参旧入口会访问公网）。
run "clean-agent（提交快照→本地双根安装/加载）" node --input-type=module - "$VERIFY_SHA" <<'JS'
import { spawnSync } from 'node:child_process';
import { baselinePaths, readBaseline } from './scripts/release/baseline.mjs';
import { buildSnapshot } from './scripts/release/snapshot.mjs';
const root = process.cwd();
const ref = process.argv[2];
try {
  const baseline = readBaseline(baselinePaths(root).baselineFile, { required: false });
  const { snapshotDir, snapshotId, source } = await buildSnapshot({ root, ref, baselineId: baseline?.baselineId });
  if (!snapshotDir || source.commit !== ref || source.dirty !== false) throw Error('候选与指定提交不符');
  console.log(`SNAPSHOT ${ref} ${snapshotId}`);
  const check = spawnSync(process.execPath, ['scripts/check-clean-agent.mjs', '--local-snapshot', snapshotDir], { stdio: 'inherit' });
  process.exitCode = check.status ?? 1;
} catch (err) {
  process.exitCode = err.exitCode === 77 ? 77 : 1;
  console.error(`${process.exitCode === 77 ? 'SKIP' : 'FAIL'} local ${err.message}`);
}
JS
run "clean-agent-selftest（阴性控制/无网 SKIP）" node scripts/check-clean-agent.mjs --selftest
run "typecheck（根 tsconfig 覆盖全部 .ts）" npm run typecheck --silent
run "registry-lint（registry 内部一致性）" node scripts/lint-registry.mjs --strict
run "script-tests（仓级脚本离线单测）" node --test scripts/ci-changed-selection.test.mjs scripts/check-installed-versions.test.mjs scripts/bench/test/*.test.mjs
run "repo-hygiene（无 120000 软链 + verify 头注腿数）" node scripts/check-repo-hygiene.mjs
if [ "$RUN_TESTS" = 1 ]; then
	run "release-face --tests（逐包实测测试）" bash scripts/check-release-face.sh --tests
fi
if [ "$RUN_CONTENT" = 1 ]; then
	run "release-face --content（发布提交↔基线）" bash scripts/check-release-face.sh "${CONTENT_ARGS[@]}"
fi

if [[ $(git rev-parse --verify 'HEAD^{commit}') != "$VERIFY_SHA" ]]; then
	echo 'FAIL 验证期间 HEAD 发生变化，结果作废' >&2
	exit 1
fi

printf 'SUMMARY pass=%d skip=%d fail=%d mode=%s\n' "$pass" "$skip" "$fail" "$([ "$RUN_TESTS" = 1 ] && echo full || echo fast)"
if [ "$fail" -gt 0 ]; then
	[ -f "$TMP/last-fail.log" ] && tail -20 "$TMP/last-fail.log"
	exit 1
fi
[ "$skip" -gt 0 ] && exit 77
exit 0
