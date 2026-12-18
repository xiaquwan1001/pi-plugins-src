#!/usr/bin/env bash
# plugin-responsibility-r12 的验收门（三条腿：文档契约 P / 草案完整性 D / 逐包实测 S + 自证 selftest）。
# 三态退出码：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。
#   bash .pi/plans/plugin-responsibility-r12/gate.sh [--lane all|P|D|S]
set -uo pipefail
PLAN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$PLAN_DIR/../../.." && pwd)"
export PLAN_DIR ROOT
cd "$ROOT" || exit 1

LANE=all
while [ $# -gt 0 ]; do
	a="$1"
	case "$a" in
		--lane) LANE="${2:-all}"; shift 2 ;;
		--lane=*) LANE="${a#--lane=}"; shift ;;
		-h | --help) sed -n '2,5p' "$0"; exit 0 ;;
		*) echo "unknown arg: $a" >&2; exit 2 ;;
	esac
done

pass=0 skip=0 fail=0
run() { # run <标签> <命令…>
	label="$1"; shift
	timeout -k 10 1800 "$@" >/tmp/gate-r12.log 2>&1
	rc=$?
	case "$rc" in
		0) pass=$((pass + 1)); level=PASS ;;
		77) skip=$((skip + 1)); level=SKIP ;;
		*) fail=$((fail + 1)); level=FAIL; cp /tmp/gate-r12.log "/tmp/gate-r12-$label.log" 2>/dev/null ;;
	esac
	printf '%-4s %-42s rc=%-3s %s\n' "$level" "$label" "$rc" "$(grep -vE '^\s*$' /tmp/gate-r12.log | tail -1 | cut -c1-90)"
	return 0
}

# P1：PLAN 必须把四条 lane 都写出来（缺 lane = 设计没定稿）
check_plan() {
	local f="$PLAN_DIR/PLAN.md"
	[ -f "$f" ] || { echo "missing PLAN.md"; return 1; }
	local miss=""
	for lane in L1 L2 L3 L4; do grep -q "\*\*$lane " "$f" || miss="$miss $lane"; done
	[ -z "$miss" ] || { echo "PLAN missing lanes:$miss"; return 1; }
	echo "4 lanes present"
}
# D1：四份草案齐、非空、含「阴性控制」（判据自证的最低要求）
check_drafts() {
	local dir="$1" bad="" f
	[ -d "$dir" ] || { echo "missing dir $dir"; return 1; }
	for lane in L1-mailbox-addressing L2-handoff-single-owner L3-session-scoped-state L4-responsibility-matrix; do
		f="$dir/$lane/DRAFT.md"
		[ -f "$f" ] || { bad="$bad $lane:missing"; continue; }
		[ "$(wc -l <"$f")" -ge 60 ] || { bad="$bad $lane:short"; continue; }
		grep -q '阴性控制' "$f" || bad="$bad $lane:no-negctl"
	done
	[ -z "$bad" ] || { echo "draft defects:$bad"; return 1; }
	echo "4 drafts ok"
}

if [ "$LANE" = all ] || [ "$LANE" = P ]; then
	run "P1 PLAN 四条 lane" bash -c "$(declare -f check_plan); check_plan"
fi
if [ "$LANE" = all ] || [ "$LANE" = D ]; then
	run "D1 草案完整性" bash -c "$(declare -f check_drafts); check_drafts '$PLAN_DIR/lanes'"
fi
if [ "$LANE" = all ] || [ "$LANE" = S ]; then
	# 逐包实测：缺 test 目录才 SKIP（诚实跳过），失败一律 FAIL。
	for pkg in pi-mailbox pi-auto pi-agent-handoff pi-hub-status; do
		if compgen -G "$ROOT/$pkg/test/*.test.mjs" >/dev/null; then
			run "S $pkg test" npm test -w "$(node -p "require('./$pkg/package.json').name")" --silent
		else
			run "S $pkg test" bash -c 'exit 77'
		fi
	done
	run "S contract-check" node pi-mailbox/bin/contract-check.mjs
fi

# selftest：阴性控制 —— 空目录必须判红（否则 D1 只是装饰）
selftest() {
	local tmp
	tmp="$(mktemp -d)"
	local out
	out="$(check_drafts "$tmp" 2>&1)" && { rm -rf "$tmp"; echo "negative control FAILED: empty dir passed"; return 1; }
	# 只有「missing」还不够：伪造一份短草案也必须红
	mkdir -p "$tmp/L1-mailbox-addressing"
	printf 'x\n' >"$tmp/L1-mailbox-addressing/DRAFT.md"
	out="$(check_drafts "$tmp" 2>&1)" && { rm -rf "$tmp"; echo "negative control FAILED: short draft passed"; return 1; }
	rm -rf "$tmp"
	echo "negative control ok (empty+short ⇒ red)"
}
run "selftest 判据自证" bash -c "$(declare -f check_plan check_drafts selftest); selftest"

echo "[gate] ---- pass=$pass skip=$skip fail=$fail ----"
[ "$fail" -gt 0 ] && exit 1
[ "$pass" -eq 0 ] && exit 77
exit 0
