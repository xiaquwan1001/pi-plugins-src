import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { audit, type AutoState, type Waker, type WaitScope } from "pi-auto-core";
import { readState, rehydrateState } from "pi-auto-core/state";
import { bgPruneAudit, timerPruneAudit, waitAdoptedAudit, withWaitingAdoption } from "pi-auto-core/policy";
import { createTimerUnit } from "./timer/index.ts";
import { createBgUnit } from "./bg/index.ts";

// v9 migration only. Never create the v8 slot or manage another extension's resources.
function alreadyLoaded(kind: "timer" | "bg") {
	const legacy = Reflect.get(globalThis, Symbol.for("pi.auto.runtime.v1"));
	if (!legacy?.units?.[kind]) return false;
	audit({ kind: "legacy-unit-loaded", unit: kind, action: "stand-down" });
	return true;
}

export function createWaitingUnits(pi: ExtensionAPI, wake: Waker["wake"], state: () => AutoState | undefined, changed: () => void) {
	// 宿主换实例后先创建单元，session_start 会在 start 前覆盖 pid 状态；只取一次旧快照。
	let previous = readState();
	const scope = () => ({ sessionId: state()?.sessionId ?? "unknown", startedAt: state()?.startedAt ?? "" });
	const receiving = () => state()?.keepAlive !== false;
	const timer = alreadyLoaded("timer") ? undefined : createTimerUnit(pi, wake, changed, scope, receiving);
	const bg = alreadyLoaded("bg") ? undefined : createBgUnit(pi, wake, changed, scope, receiving);
	return {
		timer, bg,
		pending: () => ({ timers: timer?.count() ?? 0, jobs: bg?.count() ?? 0, nextDue: timer?.nextDue() ?? null }),
		statusSegments: () => [...(timer?.statusSegments() ?? []), ...(bg?.statusSegments() ?? [])],
		dropWaiting: (owner: WaitScope & { cwd: string }) => timer?.dropWaiting(owner) ?? { removed: 0, keptShared: 0 },
		dropWaitingJobs: () => bg?.dropWaiting() ?? { stopped: false, jobs: 0 },
		reconcileWaiting() {
			timer?.reconcile();
			bg?.refresh();
		},
		start(reason: string, policy: string, cwd: string) {
			const prior = previous;
			previous = state() ?? null;
			if (policy === "adopt") {
				const target = scope().sessionId;
				const source = prior && prior.sessionId !== "unknown" && target !== "unknown" && rehydrateState(prior, cwd, target)
					? prior.sessionId : undefined;
				const counts = withWaitingAdoption(target, source, () => ({
					timers: timer?.adoptWaiting(reason) ?? 0,
					jobs: bg?.adoptWaiting(reason) ?? 0,
				}));
				const adopted = waitAdoptedAudit(reason, counts, cwd);
				if (adopted) audit(adopted);
			}
			const timers = timerPruneAudit(timer?.prune() ?? 0, cwd);
			if (timers) audit(timers);
			timer?.reconcile();
			const jobs = bgPruneAudit(bg?.prune(), cwd);
			if (jobs) audit(jobs);
			bg?.refresh();
		},
		dispose(event: { reason?: string }) {
			try { timer?.dispose(event); } finally { bg?.dispose(); }
		},
	};
}
