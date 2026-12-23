/**
 * 句柄层：到点/周期句柄的**挂载与清理**（`once`/`every`/`cancel`/`unref` 来自 `pi-plugin-kit`）。
 * 这里只留 `guard()` 的薄包装 —— 它的 `onError` 是 pi-auto 自己的审计口径（`kind:"stale-ctx-skip"`）。
 */
import { guard as kitGuard } from "pi-plugin-kit";
import { audit } from "./paths.mjs";

export { cancel, every, once, unref } from "pi-plugin-kit";

/** 定时器回调的兜底闸：回调里任何异常都吞成一条审计，不把整进程带走。 */
export function guard(fn) {
	kitGuard(fn, (error) => {
		audit({ kind: "stale-ctx-skip", error: String(error).slice(0, 240) });
	});
}
