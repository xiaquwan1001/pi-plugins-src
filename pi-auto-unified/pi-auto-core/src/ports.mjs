/**
 * 进程内的跨扩展共享槽（pi-auto / pi-auto-timer / pi-auto-bg / pi-auto-lease 是独立 L2 扩展，同一宿主进程里协作）：
 *   - 共享 waker：各包各建一个 waker，offer 到同一个槽；唤醒入同一个队列 ⇒ `off` 的 `clear(cwd)` 能清掉
 *     等待件已排队但未投递的消息（跨 kind 合并窗口语义保持）。
 *   - waiting port：timer/bg 注册自己的编译单元，pi-auto 作为会话编排面查询计数/清场/重武装/底栏。
 *   - change listeners / legacy change handler：等待件变化 → pi-auto 刷底栏 + pi-auto-lease 续 lease；
 *     `changeListeners` 多播（逐个隔离抛错），旧 `changeHandler` 字段保留兼容。
 *   - auto control：pi-auto 注册会话控制面（清 keepAlive 等），供同进程其他扩展（pi-agent-handoff 失败分支）用。
 * 槽挂 `globalThis[Symbol.for(...)]`：从 npm 装的各包各带一份 core 副本时也能共享同一份。
 */
const AUTO_SHARED_SLOT = Symbol.for("pi.auto.runtime.v1");

function slot() {
	const g = globalThis;
	if (!g[AUTO_SHARED_SLOT]) g[AUTO_SHARED_SLOT] = { waker: undefined, units: {}, changeHandler: undefined, changeListeners: [], autoControl: undefined };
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

/**
 * 共享 waker 的 wake 入口：优先用槽上别的扩展提供的 waker，没有就回落自己的。
 * pi-auto-boot / pi-auto-timer / pi-auto-bg 三个扩展原先各写了一份相同的 `(getSharedWaker() ?? ownWaker).wake` lambda。
 * @param {{wake: (message: any) => void}} ownWaker
 * @returns {(message: any) => void}
 */
export function createSharedWake(ownWaker) {
	return (message) => (getSharedWaker() ?? ownWaker).wake(message);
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

/** 注册等待件变化监听：多播、单个抛错不影响其他监听者；返回退订函数。 */
export function addWaitingChangeListener(handler) {
	if (typeof handler !== "function") return () => undefined;
	const s = slot();
	if (!Array.isArray(s.changeListeners)) s.changeListeners = [];
	s.changeListeners.push(handler);
	return () => {
		removeWaitingChangeListener(handler);
	};
}

export function removeWaitingChangeListener(handler) {
	const s = slot();
	if (!Array.isArray(s.changeListeners)) return;
	const index = s.changeListeners.indexOf(handler);
	if (index !== -1) s.changeListeners.splice(index, 1);
}

/** 注册会话控制面（pi-auto 入口调用；同进程扩展经 getAutoControl 取）。 */
export function offerAutoControl(control) {
	slot().autoControl = control;
}

export function getAutoControl() {
	return slot().autoControl;
}

export function clearAutoControl(control) {
	const s = slot();
	if (!control || s.autoControl === control) s.autoControl = undefined;
}

export function notifyWaitingChange() {
	const s = slot();
	// 快照遍历：监听者中途增删不影响本轮，某个监听者抛错不影响其他监听者与旧 changeHandler。
	const listeners = Array.isArray(s.changeListeners) ? [...s.changeListeners] : [];
	for (const listener of listeners) {
		try {
			listener();
		} catch {
			/* 单个监听失败不影响等待件本身与其他监听者 */
		}
	}
	try {
		s.changeHandler?.();
	} catch {
		/* 状态刷新失败不影响等待件本身 */
	}
}
