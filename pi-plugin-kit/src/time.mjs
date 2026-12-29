/**
 * POSIX 单引号转义（拼 shell 命令用）。
 *
 * @param {string} value
 * @returns {string}
 */
export function shellQuote(value) {
	return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * `setTimeout` / `setInterval` 的 32 位有符号毫秒上限（2^31-1）。
 *
 * Node 会把超过该值的延时钳成 1ms（不是等到天荒地老，而是变成忙轮询）。所有把时长交给
 * 定时器原语的地方都必须用它 clamp；解析出的时长也按同一上限夹紧。
 */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * 「多久之后」相对时长解析（`auto_timer` 与 `PI_AUTO_IDLE_NUDGE` 共用一份口径）。
 *
 * 只吃相对时长；绝对时点请用 systemd timer + `mailbox-send`（不要在会话里挂一个跨进程的钟）。
 * 中文/英文单位都收，全角字符先归一化、开头的 `+` 去掉、大小写不敏感；认不出来直接抛（编程错误，不静默）。
 *
 * @param {string} raw
 * @param {Date} [now] 默认现在
 * @returns {Date}
 */
export function parseAfter(raw, now = new Date()) {
	const s = String(raw ?? "")
		.trim()
		.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
		.replace(/^\+/, "")
		.toLowerCase();
	const m =
		/^(\d+)\s*(毫秒|秒钟|秒|分钟|分|小时|钟头|天|ms|s|sec|secs|second|seconds|min|mins|minute|minutes|m|h|hr|hrs|hour|hours|d|day|days)$/.exec(
			s,
		);
	if (!m) throw new Error(`认不出时长：${raw}（例：25m / 90s / 2h / 150min）`);
	const n = Number(m[1]);
	const u = m[2];
	const ms = /^(ms|毫秒)/.test(u)
		? 1
		: /^(s|sec|second)/.test(u) || /秒/.test(u)
			? 1_000
			: /^(m|min|minute)/.test(u) || /分/.test(u)
				? 60_000
				: /^(h|hr|hour)/.test(u) || /小时|钟头/.test(u)
					? 3_600_000
					: 86_400_000;
	return new Date(now.getTime() + n * ms);
}

/**
 * 严格时长解析：`<正整数><单位>` → 毫秒；认不出返回 `null`（不抛）。
 *
 * 口径（与 taskboard `boot.mjs` 迁入前逐字一致，是窄口径，不是 `parseAfter` 的宽松口径）：
 * 只吃 `^(\d+)(s|m|h|d)$`（大小写不敏感，允许首尾空白因 `trim()`，**不**吃内部空格/中文/全角/前导 `+`/`min` 这类长单位）；
 * `0s` → `0`；乘出来不是安全整数的（溢出）→ `null`。
 *
 * @param {unknown} text
 * @returns {number | null}
 */
export function parseDurationMs(text) {
	const match = /^(\d+)(s|m|h|d)$/i.exec(String(text ?? "").trim());
	if (!match) return null;
	const unit = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 }[match[2].toLowerCase()];
	const value = Number(match[1]) * unit;
	return Number.isSafeInteger(value) ? Math.min(value, MAX_TIMEOUT_MS) : null;
}

/**
 * 一次性定时器：`ms < 0` 视为 0，句柄 `unref()`（后台提醒不拖住进程退出）。
 * 返回 `setTimeout` 句柄，取消用 `clearTimeout`。
 *
 * @param {number} ms
 * @param {() => void} fn
 * @returns {ReturnType<typeof setTimeout>}
 */
export function once(ms, fn) {
	const delay = Math.min(MAX_TIMEOUT_MS, Math.max(0, Number(ms) || 0));
	const handle = setTimeout(fn, delay);
	handle.unref?.();
	return handle;
}

/**
 * 不拖住进程退出（`setTimeout` / `setInterval` 句柄都认；空值安全）。
 *
 * @param {{ unref?: () => void } | undefined | null} [handle]
 * @returns {void}
 */
export function unref(handle) {
	handle?.unref?.();
}

/**
 * 周期轮询（`intervalMs` 下限 1ms，句柄一律 `unref()`）。取消用 `cancel(handle)`。
 *
 * @param {number} intervalMs
 * @param {() => void} fn
 * @returns {ReturnType<typeof setTimeout>}
 */
export function every(intervalMs, fn) {
	const interval = Math.min(MAX_TIMEOUT_MS, Math.max(1, intervalMs));
	const handle = setInterval(fn, interval);
	unref(handle);
	return handle;
}

/**
 * 取消句柄（`setTimeout` / `setInterval` 都认，Node 里 `clearTimeout` 对两者等价；空值安全）。
 *
 * @param {ReturnType<typeof setTimeout> | undefined | null} [handle]
 * @returns {void}
 */
export function cancel(handle) {
	if (handle) clearTimeout(handle);
}

/**
 * 定时器回调的兜底闸（2026-12-09 事故：pi 会话被残留句柄带崩）。
 *
 * 捕获 `fn` 抛出的任何异常并交给 `onError(error)`（缺省空操作）；`onError` 自己再抛也吞掉，
 * 保证异常绝不抛回定时器回调（宿主会把「旧 ctx 被访问」当致命错误直接杀进程）。
 *
 * @param {() => void} fn
 * @param {(error: unknown) => void} [onError]
 * @returns {void}
 */
export function guard(fn, onError) {
	try {
		fn();
	} catch (error) {
		try {
			onError?.(error);
		} catch {
			/* 兜底回调自己抛错也不许外泄 */
		}
	}
}

/**
 * 本地日历日 `YYYY-MM-DD`（按天计数的口径；别用 UTC 的 `toISOString`）。
 *
 * @param {Date} [d] 默认现在
 * @returns {string}
 */
export function localDate(d = new Date()) {
	const off = d.getTimezoneOffset() * 60_000;
	return new Date(d.getTime() - off).toISOString().slice(0, 10);
}
