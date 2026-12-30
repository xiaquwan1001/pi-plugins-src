/**
 * 进程内的跨扩展共享槽（pi-auto / pi-auto-timer / pi-auto-bg / pi-auto-lease 是独立 L2 扩展，同一宿主进程里协作）：
 *   - 共享 waker：各包各建一个 waker，offer 到同一个槽；唤醒入同一个队列 ⇒ `off` 的 `clear(cwd)` 能清掉
 *     等待件已排队但未投递的消息（跨 kind 合并窗口语义保持）。
 *   - waiting port：timer/bg 注册自己的编译单元，pi-auto 作为会话编排面查询计数/清场/重武装/底栏。
 *   - change listeners / legacy change handler：等待件变化 → pi-auto 刷底栏 + pi-auto-lease 续 lease；
 *     `changeListeners` 多播（逐个隔离抛错），旧 `changeHandler` 字段保留兼容。
 *   - auto control：pi-auto 注册会话控制面（清 keepAlive 等），供同进程其他扩展（pi-agent-handoff 失败分支）用。
 *   - session_start owner：pi-auto 声明自己是等待件对齐（adopt/prune/reconcile/refresh）的唯一编排者，
 *     timer/bg 的 session_start 见到 owner 就跳过自己的兜底编排，避免重复执行与重复审计。
 *   - reconcile 去重：无 owner 时 timer/bg 同装会把同一个 session_start event 对象传给
 *     `reconcileWaitingUnits({ once: event })`；共享槽用 WeakMap 缓存每个 event 对象的结果，只编排一次。
 * 槽挂 `globalThis[Symbol.for(...)]`：从 npm 装的各包各带一份 core 副本时也能共享同一份。
 */
const AUTO_SHARED_SLOT = Symbol.for("pi.auto.runtime.v1");

function slot() {
	const g = globalThis;
	if (!g[AUTO_SHARED_SLOT]) {
		g[AUTO_SHARED_SLOT] = {
			waker: undefined,
			units: {},
			changeHandler: undefined,
			changeListeners: [],
			autoControl: undefined,
			sessionStartOwner: undefined,
			reconcileOnceResults: new WeakMap(),
		};
	}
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

/** 按单元实例共享 scope 兜底；惰性补齐旧版槽，不在槽上保存 ctx 或延长单元寿命。 */
export function waitingUnitFallbacks() {
	const s = slot();
	return (s.waitingUnitFallbacks ??= new WeakMap());
}

export function registerWaitingUnit(kind, unit) {
	slot().units[kind] = unit;
}

export function getWaitingUnit(kind) {
	return slot().units[kind];
}

export function clearWaitingUnit(kind, unit) {
	const s = slot();
	if (!unit || s.units[kind] === unit) delete s.units[kind];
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

/** pi-auto 在扩展初始化时声明 session_start 编排 owner（可传任意 token；释放时按 token 校验）。 */
export function claimSessionStartOwner(owner) {
	slot().sessionStartOwner = owner;
	return true;
}

/** 是否已有 session_start 编排 owner（timer/bg 的 session_start 兜底据此让位）。 */
export function hasSessionStartOwner() {
	return Boolean(slot().sessionStartOwner);
}

/** 释放 owner：不传 token 强制清；传 token 只清自己那一份（不误清新实例的 claim）。 */
export function releaseSessionStartOwner(owner) {
	const s = slot();
	if (!owner || s.sessionStartOwner === owner) s.sessionStartOwner = undefined;
}

/** 共享槽里的 once 结果缓存（跨 npm 副本按 event 对象共享；缺省懒建以兼容旧槽形状）。 */
function reconcileOnceMap() {
	const s = slot();
	if (!(s.reconcileOnceResults instanceof WeakMap)) s.reconcileOnceResults = new WeakMap();
	return s.reconcileOnceResults;
}

/** 取同一 session_start event 对象上次已执行的结果（没有返回 undefined）。 */
export function getReconcileOnceResult(event) {
	return reconcileOnceMap().get(event);
}

/** 记录同一 session_start event 对象的执行结果，供后续同 event 调用直接返回。 */
export function setReconcileOnceResult(event, result) {
	reconcileOnceMap().set(event, result);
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
