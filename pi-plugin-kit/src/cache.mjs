import { fileMtimeMs } from "./paths.mjs";

/* ─────────────────────────── 通用基元：文件 mtime 指纹 + 进程内快照缓存 ─────────────────────────── */

/**
 * 路径列表的 mtime 指纹：逐个取 `mtimeOf(path)`，缺文件/读不到记 `"-"`，按原顺序用 `"|"` 拼接。
 * 任何文件出现/消失/mtime 变化都会得到不同指纹。不缓存、不抛（`mtimeOf` 自身不抛时）。
 *
 * @param {readonly string[]} paths
 * @param {(path: string) => number | undefined} [mtimeOf] 默认 `fileMtimeMs`
 * @returns {string}
 */
export function fileFingerprint(paths, mtimeOf = fileMtimeMs) {
	return paths.map((path) => mtimeOf(path) ?? "-").join("|");
}

/**
 * 实例级「key + 指纹」快照缓存工厂（**不**是模块级单例：状态全在返回的实例里）。
 *
 * 取数语义（`get(ctx)`）：
 *   1. 已有快照、key 与上次相同、`minIntervalMs > 0` 且 `now() - checkedAt < minIntervalMs`
 *      ⇒ 直接返回缓存（节流窗口内连指纹都不重算）；
 *   2. 否则算 `fingerprint(ctx)`；首次 / key 变 / 指纹变 ⇒ `load(ctx)` 并更新快照；
 *   3. 更新 `currentKey` 与 `checkedAt`。
 * `minIntervalMs: 0`（默认）不节流：每次调用都算指纹，变了才重读。
 *
 * `invalidate()` 清掉快照与节流时间戳，下一次 `get` 必然重读。
 * `load` 抛错时原样向上抛，快照与 `checkedAt` 不更新（错误策略由调用方决定）。
 *
 * @template T
 * @template C
 * @param {{
 *   key?: (ctx: C) => string,
 *   fingerprint: (ctx: C) => string,
 *   load: (ctx: C) => T,
 *   now?: () => number,
 *   minIntervalMs?: number,
 * }} options
 * @returns {{ get: (ctx: C) => T, invalidate: () => void }}
 */
export function createFingerprintCache(options) {
	const { fingerprint, load, now = () => Date.now(), minIntervalMs = 0 } = options;
	const key = options.key ?? ((ctx) => ctx?.cwd ?? "");
	let hasValue = false;
	let value;
	let currentKey;
	let currentFingerprint;
	let checkedAt = Number.NEGATIVE_INFINITY;

	return {
		get(ctx) {
			const nowMs = now();
			const nextKey = key(ctx);
			if (hasValue && currentKey === nextKey && minIntervalMs > 0 && nowMs - checkedAt < minIntervalMs) {
				return value;
			}

			const nextFingerprint = fingerprint(ctx);
			if (!hasValue || currentKey !== nextKey || currentFingerprint !== nextFingerprint) {
				const nextValue = load(ctx);
				value = nextValue;
				hasValue = true;
				currentFingerprint = nextFingerprint;
			}
			currentKey = nextKey;
			checkedAt = nowMs;
			return value;
		},
		invalidate() {
			hasValue = false;
			value = undefined;
			currentKey = undefined;
			currentFingerprint = undefined;
			checkedAt = Number.NEGATIVE_INFINITY;
		},
	};
}
