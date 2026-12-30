import {
	clearSharedWaker,
	clearWaitingUnit,
	createSharedWake,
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

function updateFallbacks(event, ctx, own, peer) {
	let sessionId;
	try {
		sessionId = ctx.sessionManager?.getSessionId?.();
	} catch {
		return; // 旧 ctx 已失效，沿用已有兜底。
	}
	for (const fallback of [own, peer]) {
		if (!fallback) continue;
		// 旧入口也会写编排缓存，但只初始化自己的 scope。按实例记录已收到的事件，
		// 让混装时的首次通知仍能补齐归属，同时拦住迟到的重复通知。
		if (event && typeof event === "object") {
			const seen = (fallback.seenStarts ??= new WeakSet());
			if (seen.has(event)) continue;
			seen.add(event);
		}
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
			if (getWaitingUnit(kind) !== unit || fallback.seenStarts?.has(event)) return;
			const owner = hasSessionStartOwner();
			// 宿主逐个通知；无 owner 时首个回调就会收养两类条目，不能等另一个回调再补 sessionId。
			const peer = owner ? undefined : getWaitingUnit(kind === "timer" ? "bg" : "timer");
			updateFallbacks(event, ctx, fallback, fallbacks.get(peer));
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
