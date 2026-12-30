import {
	clearSharedWaker,
	clearWaitingUnit,
	createSharedWake,
	getReconcileOnceResult,
	getWaitingUnit,
	hasSessionStartOwner,
	notifyWaitingChange,
	offerSharedWaker,
	registerWaitingUnit,
	waitingUnitFallbacks,
} from "./ports.mjs";
import { reconcileWaitingUnits } from "./reconcile.mjs";
import { sessionStartPolicy } from "./session-start.mjs";
import { createSessionScope } from "./state.mjs";
import { createWaker } from "./wake.mjs";

function updateFallbacks(ctx, own, peer) {
	let sessionId;
	try {
		sessionId = ctx.sessionManager?.getSessionId?.();
	} catch {
		return; // 旧 ctx 已失效，沿用已有兜底。
	}
	for (const fallback of [own, peer]) {
		if (!fallback) continue;
		fallback.sessionId = sessionId ?? fallback.sessionId;
		fallback.startedAt ??= new Date().toISOString();
	}
}

/** 装配一个等待件实例；事件注册、消息注入与单元实现都留给各扩展。 */
export function attachWaitingUnit({ kind, send, createUnit }) {
	const ownWaker = createWaker(send);
	const fallback = {};
	const { selfScope, receiving } = createSessionScope(fallback);
	const unit = createUnit(createSharedWake(ownWaker), notifyWaitingChange, selfScope, receiving);
	const fallbacks = waitingUnitFallbacks();
	fallbacks.set(unit, fallback);
	offerSharedWaker(ownWaker);
	registerWaitingUnit(kind, unit);

	return {
		start(event, ctx) {
			// 晚到的旧实例回调、已经对齐过的旧事件都不能回写当前实例的 scope。
			if (getWaitingUnit(kind) !== unit || getReconcileOnceResult(event)) return;
			const owner = hasSessionStartOwner();
			// 宿主逐个通知；无 owner 时首个回调就会收养两类条目，不能等另一个回调再补 sessionId。
			const peer = owner ? undefined : getWaitingUnit(kind === "timer" ? "bg" : "timer");
			updateFallbacks(ctx, fallback, fallbacks.get(peer));
			if (owner) return;
			const { reason, policy } = sessionStartPolicy(event, ctx);
			reconcileWaitingUnits({ reason, policy, cwd: ctx.cwd, once: event });
		},
		shutdown(event) {
			try {
				if (kind === "timer") unit.dispose(event ?? {});
				else unit.dispose();
			} finally {
				clearWaitingUnit(kind, unit);
				clearSharedWaker(ownWaker);
				ownWaker.dispose();
			}
		},
	};
}
