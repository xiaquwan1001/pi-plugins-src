#!/usr/bin/env bash
# I1（lane I）—— 5 处内联存量收口/登记 + G5 path-json-io 内联 pattern 阴/阳控制 + 相关 5 包测试。
# 三态与 scripts/gate-lib.sh 同口径：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。
set -uo pipefail
SLUG="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="$(git -C "$SLUG" rev-parse --show-toplevel 2>/dev/null || (cd "$SLUG/../../.." && pwd))"
cd "$ROOT" || exit 1
. "$ROOT/scripts/gate-lib.sh"
GATE_ID_PREFIX="I1:"
GATE_LABEL_WIDTH=28

if ! command -v node >/dev/null 2>&1; then
	skip "I1:node" "未找到 node ⇒ 判据无从运行（诚实 SKIP）"
	finish
fi

# ── 1. 当前仓 G5 必须绿 ──────────────────────────────────────────────
GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-i1-g5.out"
if run_boxed 120 node tools/boundary-gates.mjs g5; then
	ok "I1:g5" "$(tail -1 "$GATE_LOG")"
else
	bad "I1:g5" "$(tail -3 "$GATE_LOG" | tr '\n' ' ')"
fi

# ── 2. 四处迁移 + 一处例外登记的 grep 断言 ───────────────────────────
if ! grep -q 'PI_CODING_AGENT_DIR' pi-taskboard/src/pointer.mjs && grep -q 'agentDir(env)' pi-taskboard/src/pointer.mjs; then
	ok "I1:pointer" "pointer.mjs 走 kit agentDir(env)（无内联 PI_CODING_AGENT_DIR）"
else
	bad "I1:pointer" "pointer.mjs 仍内联 agentDir 或未走 kit agentDir(env)"
fi

if ! grep -q 'os\.homedir()' pi-mailbox/src/attachments.ts && ! grep -q 'from "node:os"' pi-mailbox/src/attachments.ts \
	&& grep -q 'expandHome("~", env)' pi-mailbox/src/attachments.ts && grep -q 'agentDir(env)' pi-mailbox/src/attachments.ts; then
	ok "I1:attachments" "attachments.ts 走 kit expandHome(\"~\", env)（无内联 os.homedir）"
else
	bad "I1:attachments" "attachments.ts 仍有内联 homeDir 或未走 kit"
fi

if ! grep -q 'startsWith("~")' pi-plugins-ecosystem/src/settings.mjs && ! grep -q 'from "node:os"' pi-plugins-ecosystem/src/settings.mjs \
	&& grep -q 'expandHome(source, env)' pi-plugins-ecosystem/src/settings.mjs \
	&& grep -q 'resolveSource(decl.source, baseDir, fs.existsSync, env)' pi-plugins-ecosystem/src/settings.mjs; then
	ok "I1:settings" "settings.mjs ~ 展开走 kit expandHome 且 env 透传"
else
	bad "I1:settings" "settings.mjs 仍内联 ~ 展开或 env 未透传"
fi

if ! grep -q 'readJsonFile' web-search/config.ts && grep -q 'readJson<WebSearchConfig>' web-search/config.ts \
	&& grep -q 'invalidConfigFiles' web-search/config.ts; then
	ok "I1:websearch" "web-search/config.ts 走 kit readJson（invalidConfigFiles 保留）"
else
	bad "I1:websearch" "web-search/config.ts 仍有内联 readJsonFile 或丢了 invalidConfigFiles"
fi

if grep -q 'hubConfigDir' pi-hub-status/extensions/pi-hub-status.ts && ! grep -q 'os\.homedir' pi-hub-status/extensions/pi-hub-status.ts \
	&& grep -q '"pi-hub-client"' pi-hub-status/package.json; then
	ok "I1:hubstatus" "pi-hub-status configDir 已合并到 pi-hub-client#hubConfigDir（G5 legacy 清空）"
else
	bad "I1:hubstatus" "pi-hub-status 未走 pi-hub-client#hubConfigDir 或仍内联 configDir"
fi

if ! grep -q '\.pi/plans/' docs/capabilities.md; then
	ok "I1:docs-literal" "docs/capabilities.md 无 .pi/plans/ 字面量"
else
	bad "I1:docs-literal" "docs/capabilities.md 出现 .pi/plans/ 字面量（公开快照会扫）"
fi

# ── 3. G5 内联 pattern 阴性控制：旧内联实现注入临时 root 必红 ─────────
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
BAD="$TMP/bad"
mkdir -p "$BAD/pi-taskboard/src" "$BAD/pi-mailbox/src" "$BAD/pi-plugins-ecosystem/src" "$BAD/web-search" "$BAD/pi-hub-status/extensions" "$BAD/pi-session-registry/src"
printf '{"name":"tmp-bad","private":true,"workspaces":["pi-taskboard","pi-mailbox","pi-plugins-ecosystem","web-search","pi-hub-status","pi-session-registry"]}\n' >"$BAD/package.json"
cat >"$BAD/pi-taskboard/src/pointer.mjs" <<'JS'
export function resolvePointerFile(db, { env = process.env } = {}) {
	const root = env?.PI_TASKBOARD_STATE?.trim() || path.join(env?.PI_CODING_AGENT_DIR || path.join(process.env.HOME || "/", ".pi", "agent"), "state", "taskboard");
	return path.join(root, "POINTER.md");
}
JS
cat >"$BAD/pi-mailbox/src/attachments.ts" <<'JS'
export function uploadsDirs(env = process.env) {
	const home = env.HOME?.trim() || os.homedir();
	return [path.join(agentDir(env), "uploads"), path.join(home, ".cache", "pi-hub", "uploads")];
}
JS
cat >"$BAD/pi-plugins-ecosystem/src/settings.mjs" <<'JS'
export function resolveSource(source, baseDir) {
	const abs = path.isAbsolute(source) ? source : path.resolve(baseDir, source.startsWith("~") ? path.join(os.homedir(), source.slice(1)) : source);
	return abs;
}
JS
cat >"$BAD/web-search/config.ts" <<'JS'
function readJsonFile(path: string): unknown {
	try {
		if (!existsSync(path)) return undefined;
		const text = readFileSync(path, "utf8");
		if (!text.trim()) return undefined;
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}
JS
cat >"$BAD/pi-taskboard/src/config-dir-inline.ts" <<'JS'
export function configDir(env: NodeJS.ProcessEnv): string {
	return env.PI_HUB_CONFIG_DIR?.trim() || path.join(os.homedir(), ".config", "pi-hub");
}
JS
cat >"$BAD/pi-session-registry/src/canon-inline.mjs" <<'JS'
export function canonPath(p, env = process.env) {
	const text = typeof p === "string" ? p : "";
	if (!text) return "";
	try {
		return fs.realpathSync(String(expandHome(text, env)));
	} catch {
		return path.resolve(String(expandHome(text, env)));
	}
}
JS
GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-i1-neg.out"
if run_boxed 120 node tools/boundary-gates.mjs g5 --root "$BAD"; then
	bad "I1:g5-negative" "注入 6 种旧内联写法后 G5 仍绿（阴性控制失效）"
else
	missing=""
	for f in pi-taskboard/src/pointer.mjs pi-mailbox/src/attachments.ts pi-plugins-ecosystem/src/settings.mjs web-search/config.ts pi-taskboard/src/config-dir-inline.ts pi-session-registry/src/canon-inline.mjs; do
		grep -q "FAIL G5:path-json-io $f " "$GATE_LOG" || missing="$missing $f"
	done
	if [ -z "$missing" ]; then
		ok "I1:g5-negative" "6 种旧内联写法全被 path-json-io 判红"
	else
		bad "I1:g5-negative" "阴性控制漏报：$missing"
	fi
fi

# ── 4. G5 阳性控制：薄包装/薄转出/kit owner/已登记例外不误命中 ───────
GOOD="$TMP/good"
mkdir -p "$GOOD/pi-taskboard/src" "$GOOD/pi-mailbox/src" "$GOOD/pi-plugins-ecosystem/src" "$GOOD/web-search" \
	"$GOOD/pi-hub-status/extensions" "$GOOD/pi-plugin-kit"
printf '{"name":"tmp-good","private":true,"workspaces":["pi-taskboard","pi-mailbox","pi-plugins-ecosystem","web-search","pi-hub-status","pi-plugin-kit"]}\n' >"$GOOD/package.json"
cp pi-taskboard/src/pointer.mjs "$GOOD/pi-taskboard/src/pointer.mjs"
cp pi-mailbox/src/attachments.ts "$GOOD/pi-mailbox/src/attachments.ts"
cp pi-plugins-ecosystem/src/settings.mjs "$GOOD/pi-plugins-ecosystem/src/settings.mjs"
cp web-search/config.ts "$GOOD/web-search/config.ts"
cp pi-hub-status/extensions/pi-hub-status.ts "$GOOD/pi-hub-status/extensions/pi-hub-status.ts"
cp pi-plugin-kit/index.mjs "$GOOD/pi-plugin-kit/index.mjs"
cat >"$GOOD/pi-taskboard/src/thin-wrapper.mjs" <<'JS'
import { agentDir, canonPath as kitCanonPath, expandHome, readJson } from "pi-plugin-kit";
export { agentDir, expandHome, readJson };
export function localAgentDir(env = process.env) {
	return agentDir(env);
}
export function localReadJson(file) {
	return readJson(file);
}
export function canonPath(p, env = process.env) {
	return kitCanonPath(p, env);
}
JS
GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-i1-pos.out"
if run_boxed 120 node tools/boundary-gates.mjs g5 --root "$GOOD"; then
	ok "I1:g5-positive" "薄包装/薄转出/kit owner/已登记例外不误命中"
else
	bad "I1:g5-positive" "$(tail -6 "$GATE_LOG" | tr '\n' ' ')"
fi

# ── 5. 相关 5 包测试（用例数不减，测试本身全绿） ──────────────────────
for pkg in pi-taskboard pi-mailbox pi-plugins-ecosystem web-search pi-hub-status; do
	pkgtest "$pkg"
done

finish
