#!/usr/bin/env bash
# U2（lane u）—— G5 新增能力阴性控制：把 HEAD 旧本地实现注入临时 root 必红并逐条命中
# file-mtime / audit-once / waiting-owner / auto-root / session-scope / shared-wake；正常仓必绿。
# 脚本 rc=0 代表阴控成立（同时跑正常仓阳性：violations=0）。
set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || (cd "$SCRIPT_DIR/../../../.." && pwd))"
cd "$ROOT" || exit 1
fail=0
ok() { echo "PASS $1: $2"; }
bad() { echo "FAIL $1: $2"; fail=1; }

# 1. 当前仓 G5 必须绿（阳性）
out=$(node tools/boundary-gates.mjs g5 2>&1); rc=$?
if [ $rc -eq 0 ] && printf '%s\n' "$out" | grep -q 'violations=0'; then
	ok "g5-repo" "$(printf '%s\n' "$out" | tail -1)"
else
	bad "g5-repo" "rc=$rc $(printf '%s\n' "$out" | tail -3 | tr '\n' ' ')"
fi

# 2. 临时 root：从 HEAD 取 6 项新能力的旧本地实现
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
BAD="$TMP/bad"
mkdir -p "$BAD/legacy"
printf '{"name":"tmp-bad","private":true,"workspaces":["legacy"]}\n' >"$BAD/package.json"
for f in \
	pi-session-registry/src/registry.mjs \
	pi-mailbox/src/gc.ts \
	pi-file-write-guard/src/config.ts \
	pi-auto-timer/src/store.ts \
	pi-auto-bg/src/store.ts \
	pi-auto-core/contract.mjs \
	pi-auto-core/src/waiting.mjs \
	pi-auto-timer/extensions/pi-auto-timer.ts \
	pi-auto-bg/extensions/pi-auto-bg.ts \
	pi-auto-boot/extensions/pi-auto-boot.ts; do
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
check_hit file-mtime pi-session-registry/src/registry.mjs
check_hit file-mtime pi-mailbox/src/gc.ts
check_hit file-mtime pi-file-write-guard/src/config.ts
check_hit audit-once pi-auto-timer/src/store.ts
check_hit audit-once pi-auto-bg/src/store.ts
check_hit waiting-owner pi-auto-core/contract.mjs
check_hit waiting-owner pi-auto-timer/src/store.ts
check_hit waiting-owner pi-auto-bg/src/store.ts
check_hit auto-root pi-auto-core/contract.mjs
check_hit auto-root pi-auto-core/src/waiting.mjs
check_hit session-scope pi-auto-timer/extensions/pi-auto-timer.ts
check_hit session-scope pi-auto-bg/extensions/pi-auto-bg.ts
check_hit shared-wake pi-auto-timer/extensions/pi-auto-timer.ts
check_hit shared-wake pi-auto-bg/extensions/pi-auto-bg.ts
check_hit shared-wake pi-auto-boot/extensions/pi-auto-boot.ts

exit $fail
