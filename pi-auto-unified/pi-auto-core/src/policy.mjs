/** Pure session inheritance, adoption, and deadline decisions. */
export { inheritPolicyFor, parentSessionOf } from "./session-policy.mjs";
export {
	bgAdoptedAudit,
	bgPruneAudit,
	planAdoptWaiting,
	sessionStartAudit,
	sessionStartPolicy,
	statePruneAudit,
	timerAdoptedAudit,
	timerPruneAudit,
	waitAdoptedAudit,
	withWaitingAdoption,
} from "./session-start.mjs";

/**
 * 等待件条目会不会叫醒/归属这个会话：自己的会话条目 + 显式 `origin:"shared"`；
 * 缺/空 `sessionId` 的 v1 老条目一律不算（避免 `undefined === undefined` / `"" === ""` 误认）。
 * @param {{origin?: string, sessionId?: string} | null | undefined} entry
 * @param {string} sessionId
 * @returns {boolean}
 */
export function isOwnWaitingEntry(entry, sessionId) {
	if (entry?.origin === "shared") return true;
	return Boolean(entry?.sessionId) && entry.sessionId === sessionId;
}

export const DEFAULT_BG_TIMEOUT_MS = 6 * 3_600_000;

/** The reader never invents timestamps; the running poller can supply a safe start for corrupt legacy jobs. */
export function bgDeadlineAt(job, fallbackMs = DEFAULT_BG_TIMEOUT_MS, fallbackStart) {
	const explicit = typeof job.deadlineAt === "string" ? Date.parse(job.deadlineAt) : NaN;
	if (Number.isFinite(explicit)) return explicit;
	const started = typeof job.startedAt === "string" ? Date.parse(job.startedAt) : NaN;
	const base = Number.isFinite(started) ? started : fallbackStart;
	const timeout = Number(job.timeoutMs);
	return base === undefined ? undefined : base + (timeout > 0 ? timeout : fallbackMs);
}
