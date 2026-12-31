/**
 * `session_start` 里 adopt / prune / audit 样板的共享纯函数：
 *   - 策略判定：`sessionStartPolicy`（reason 归一 + parentSession + inheritPolicy 一次算好）；
 *   - 收养计划：`planAdoptWaiting`（候选筛选 + 归属改写 + ids/from，供审计载荷用）；
 *   - 审计载荷拼装：`sessionStartAudit` / `waitAdoptedAudit` / `timerAdoptedAudit` / `bgAdoptedAudit` /
 *     `timerPruneAudit` / `bgPruneAudit` / `statePruneAudit`（没内容可报返 null）。
 *
 * 只拼对象、不写盘、不发审计：调用方仍在原位置 `audit(...)`，所以审计顺序、字段与形状逐字不变，
 * 各扩展的 port 调用（adoptWaiting/prune/reconcile/refresh）与顺序也仍由扩展自己决定。
 */
import { inheritPolicyFor, parentSessionOf } from "./session-policy.mjs";

/** `session_start` 的事件/ctx 判据：缺省 reason 归一为 `startup`（与各扩展 `event?.reason ?? "startup"` 同式）。 */
export function sessionStartPolicy(event, ctx) {
	const reason = String(event?.reason ?? "startup");
	const parentSession = parentSessionOf(ctx);
	return { reason, parentSession, policy: inheritPolicyFor(reason, parentSession) };
}

// 两个 unit 的同步收养口都只传目标 ID。把来源限制在这一段调用栈，
// 不让后续定时回调、嵌套启动或异常退出沿用旧来源。未包裹的二参 API 保持兼容。
let adoption;
export function withWaitingAdoption(target, source, run) {
	const outer = adoption;
	adoption = { target, source };
	try {
		return run();
	} finally {
		adoption = outer;
	}
}

/**
 * 收养计划（fork / 交棒）：只改写收养范围内的非共享条目。
 * 无候选时 `entries` 原样返回、`ids`/`from` 为空数组（调用方据此跳过写盘与审计）。
 */
export function planAdoptWaiting(entries, sessionId) {
	const list = Array.isArray(entries) ? entries : [];
	const targets = list.filter((e) => e.origin !== "shared" && Boolean(e.sessionId) && e.sessionId !== sessionId &&
		(!adoption || (adoption.target === sessionId && adoption.source === e.sessionId)));
	const ids = [...new Set(targets.map((e) => e.id))];
	if (!ids.length) return { entries: list, ids: [], from: [] };
	const matched = new Set(targets);
	return {
		entries: list.map((e) => (matched.has(e) ? { ...e, sessionId } : e)),
		ids,
		from: [...new Set(targets.map((e) => e.sessionId))],
	};
}

/** `session-start` 审计载荷（字段与顺序与各扩展内联版一致）。 */
export function sessionStartAudit({ cwd, resumed, sessionId, policy, parentSession }) {
	return {
		kind: "session-start",
		cwd,
		resumed: Boolean(resumed),
		sessionId,
		policy,
		parentSession: parentSession ?? null,
	};
}

/** pi-auto 汇总的收养结果（timer + bg 都 0 条 ⇒ null，不落审计）。 */
export function waitAdoptedAudit(by, { timers = 0, jobs = 0 } = {}, cwd) {
	if (!timers && !jobs) return null;
	return { kind: "wait-adopted", by, timers, jobs, cwd };
}

/** pi-auto-timer 自己的收养审计（带来源会话 `from`）。 */
export function timerAdoptedAudit(by, ids, sessionId, from) {
	return { kind: "timer-adopted", by, ids: [...ids], sessionId, from: [...from] };
}

/** pi-auto-bg 自己的收养审计。 */
export function bgAdoptedAudit(by, ids, sessionId) {
	return { kind: "bg-adopted", by, ids: [...ids], sessionId };
}

/** 死进程计时器残留清理的审计（0 条 ⇒ null）。 */
export function timerPruneAudit(removed, cwd) {
	if (!removed) return null;
	return { kind: "timer-prune", removed, cwd };
}

/** 后台命令孤儿清理的审计（jobs/dirs 都 0 ⇒ null）。 */
export function bgPruneAudit({ jobs = 0, dirs = 0 } = {}, cwd) {
	if (!jobs && !dirs) return null;
	return { kind: "bg-prune", jobs, dirs, cwd };
}

/** 死进程会话状态清理的审计（0 条 ⇒ null）。 */
export function statePruneAudit(removed, cwd) {
	if (!removed) return null;
	return { kind: "state-prune", removed, cwd };
}
