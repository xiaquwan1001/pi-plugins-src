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

# ---- B：agentDir / 家目录判据单源（2026-12-11 去重，r13 B 批）----
check_b1() { # check_b1 <树根>：手抄 env 判据或本地 expandHome 都算缺陷
	local root="${1:-$ROOT}" bad=""
	local wechat="$root/pi-wechat-gateway/src/config.ts"
	local loader="$root/pi-session-integrity/src/core-loader.mjs"
	local handoff="$root/pi-agent-handoff/extensions/pi-agent-handoff.ts"
	for f in "$wechat" "$loader" "$handoff"; do
		[ -f "$f" ] || { bad="$bad missing:${f#$root/}"; continue; }
		# 手抄形态：自己读 env 拼 agent 目录（kit 的 agentDir/expandHome 已是唯一实现）
		if grep -nE 'process\.env\.PI_CODING_AGENT_DIR' "$f" >/dev/null 2>&1; then bad="$bad hand-copied-env:${f#$root/}"; fi
	done
	grep -nE '^\s*function\s+expandHomeTilde' "$wechat" >/dev/null 2>&1 && bad="$bad local-expandHomeTilde"
	grep -qE 'import[^;]*\bagentDir as resolveAgentDir\b[^;]*from "pi-plugin-kit"' "$loader" || bad="$bad loader-not-kit-agentDir"
	grep -qE '^const AGENT_DIR = agentDirFromEnv\(\);' "$handoff" || bad="$bad handoff-AGENT_DIR-not-agentDirFromEnv"
	grep -qE 'import[^;]*\bexpandHome\b[^;]*from "pi-plugin-kit"' "$wechat" || bad="$bad wechat-not-kit-expandHome"
	grep -qE 'export function expandHome' "$root/pi-plugin-kit/index.mjs" || bad="$bad kit-no-expandHome"
	[ -z "$bad" ] || { echo "B1 defects:$bad"; return 1; }
	echo "B1 agentDir/expandHome single source (wechat+session-integrity+handoff)"
}
check_b1_negative() { # 阴性控制：往临时树里塞回手抄形态 ⇒ check_b1 必须红（只绿不红 = 检查器没接线）
	local tmp rc
	tmp="$(mktemp -d)" || return 1
	mkdir -p "$tmp/pi-wechat-gateway/src" "$tmp/pi-session-integrity/src" "$tmp/pi-agent-handoff/extensions" "$tmp/pi-plugin-kit"
	cp "$ROOT/pi-wechat-gateway/src/config.ts" "$tmp/pi-wechat-gateway/src/config.ts"
	cp "$ROOT/pi-session-integrity/src/core-loader.mjs" "$tmp/pi-session-integrity/src/core-loader.mjs"
	cp "$ROOT/pi-agent-handoff/extensions/pi-agent-handoff.ts" "$tmp/pi-agent-handoff/extensions/pi-agent-handoff.ts"
	cp "$ROOT/pi-plugin-kit/index.mjs" "$tmp/pi-plugin-kit/index.mjs"
	check_b1 "$tmp" >/dev/null 2>&1; rc=$?
	if [ "$rc" -ne 0 ]; then echo "B1 阴性控制：干净副本竟然红了（rc=$rc）"; rm -rf "$tmp"; return 1; fi
	printf 'const AGENT_DIR = process.env.PI_CODING_AGENT_DIR?.trim() || agentDirFromEnv();\n' >>"$tmp/pi-agent-handoff/extensions/pi-agent-handoff.ts"
	check_b1 "$tmp" >/dev/null 2>&1; rc=$?
	rm -rf "$tmp"
	[ "$rc" -ne 0 ] || { echo "B1 阴性控制失败：手抄 env 塞回去仍然 rc=0（检查器不接线）"; return 1; }
	echo "B1 negative control ok（手抄 env 塞回去 ⇒ rc=$rc）"
}

# ---- S：逐 lane 自测（真跑，不看用例名）----
case "$LANE" in
	all | A)
		run "A1 静态" bash -c "$(declare -f check_a1); check_a1"
		run "A2 静态" bash -c "$(declare -f check_a2); check_a2"
		run "A3 静态" bash -c "$(declare -f check_a3); check_a3"
		run "B1 静态" bash -c "ROOT=$ROOT; $(declare -f check_b1 check_b1_negative); check_b1 && check_b1_negative"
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
		run "S3d session-integrity 用例" npm test -w pi-session-integrity
		run "S3e wechat-gateway 用例" npm test -w pi-wechat-gateway
		run "S4 typecheck" npx tsc --noEmit -p tsconfig.json
		;;
esac

echo "SUMMARY pass=$pass skip=$skip fail=$fail"
[ "$fail" -gt 0 ] && exit 1
[ "$pass" -gt 0 ] && exit 0
exit 77
