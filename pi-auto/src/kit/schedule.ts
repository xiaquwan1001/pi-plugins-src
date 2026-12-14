/**
 * 句柄层：到点/周期句柄的**挂载与清理**（`kit` 层，不认识任何 unit）。
 *
 * 为什么单独一层：timer / idle / nudge / night / bg 五种触发源的**判据与状态各不相同**（磁盘权威、
 * 当天预算、固定时刻、rc 文件轮询），不该合并；但「怎么挂句柄」是同一件事 ——
 * `setTimeout`/`setInterval` + 一律 `unref()`（后台提醒不能成为「pi 退不出去」的原因）+ 取消。
 * 此前这段样板在 5 个文件里各写一遍（含 `as unknown as { unref? }` 的 cast）。
 *
 * Node 里 `clearTimeout` 与 `clearInterval` 对 Timeout 句柄等价，所以统一走 `cancel()`。
 *
 * `once` 不在这里实现（A2-F9）：`pi-plugin-kit` 的同名函数语义就是「一次性 + unref」，直接转出，
 * 免得「两个实现 + 零对拍」；`every` / `cancel` 仍留本地（各有自己的下限与空值语义）。
 */

import { audit } from "./paths.ts";

type Handle = ReturnType<typeof setTimeout>;

export { once } from "pi-plugin-kit";

/** 不拖住进程退出。 */
export function unref(handle: Handle | undefined): void {
	(handle as unknown as { unref?: () => void } | undefined)?.unref?.();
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

/**
 * 定时器回调的兜底闸（2026-12-09 事故：pi 会话被残留句柄带崩）。
 *
 * 宿主把「会话已被替换/重载之后仍访问旧 `ctx`」当**致命错误**直接抛出（`assertActive` → 进程退出），
 * 而定时器天然会跨 `newSession`/`/reload` 残留一 tick。会话级句柄已在 `session_shutdown` 撤掉；
 * 这里是第二道防线：回调里任何异常都吞成一条审计，宁可少做一次轻推，也不能把整进程带走。
 */
export function guard(fn: () => void): void {
	try {
		fn();
	} catch (error) {
		audit({ kind: "stale-ctx-skip", error: String(error).slice(0, 240) });
	}
}
