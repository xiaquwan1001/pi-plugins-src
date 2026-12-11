#!/usr/bin/env bash
# plugin-repair-r13 的验收门（静态不变量 A + 逐 lane 自测 S）。
# 三态退出码：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP（前置不成立）。
#   bash .pi/plans/plugin-repair-r13/gate.sh [--lane all|A|S]
set -uo pipefail
PLAN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$PLAN_DIR/../../.." && pwd)"
cd "$ROOT" || exit 1
export ROOT

LANE=all
while [ $# -gt 0 ]; do
	a="$1"
	case "$a" in
		--lane) LANE="${2:-all}"; shift 2 ;;
		--lane=*) LANE="${a#--lane=}"; shift ;;
		-h | --help) sed -n '2,4p' "$0"; exit 0 ;;
		*) echo "unknown arg: $a" >&2; exit 2 ;;
	esac
done

command -v node >/dev/null 2>&1 || { echo "SKIP 未找到 node" ; exit 77; }

pass=0 skip=0 fail=0
run() { # run <标签> <命令…>
	local label="$1"; shift
	local out; out="$(mktemp)"
	timeout -k 10 1800 "$@" >"$out" 2>&1
	local rc=$?
	case "$rc" in
		0) pass=$((pass + 1)); level=PASS ;;
		77) skip=$((skip + 1)); level=SKIP ;;
		*) fail=$((fail + 1)); level=FAIL; cp "$out" "/tmp/gate-r13-${label// /_}.log" 2>/dev/null ;;
	esac
	printf '%-4s %-34s rc=%-3s %s\n' "$level" "$label" "$rc" "$(grep -vE '^\s*$' "$out" | tail -1 | cut -c1-100)"
	rm -f "$out"
	return 0
}

# ---- A：静态不变量（每条对应 PLAN §1 的一项，坏值必红）----
check_a1() { # mailbox boot 判据单源
	local f="$ROOT/pi-mailbox/index.ts" bad=""
	[ -f "$f" ] || { echo "missing pi-mailbox/index.ts"; return 1; }
	grep -q 'bootMarker' "$f" || bad="$bad no-bootMarker"
	# 手抄形态：直接对 PI_*_SESSION_ID / PI_RUN_DIR / PI_GUARD_DIR 做布尔判断
	if grep -nE 'process\.env\.(PI_BOOT_SESSION_ID|PI_AUTO_SESSION_ID|PI_GUARD_DIR|PI_RUN_DIR)' "$f" | grep -v '^\s*[0-9]*:\s*\*' >/dev/null 2>&1; then
		bad="$bad hand-copied-env"
	fi
	# 契约出口仍零 kit **运行时** 依赖（只看 import/require，注释散文里的包名不算）
	if grep -nE '^\s*(import|export)[^;]*from\s*["'"'"']pi-plugin-kit["'"'"']|require\(\s*["'"'"']pi-plugin-kit["'"'"']' "$ROOT/pi-mailbox/src/presence.mjs" "$ROOT/pi-mailbox/src/log.mjs" >/dev/null 2>&1; then bad="$bad contract-imports-kit"; fi
	[ -z "$bad" ] || { echo "A1 defects:$bad"; return 1; }
	echo "A1 bootMarker single source + contract kit-free"
}
check_a2() { # registerTool(<var>) 必须有 unresolved 兜底
	local f="$ROOT/scripts/check-registration-matrix.mjs" bad=""
	grep -q 'unresolved' "$f" || bad="$bad no-unresolved"
	grep -q 'toolDynamic' "$f" || bad="$bad no-tool-dynamic-branch"
	grep -q 'registerTool' "$ROOT/scripts/check-registration-matrix-selftest.sh" || bad="$bad selftest-no-tool-case"
	[ -z "$bad" ] || { echo "A2 defects:$bad"; return 1; }
	echo "A2 registerTool(var) unresolved fallback present"
}
check_a3() { # rotateLogUnique 叶子 + 消费方切过去
	local bad=""
	grep -q 'export function rotateLogUnique' "$ROOT/pi-plugin-kit/index.mjs" || bad="$bad no-kit-leaf"
	grep -q 'export function expandHome' "$ROOT/pi-plugin-kit/index.mjs" || bad="$bad no-expandHome"
	for c in pi-auto/src/kit/paths.ts pi-reload-queue/extensions/pi-reload-queue.ts; do
		grep -q 'rotateLogUnique' "$ROOT/$c" || bad="$bad $c-not-migrated"
		grep -qE '\brotateLog\(' "$ROOT/$c" && bad="$bad $c-still-uses-覆盖式"
	done
	grep -qE 'os\.homedir\(\)' "$ROOT/pi-auto/src/kit/paths.ts" && bad="$bad pi-auto-home-hand-copied"
	grep -q 'expandHome' "$ROOT/pi-agent-handoff/extensions/pi-subagents-support.ts" || bad="$bad handoff-home-not-migrated"
	grep -q '"pi-plugin-kit": "0.5.0"' "$ROOT/pi-auto/package.json" || bad="$bad pi-auto-not-repinned"
	grep -q '"version": "0.5.0"' "$ROOT/pi-plugin-kit/package.json" || bad="$bad kit-not-bumped"
	[ -z "$bad" ] || { echo "A3 defects:$bad"; return 1; }
	echo "A3 rotateLogUnique + expandHome single source"
}

# ---- S：逐 lane 自测（真跑，不看用例名）----
case "$LANE" in
	all | A)
		run "A1 静态" bash -c "$(declare -f check_a1); check_a1"
		run "A2 静态" bash -c "$(declare -f check_a2); check_a2"
		run "A3 静态" bash -c "$(declare -f check_a3); check_a3"
		;;
esac
case "$LANE" in
	all | S)
		run "S1 mailbox 用例" npm test -w pi-mailbox
		run "S1' mailbox 契约" node pi-mailbox/bin/contract-check.mjs
		run "S2 注册面机检" node scripts/check-registration-matrix.mjs --check
		run "S2' 注册面自证" bash scripts/check-registration-matrix-selftest.sh
		run "S3 kit 用例" npm test -w pi-plugin-kit
		run "S3a pi-auto 用例" npm test -w pi-auto-unattended
		run "S3b reload-queue 用例" npm test -w pi-reload-queue
		run "S3c handoff 用例" npm test -w pi-agent-handoff
		run "S4 typecheck" npx tsc --noEmit -p tsconfig.json
		;;
esac

echo "SUMMARY pass=$pass skip=$skip fail=$fail"
[ "$fail" -gt 0 ] && exit 1
[ "$pass" -gt 0 ] && exit 0
exit 77
