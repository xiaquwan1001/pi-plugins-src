/**
 * `session_start` 等待件对齐的单一入口：policy==="adopt" 时按 timer → bg 收养，
 * 随后 timer prune/reconcile、bg prune/refresh；审计 kind/字段/顺序与原先各扩展内联版逐字一致。
 *
 * 不负责 pi-auto 自己的 state prune / notifyWaitingChange / rearmAfterStart（仍由 pi-auto 入口编排）。
 * unit 缺失（未装对应扩展）时安全跳过；拿不到 unit 时不写任何审计（返回 0 计数）。
 *
 * `once`：传同一个 session_start event 对象时只执行一次并缓存/复用结果（跨 core 副本经共享槽 WeakMap 共享），
 * 用于 timer/bg 同装但无 pi-auto owner 时避免各自兜底双跑；缺省不去重。
 */
import { audit } from "./paths.mjs";
import { getReconcileOnceResult, getWaitingUnit, setReconcileOnceResult } from "./ports.mjs";
import { bgPruneAudit, timerPruneAudit, waitAdoptedAudit } from "./session-start.mjs";

function timerUnit() {
	return getWaitingUnit("timer");
}

function bgUnit() {
	return getWaitingUnit("bg");
}

/**
 * @param {{reason?: string, policy?: string, cwd?: string, once?: object | null}} [input]
 * @returns {{adoptedTimers: number, adoptedJobs: number, timerPruned: number, bgPruned: {jobs: number, dirs: number}}}
 */
export function reconcileWaitingUnits({ reason = "startup", policy = "none", cwd = "", once } = {}) {
	const onceKey = once && typeof once === "object" ? once : undefined;
	if (onceKey) {
		const cached = getReconcileOnceResult(onceKey);
		if (cached) return cached;
	}
	const timer = timerUnit();
	const bg = bgUnit();
	let adoptedTimers = 0;
	let adoptedJobs = 0;
	if (policy === "adopt") {
		if (typeof timer?.adoptWaiting === "function") adoptedTimers = Number(timer.adoptWaiting(reason)) || 0;
		if (typeof bg?.adoptWaiting === "function") adoptedJobs = Number(bg.adoptWaiting(reason)) || 0;
		const adoptedAudit = waitAdoptedAudit(reason, { timers: adoptedTimers, jobs: adoptedJobs }, cwd);
		if (adoptedAudit) audit(adoptedAudit);
	}

	const timerPruned = typeof timer?.prune === "function" ? Number(timer.prune()) || 0 : 0;
	const timerPrune = timerPruneAudit(timerPruned, cwd);
	if (timerPrune) audit(timerPrune);
	if (typeof timer?.reconcile === "function") timer.reconcile();

	const bgPruned = typeof bg?.prune === "function" ? bg.prune() ?? { jobs: 0, dirs: 0 } : { jobs: 0, dirs: 0 };
	const bgPrune = bgPruneAudit(bgPruned, cwd);
	if (bgPrune) audit(bgPrune);
	if (typeof bg?.refresh === "function") bg.refresh();

	const result = { adoptedTimers, adoptedJobs, timerPruned, bgPruned };
	if (onceKey) setReconcileOnceResult(onceKey, result);
	return result;
}
