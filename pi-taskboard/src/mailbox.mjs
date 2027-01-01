// 任务板只负责通知目标、事件身份与失败词表。文案与投递策略和 peer 共用。
import { dispatchCompletionNotification } from "pi-notify-core";

export const MAILBOX_TIMEOUT_MS = 15_000;

const LABEL_RE = /^[a-z][a-z0-9-]{0,15}:[a-z0-9][a-z0-9._-]{0,46}$/;
const SESSION_MAX_CHARS = 128;
const LABEL_MAX_CHARS = 64;

export function mailboxBin(env = process.env) {
	return (env?.PI_TASKBOARD_MAILBOX_BIN ?? "").trim() || "mailbox-send";
}

export function normalizeNotifySession(raw) {
	if (raw === undefined || raw === null) return { session: null };
	const text = String(raw).trim();
	if (!text) return { session: null };
	if (text.length > SESSION_MAX_CHARS || /[\r\n\t]/.test(text)) {
		return { error: `notify session must be 1..${SESSION_MAX_CHARS} chars without control chars` };
	}
	return { session: text };
}

export function normalizeNotifyLabel(raw) {
	if (raw === undefined || raw === null) return { label: null };
	const text = String(raw).trim();
	if (!text) return { label: null };
	// 形状按小写校验（presence labels 全小写），但保留用户原始写法透传给 mailbox-send（其 --to 内部小写匹配）。
	if (text.length > LABEL_MAX_CHARS || !LABEL_RE.test(text.toLowerCase())) {
		return { error: "notify label must look like <ns>:<value> (e.g. lane:L1)" };
	}
	return { label: text };
}

/**
 * 统一校验 `notifySession` / `notifyLabel` 输入（create 存目标，终态动作可覆盖）。
 * 同时给 session 与 label 时 session 优先（mailbox-send 的 `--session-id` 钉实例更准）。
 */
export function parseNotifyInput(input = {}) {
	const s = normalizeNotifySession(input.notifySession ?? input.notify_session);
	if (s.error) return { error: s.error };
	const l = normalizeNotifyLabel(input.notifyLabel ?? input.notify_label);
	if (l.error) return { error: l.error };
	return { session: s.session, label: l.label };
}

function taskboardMailboxTimeoutMs(env, timeoutMs) {
	const raw = Number(timeoutMs ?? env?.PI_TASKBOARD_MAILBOX_TIMEOUT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : MAILBOX_TIMEOUT_MS;
}

/** pi-notify-core 失败词表 → taskboard 现有事件 detail token。 */
function mapNotifyFailureReason(reason) {
	if (reason === "mailbox_missing") return "mailbox-missing";
	if (reason === "mailbox_failed") return "mailbox-failed";
	if (reason === "timeout") return "timeout";
	// 未知 reason 兜底为 mailbox-failed（与 peer 侧白名单口径一致，避免把内部词表泄漏成事件 detail）。
	return "mailbox-failed";
}

/** 单次 best-effort，稳定 id 由任务版次决定。 */
export function sendTaskNotification({ env, taskId, attempt, event, reviewEventId, intent, version, title, workerSession, session, label, skipReason, runFn, timeoutMs }) {
	const id = `taskboard:${taskId}:${attempt}:${event}:v${version}`;
	const target = session ? { kind: "session", value: session } : { kind: "label", value: label };
	if (skipReason) return { ok: false, skipped: true, reason: skipReason, id, target };
	// Only the detached headless worker can inherit its dispatcher's expired Hub
	// identity. Scope the standalone environment to this callback, not the worker.
	if (session && env?.PI_HUB === "1" && env.PI_HUB_URL && env.PI_TASKBOARD_WORKER === "1" &&
		env.PI_TASKBOARD_TASK_ID === taskId && workerSession && env.PI_TASKBOARD_RUN_ID === workerSession &&
		env.PI_SESSION_ID === workerSession) {
		env = { ...env };
		delete env.PI_HUB;
		delete env.PI_HUB_TOKEN;
	}
	const r = dispatchCompletionNotification({
		id, source: "taskboard", target: session ? { sessionId: session } : { label },
		goal: title, status: reviewEventId ? `review-required (event ${reviewEventId})`
			: intent ? `${event} (${intent})` : event === "blocked" ? "blocking" : event,
		// Inspect the hold, not a previous writer.
		sessionId: reviewEventId || intent ? null : workerSession, taskId,
	}, { env, bin: mailboxBin(env), timeoutMs: taskboardMailboxTimeoutMs(env, timeoutMs), runFn });
	const text = r.text;
	if (r.ok) {
		return {
			ok: true,
			id,
			target,
			text,
			...(r.queued ? { queued: true, offline: true, ...(r.queuedFile ? { queuedFile: r.queuedFile } : {}) } : {}),
		};
	}
	return {
		ok: false,
		id,
		target,
		text,
		reason: mapNotifyFailureReason(r.reason),
		...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
		...(r.message !== undefined ? { message: r.message } : r.error !== undefined ? { message: r.error } : {}),
		...(r.stdout !== undefined ? { stdout: r.stdout } : {}),
		...(r.stderr !== undefined ? { stderr: r.stderr } : {}),
	};
}
