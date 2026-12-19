import crypto from "node:crypto";

/* ─────────────────────────── 跨包基元：glob / 哈希 / 会话 id / spawn 计数 ─────────────────────────── */

/**
 * glob → RegExp（写保护豁免与 project-rules `pathGlob` 共用的唯一实现）。
 *
 * 语法：`*`（单段内任意字符）、`?`（单段内一个字符）、`**`（任意多段，含 0 段）、**字面量**；
 * 不含字符类/花括号。反斜杠先归一成 `/`；`**` 跨点目录（`node:path.matchesGlob` 会拒绝跨隐藏段，
 * 所以 `**\/generated/**` 在 `~/.cache` 下会失效，这里不采用）。整串锚定，并接受可选的前导 `/`。
 *
 * @param {string} pattern
 * @returns {RegExp}
 */
export function globToRegExp(pattern) {
	const normalized = String(pattern ?? "").split("\\").join("/");
	let source = "";
	for (let i = 0; i < normalized.length; i++) {
		const char = normalized.charAt(i);
		if (char === "*") {
			if (normalized[i + 1] === "*") {
				// `**/` 可消费 0 段：`**/a` 同时匹配 `a` 与 `x/y/a`。
				if (normalized[i + 2] === "/") {
					source += "(?:[^/]+/)*";
					i += 2;
				} else {
					source += ".*";
					i += 1;
				}
				continue;
			}
			source += "[^/]*";
			continue;
		}
		if (char === "?") {
			source += "[^/]";
			continue;
		}
		source += /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
	}
	return new RegExp(`^/?${source}$`);
}

/**
 * sha256 十六进制摘要（小写）。`string` 按 UTF-8 编码，`Uint8Array`（含 `Buffer`）按原始字节；
 * 其它值按 `String(value ?? "")` 兜底（不抛）。
 *
 * @param {string | Uint8Array} value
 * @returns {string}
 */
export function sha256Hex(value) {
	const hash = crypto.createHash("sha256");
	hash.update(typeof value === "string" ? value : value instanceof Uint8Array ? value : String(value ?? ""));
	return hash.digest("hex");
}

/**
 * 规范化 JSON：对象键按字典序排序、数组保序，循环引用替换成 `null`（与 project-rules 旧实现逐字一致）。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
	const seen = new WeakSet();
	const walk = (v) => {
		if (v === null || typeof v !== "object") return v;
		if (seen.has(v)) return null;
		seen.add(v);
		if (Array.isArray(v)) return v.map(walk);
		const out = {};
		for (const key of Object.keys(v).sort()) out[key] = walk(v[key]);
		return out;
	};
	return JSON.stringify(walk(value));
}

/**
 * 从 pi 的 extension ctx 取会话 id：`sessionManager.getSessionId()` 优先，缺失时退回 `ctx.sessionId`；
 * 取不到（含旧 ctx 属性访问抛错）一律返回 `""`，**不抛**。
 *
 * 注：与旧 `sessionIdOf` 的两套兜底（`"unknown"` / `""`）不同，kit 只给 `""`；
 * 需要 `"unknown"` 的调用点自己在调用处兜底。
 *
 * @param {unknown} ctx
 * @returns {string}
 */
export function sessionIdOf(ctx) {
	try {
		const sm = ctx?.sessionManager;
		if (sm && typeof sm.getSessionId === "function") return sm.getSessionId() || "";
	} catch {
		/* 旧 ctx 失效：继续试直接字段 */
	}
	try {
		return typeof ctx?.sessionId === "string" ? ctx.sessionId : "";
	} catch {
		return "";
	}
}

/**
 * 本小时 spawn 次数（纯函数）：跳过 `reused === true` 的记录，`at` 落在 `[now - 3600000, now]` 内计数。
 * `records` 可为任意数组：非对象/数组项、坏项一律跳过（不抛）；非数组输入返回 0。
 *
 * @param {unknown[]} records
 * @param {number} now
 * @returns {number}
 */
export function countSpawnsThisHour(records, now) {
	if (!Array.isArray(records)) return 0;
	const from = now - 60 * 60 * 1000;
	let count = 0;
	for (const record of records) {
		if (!record || typeof record !== "object" || Array.isArray(record)) continue;
		if (record.reused === true) continue;
		const at = Number(record.at ?? 0);
		if (at >= from && at <= now) count += 1;
	}
	return count;
}

/**
 * 命令行参数分词（quote-aware）：`"..."` / `'...'` 内的空白保留并去掉引号，其余按空白切。
 * 正则与旧本地实现（pi-taskboard / pi-peer-agent 的 `parseCommandArgs`）逐字一致；非字符串按空串处理。
 *
 * @param {string} args
 * @returns {string[]}
 */
export function tokenizeCommandArgs(args) {
	const tokens = [];
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
	const text = typeof args === "string" ? args : "";
	let match;
	while ((match = re.exec(text))) tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
	return tokens;
}

/**
 * 文本截断口径：trim 后非空就截到 ≤max 字符，否则 `undefined`（非字符串一律 `undefined`）。
 *
 * @param {unknown} value
 * @param {number} max
 * @returns {string | undefined}
 */
export function clampText(value, max) {
	const text = typeof value === "string" ? value.trim() : "";
	return text ? text.slice(0, max) : undefined;
}

/**
 * 从 env 读一个正毫秒数：trim 后非空、`Number` 有限且 `> 0` 才用，否则回落 `fallbackMs`。
 * 空串必须先判空：`Number("") === 0`，否则「没配」会被读成 0 ms 超时。
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined> | undefined} env
 * @param {string} key
 * @param {number} fallbackMs
 * @returns {number}
 */
export function parseEnvPositiveMs(env, key, fallbackMs) {
	const raw = String(env?.[key] ?? "").trim();
	if (raw === "") return fallbackMs;
	const ms = Number(raw);
	return Number.isFinite(ms) && ms > 0 ? ms : fallbackMs;
}
