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
 * `once` / `every` / `cancel` / `unref` 的实现在 `pi-plugin-kit`（L0 基元，跨包唯一一份），这里只转出，
 * 保持本包既有 import 路径不变；本文件只留 `guard()` 的薄包装 —— 它的 `onError` 是 pi-auto 自己的
 * 审计口径（`kind:"stale-ctx-skip"`），归本包注入。
 */

import { guard as kitGuard } from "pi-plugin-kit";
import { audit } from "./paths.ts";

export { cancel, every, once, unref } from "pi-plugin-kit";

/**
 * 定时器回调的兜底闸（2026-12-09 事故：pi 会话被残留句柄带崩）。
 *
 * 宿主把「会话已被替换/重载之后仍访问旧 `ctx`」当**致命错误**直接抛出（`assertActive` → 进程退出），
 * 而定时器天然会跨 `newSession`/`/reload` 残留一 tick。会话级句柄已在 `session_shutdown` 撤掉；
 * 这里是第二道防线：回调里任何异常都吞成一条审计，宁可少做一次轻推，也不能把整进程带走。
 * 捕获与不外泄由 kit 的 `guard(fn, onError)` 负责，这里只注入审计回调。
 */
export function guard(fn: () => void): void {
	kitGuard(fn, (error) => {
		audit({ kind: "stale-ctx-skip", error: String(error).slice(0, 240) });
	});
}
