#!/usr/bin/env bash
# Lane A gate: the extension module cache is keyed per cwd, bounded, and still session-scoped.
#
# Exit codes: 0 = green, 1 = red, 2 = SKIP (cannot decide: missing prerequisites).
#
# Checks
#   A. Repo tree: test/extensions-cache-cwd.test.ts passes.
#   B. Negative control: the same test file fails on the pre-patch source.
#      The pre-patch source is rebuilt in a throwaway git worktree with
#      `git apply -R 0001-*.patch`. This repo's AGENTS.md forbids `git stash`
#      (it stomps other sessions' unstaged files), so the reverse patch is the
#      equivalent: the test must be red on the code before this change.
#   C. Static: the global single-cwd slot is gone, the cache stays bounded, and
#      the diff touches only the extension cache and its test.
#
# Optional env: PI_UPSTREAM (repo path), VITEST_CLI (vitest entry), KEEP_WORKTREE=1.

set -uo pipefail

PI_UPSTREAM="${PI_UPSTREAM:-/home/xuqianhui/work/pi-upstream}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG="$PI_UPSTREAM/packages/coding-agent"
TEST_REL="test/extensions-cache-cwd.test.ts"
SRC_REL="src/core/extensions/loader.ts"
PATCH="$(ls "$HERE"/0001-*.patch 2>/dev/null | head -1 || true)"
VITEST_CLI="${VITEST_CLI:-$(git -C "$PI_UPSTREAM" rev-parse --show-toplevel 2>/dev/null)/node_modules/vitest/dist/cli.js}"

skip() {
	echo "SKIP: $*"
	exit 2
}
red() {
	echo "RED: $*"
	exit 1
}

run_test() { # run_test <package-dir> ; echoes "passed N | failed N"
	local dir="$1"
	(cd "$dir" && node "$VITEST_CLI" --run "$TEST_REL" 2>&1) | tee /tmp/gate-a-run.log | grep -E "^ *Tests +" | tail -1
}

# ---- prerequisites ---------------------------------------------------------
[ -d "$PI_UPSTREAM/.git" ] || skip "no git repo at $PI_UPSTREAM"
[ -f "$PKG/$TEST_REL" ] || skip "missing $PKG/$TEST_REL"
[ -f "$PKG/$SRC_REL" ] || skip "missing $PKG/$SRC_REL"
[ -f "$VITEST_CLI" ] || skip "missing $VITEST_CLI (run: npm install --ignore-scripts)"
[ -n "$PATCH" ] || skip "missing $HERE/0001-*.patch (git format-patch -1)"
# Extension tests compile extension modules through jiti, which resolves the
# workspace packages from their built dist/ and pi-ai's generated model data.
for pkg in ai agent tui mcp codemode schema chord telemetry; do
	[ -d "$PI_UPSTREAM/packages/$pkg/dist" ] || skip "missing packages/$pkg/dist (run: npm run build)"
done
[ -d "$PI_UPSTREAM/packages/ai/src/providers/data" ] || skip "missing pi-ai model data (run: npm --prefix packages/ai run hydrate-model-data)"

# ---- C. static checks ------------------------------------------------------
if grep -q "extensionCacheCwd" "$PKG/$SRC_REL"; then
	red "global single-cwd slot still present in $SRC_REL"
fi
grep -q "EXTENSION_CACHE_MAX_CWDS" "$PKG/$SRC_REL" || red "cache is not bounded (no EXTENSION_CACHE_MAX_CWDS)"
if ! git -C "$PI_UPSTREAM" apply --check --reverse --stat "$PATCH" >/dev/null 2>&1; then
	red "patch $PATCH does not apply in reverse to the working tree"
fi
changed_files="$(git -C "$PI_UPSTREAM" apply --numstat --reverse "$PATCH" 2>/dev/null | awk '{print $3}')"
while IFS= read -r file; do
	case "$file" in
	packages/coding-agent/src/core/extensions/*|packages/coding-agent/src/core/resource-loader.ts|packages/coding-agent/test/*) ;;
	*) red "patch touches a file outside the lane domain: $file" ;;
	esac
done <<<"$changed_files"

# ---- A. repo tree ----------------------------------------------------------
echo "== A. patched tree: $PKG"
run_test "$PKG" >/tmp/gate-a-new.summary || true
cat /tmp/gate-a-new.summary
grep -qE "^ *Tests +5 passed \(5\)" /tmp/gate-a-new.summary || red "expected 5 passing tests in the patched tree"
# reload() must use the narrow per-cwd clear, not the global one.
grep -q "clearExtensionCacheForCwd(this.cwd)" "$PKG/src/core/resource-loader.ts" || red "reload() does not call clearExtensionCacheForCwd(this.cwd)"
grep -q "export function clearExtensionCacheForCwd" "$PKG/$SRC_REL" || red "loader.ts does not export clearExtensionCacheForCwd"
# the global clear must still exist for explicit callers
grep -q "export function clearExtensionCache()" "$PKG/$SRC_REL" || red "clearExtensionCache() was removed"
echo "GREEN: patched tree passes"

# ---- B. negative control ---------------------------------------------------
WORKTREE="$(mktemp -d /tmp/gate-a-old.XXXXXX)"
cleanup() {
	if [ "${KEEP_WORKTREE:-0}" = "1" ]; then
		echo "kept worktree: $WORKTREE"
	else
		git -C "$PI_UPSTREAM" worktree remove --force "$WORKTREE" >/dev/null 2>&1
		rm -rf "$WORKTREE"
	fi
}
trap cleanup EXIT
git -C "$PI_UPSTREAM" worktree add --detach "$WORKTREE" HEAD >/dev/null 2>&1 || skip "cannot create worktree"
ln -s "$(git -C "$PI_UPSTREAM" rev-parse --show-toplevel)/node_modules" "$WORKTREE/node_modules"
for dist in "$PI_UPSTREAM"/packages/*/dist; do
	rel="${dist#"$PI_UPSTREAM"/}"
	mkdir -p "$WORKTREE/$(dirname "$rel")"
	ln -s "$dist" "$WORKTREE/$rel"
done
ln -s "$PI_UPSTREAM/packages/ai/src/providers/data" "$WORKTREE/packages/ai/src/providers/data"
git -C "$WORKTREE" apply -R "$PATCH" >/dev/null 2>&1 || skip "cannot reverse-apply $PATCH in the worktree"
cp "$PKG/$TEST_REL" "$WORKTREE/packages/coding-agent/test/extensions-cache-cwd.test.ts"
grep -q "extensionCacheCwd" "$WORKTREE/packages/coding-agent/$SRC_REL" || skip "worktree source is not the pre-patch version"

echo "== B. negative control: $WORKTREE/packages/coding-agent (pre-patch source)"
(cd "$WORKTREE/packages/coding-agent" && node "$VITEST_CLI" --run "$TEST_REL") >/tmp/gate-a-old.log 2>&1
old_rc=$?
old_summary="$(grep -E "^ *Tests +" /tmp/gate-a-old.log | tail -1)"
echo "${old_summary:-no test summary} (rc=$old_rc)"
if [ "$old_rc" -eq 0 ]; then
	red "pre-patch source passes too: the test does not discriminate"
fi
# 旧代码上红的方式可以是：断言失败，或新导出的 clearExtensionCacheForCwd 不存在导致用例文件装载失败。
if ! grep -qE "^ *Tests +[1-5] failed" <<<"$old_summary"; then
	grep -qE "clearExtensionCacheForCwd|Failed to load|is not a function" /tmp/gate-a-old.log || skip "pre-patch run failed for another reason, see /tmp/gate-a-old.log"
fi
echo "GREEN: pre-patch source is red"

echo "GATE A: PASS"
exit 0
