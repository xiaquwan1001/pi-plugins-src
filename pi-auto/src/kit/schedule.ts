/**
 * 句柄层：到点/周期句柄的**挂载与清理**（`kit` 层，不认识任何 unit）。
 *
 * 为什么单独一层：timer / idle / nudge / night / bg 五种触发源的**判据与状态各不相同**（磁盘权威、
 * 当天预算、固定时刻、rc 文件轮询），不该合并；但「怎么挂句柄」是同一件事 ——
 * `setTimeout`/`setInterval` + 一律 `unref()`（后台提醒不能成为「pi 退不出去」的原因）+ 取消。
 * 此前这段样板在 5 个文件里各写一遍（含 `as unknown as { unref? }` 的 cast）。
 *
 * Node 里 `clearTimeout` 与 `clearInterval` 对 Timeout 句柄等价，所以统一走 `cancel()`。
 */

type Handle = ReturnType<typeof setTimeout>;

/** 不拖住进程退出。 */
export function unref(handle: Handle | undefined): void {
	(handle as unknown as { unref?: () => void } | undefined)?.unref?.();
}

/** 一次性到点。`delayMs < 0` 视为 0（到点即触发）。 */
export function once(delayMs: number, fn: () => void): Handle {
	const handle = setTimeout(fn, Math.max(0, delayMs));
	unref(handle);
	return handle;
}

/** 周期轮询（`intervalMs` 下限 1ms）。 */
export function every(intervalMs: number, fn: () => void): Handle {
	const handle = setInterval(fn, Math.max(1, intervalMs));
	unref(handle);
	return handle;
}

/** 取消句柄（`setTimeout` / `setInterval` 都认；空值安全）。 */
export function cancel(handle: Handle | undefined): void {
	if (handle) clearTimeout(handle);
}
