/**
 * 进程内的跨扩展共享槽（pi-auto / pi-auto-timer / pi-auto-bg 是三个独立 L2 扩展，同一宿主进程里协作）：
 *   - 共享 waker：三包各建一个 waker，offer 到同一个槽；唤醒入同一个队列 ⇒ `off` 的 `clear(cwd)` 能清掉
 *     等待件已排队但未投递的消息（跨 kind 合并窗口语义保持）。
 *   - waiting port：timer/bg 注册自己的编译单元，pi-auto 作为会话编排面查询计数/清场/重武装/底栏。
 *   - change handler：等待件变化 → pi-auto 刷底栏 + 续 lease。
 * 槽挂 `globalThis[Symbol.for(...)]`：从 npm 装的各包各带一份 core 副本时也能共享同一份。
 */
const AUTO_SHARED_SLOT = Symbol.for("pi.auto.runtime.v1");

function slot() {
	const g = globalThis;
	if (!g[AUTO_SHARED_SLOT]) g[AUTO_SHARED_SLOT] = { waker: undefined, units: {}, changeHandler: undefined };
	return g[AUTO_SHARED_SLOT];
}

export function offerSharedWaker(waker) {
	slot().waker = waker;
}

export function getSharedWaker() {
	return slot().waker;
}

export function clearSharedWaker(waker) {
	const s = slot();
	if (!waker || s.waker === waker) s.waker = undefined;
}

export function registerWaitingUnit(kind, unit) {
	slot().units[kind] = unit;
}

export function getWaitingUnit(kind) {
	return slot().units[kind];
}

export function clearWaitingUnit(kind, unit) {
	const s = slot();
	if (s.units[kind] === unit) delete s.units[kind];
}

export function setWaitingChangeHandler(handler) {
	slot().changeHandler = handler;
}

export function clearWaitingChangeHandler(handler) {
	const s = slot();
	if (handler && s.changeHandler === handler) s.changeHandler = undefined;
}

export function notifyWaitingChange() {
	try {
		slot().changeHandler?.();
	} catch {
		/* 状态刷新失败不影响等待件本身 */
	}
}
