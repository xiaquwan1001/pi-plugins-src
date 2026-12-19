#!/usr/bin/env bash
# A2（lane a）—— G5 四项新能力阴性控制：把旧本地实现（git show HEAD:<file>）注入临时 root 必红并命中
# reusable-peer / cli-tokenize / clamp-goal / env-positive-ms，正常仓必绿；脚本 rc=0 代表阴控成立。
set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || (cd "$SCRIPT_DIR/../../../.." && pwd))"
cd "$ROOT" || exit 1
fail=0
ok() { echo "PASS $1: $2"; }
bad() { echo "FAIL $1: $2"; fail=1; }

# 1. 当前仓 G5 必须绿（正常仓）
out=$(node tools/boundary-gates.mjs g5 2>&1); rc=$?
if [ $rc -eq 0 ] && printf '%s\n' "$out" | grep -q 'violations=0'; then
	ok "g5-repo" "$(printf '%s\n' "$out" | tail -1)"
else
	bad "g5-repo" "rc=$rc $(printf '%s\n' "$out" | tail -3 | tr '\n' ' ')"
fi

# 2. 临时 root：从 HEAD 取 4 项能力的旧本地实现
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
BAD="$TMP/bad"
mkdir -p "$BAD/legacy"
printf '{"name":"tmp-bad","private":true,"workspaces":["legacy"]}\n' >"$BAD/package.json"
for f in \
	pi-peer-agent/src/state.mjs \
	pi-taskboard/src/mailbox.mjs \
	pi-taskboard/extensions/pi-taskboard.ts \
	pi-peer-agent/extensions/pi-peer-agent.ts \
	pi-agent-handoff/src/audit-log.ts \
	pi-peer-agent/src/env.mjs \
	pi-agent-handoff/src/wait.ts \
	pi-session-integrity/src/commands.mjs; do
	mkdir -p "$BAD/legacy/$(dirname "$f")"
	if ! git show "HEAD:$f" >"$BAD/legacy/$f"; then
		bad "extract" "git show HEAD:$f 失败"
	fi
done

out=$(node tools/boundary-gates.mjs g5 --root "$BAD" 2>&1); rc=$?
if [ $rc -eq 1 ]; then
	ok "g5-negative-rc" "注入旧本地实现后 rc=1"
else
	bad "g5-negative-rc" "期望 rc=1，实得 rc=$rc"
fi

check_hit() {
	local id="$1" file="$2"
	if printf '%s\n' "$out" | grep -q "FAIL G5:$id legacy/$file "; then
		ok "hit:$id:$file" "命中"
	else
		bad "hit:$id:$file" "阴性控制漏报（输出无 FAIL G5:$id legacy/$file）"
	fi
}
check_hit reusable-peer pi-peer-agent/src/state.mjs
check_hit reusable-peer pi-taskboard/src/mailbox.mjs
check_hit cli-tokenize pi-taskboard/extensions/pi-taskboard.ts
check_hit cli-tokenize pi-peer-agent/extensions/pi-peer-agent.ts
check_hit clamp-goal pi-agent-handoff/src/audit-log.ts
check_hit clamp-goal pi-peer-agent/src/env.mjs
check_hit env-positive-ms pi-agent-handoff/src/wait.ts
check_hit env-positive-ms pi-session-integrity/src/commands.mjs

exit $fail
