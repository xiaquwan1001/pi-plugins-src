import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { audit, autoRoot, cwdTag, guard, localDate, once, readJson, readState, writeJsonAtomic, type AutoState } from "pi-auto-core";
import { withFileLock } from "pi-plugin-kit";
import { readWaitingEntriesForSession } from "pi-auto-core/contract";
import type { PolicyHooks } from "./model-policy.ts";
import type { SessionRuntime } from "./runtime.ts";

// The daily allowance must outlive /new and be shared by concurrent hosts. Keep
// one small counter per cwd/profile; never extend the public AutoState schema.
function dailyCount(file: string, day: string): number {
	const saved = readJson<{ day: string; used: number }>(file);
	if (!saved && !existsSync(file)) return 0;
	if (!saved || typeof saved.day !== "string" || !Number.isSafeInteger(saved.used) || saved.used < 0) return Infinity;
	return saved.day === day ? saved.used : 0;
}

function claimDaily(file: string, day: string, limit: number): boolean {
	const result = withFileLock(file, { attempts: 1 }, () => {
		const used = dailyCount(file, day);
		return used < limit && writeJsonAtomic(file, { day, used: used + 1 }, { mode: 0o600 });
	});
	return result.locked && result.value;
}

/** Only the main Auto entry schedules profile wakes. A timer never rearms itself. */
export function scheduleModelNudge(rt: SessionRuntime, ctx: ExtensionContext, policy: PolicyHooks, now: AutoState) {
	const model = ctx.model;
	if (!model || !now.keepAlive || rt.idleTimer || rt.nudgeTimer) return;
	const { profileId, idleNudge, errorNudge } = policy.effective(model);
	if (!profileId) return;
	const kind = rt.lastOutcome === "completed" ? "idle" : "error";
	// Repeat the same admission check just before enqueueing: a session, task, queue,
	// model or handoff may have changed since agent_settled. Stale contexts fail closed.
	const canWake = () => {
		try {
			const live = rt.ctxRef;
			if (!live || !rt.state?.keepAlive || live.cwd !== now.cwd || live.sessionManager.getSessionId() !== now.sessionId ||
				live.model?.id !== model.id || live.model.provider !== model.provider || !live.isIdle() ||
				live.hasPendingMessages?.() || rt.ports.wake.pending().length || policy.autoBoundary?.(live) !== "active") return false;
			const disk = readState(process.pid);
			return disk?.sessionId === now.sessionId && disk.keepAlive && disk.cwd === now.cwd &&
				!readWaitingEntriesForSession(process.pid, now.sessionId).length && policy.canNotify(live, kind);
		} catch { return false; }
	};
	if (kind === "error") {
		if (!errorNudge?.enabled || rt.lastOutcome !== "error") return;
		const reason = rt.lastErrorSource === "summary" ? "summary" : rt.modelErrorClass ?? "generic";
		if (reason !== "gateway") {
			audit({ kind: "nudge-skip", reason, profile: profileId, cwd: now.cwd });
			return;
		}
		if (canWake()) rt.scheduleNudge(now, "error", { kind: reason, budget: errorNudge, canWake });
		return;
	}
	if (!idleNudge?.enabled) return;
	const used = now.idleNudges ?? 0;
	const file = join(autoRoot(), "idle-budget", cwdTag(now.cwd) + "-" + profileId + ".json");
	if (used >= idleNudge.maxPerSession || !canWake() || dailyCount(file, localDate()) >= idleNudge.maxPerDay) return;
	const delay = used === 0 ? idleNudge.initialDelayMs : idleNudge.backoffMs[Math.min(used - 1, idleNudge.backoffMs.length - 1)];
	rt.touch(ctx, { idleDueAt: new Date(Date.now() + delay).toISOString() });
	rt.idleTimer = once(delay, () => guard(() => {
		rt.idleTimer = undefined;
		if (!rt.ctxRef || !canWake() || (rt.state?.idleNudges ?? 0) !== used) {
			rt.cancelIdle("invalidated");
			return;
		}
		const day = localDate();
		if (!claimDaily(file, day, idleNudge.maxPerDay)) {
			rt.cancelIdle("budget");
			return;
		}
		rt.touch(rt.ctxRef, { idleNudges: used + 1, idleDate: day, idleDueAt: null });
		rt.wake({ text: idleNudge.text, cwd: now.cwd, kind: "idle", deliverAs: "steer" }, true);
		rt.ports.syncWaiting?.();
		audit({ kind: "idle-nudge", profile: profileId, attempt: used + 1, cwd: now.cwd });
	}));
	rt.ports.syncWaiting?.();
	audit({ kind: "idle-armed", profile: profileId, delayMs: delay, attempt: used + 1, cwd: now.cwd });
}
