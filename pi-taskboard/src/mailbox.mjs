// mailbox.mjs —— mailbox-send 旁路出口（任务终态通知）。
// 不自己解析 mailbox 根、不读 presence：参数拼装/执行/回执与失败词表统一委托 `pi-notify-core`，
// 本文件只保留 taskboard 自己的事件正文、稳定 id 与目标归一化。
import { dispatchMailboxNotification, parseMailboxQueuedReceipt } from "pi-notify-core";

export const FOLLOW_UP_MAX_CHARS = 200;
export const MAILBOX_TIMEOUT_MS = 15_000;
export const NOTIFY_FROM = "taskboard";

const LABEL_RE = /^[a-z][a-z0-9-]{0,15}:[a-z0-9][a-z0-9._-]{0,46}$/;
const SESSION_MAX_CHARS = 128;
const LABEL_MAX_CHARS = 64;

export function mailboxBin(env = process.env) {
	return (env?.PI_TASKBOARD_MAILBOX_BIN ?? "").trim() || "mailbox-send";
}

/** 按字符（码点）截断到 ≤max，避免把中文/emoji 切半。 */
export function truncateChars(text, max = FOLLOW_UP_MAX_CHARS) {
	const chars = Array.from(String(text ?? ""));
	if (chars.length <= max) return chars.join("");
	if (max <= 1) return chars.slice(0, max).join("");
	return `${chars.slice(0, max - 1).join("")}…`;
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

/**
 * 解析 `mailbox-send --queue-if-offline` 的 stdout 回执：`queued id=<id> session=<sid> file=<file>`。
 * 命中 ⇒ `{queued:true, offline:true, ...}`；无回执 ⇒ null（普通在线投递）。
 */
export function parseQueuedReceipt(stdout) {
	return parseMailboxQueuedReceipt(stdout);
}

/** 终态/阻塞通知正文：≤200 字摘要。 */
export function formatNotifyText({ taskId, attempt, event, summary }) {
	const head = `taskboard ${taskId} ${event} (attempt ${attempt}): `;
	const body = String(summary ?? "").replace(/\s+/g, " ").trim() || "(no summary)";
	return truncateChars(`${head}${body}`, FOLLOW_UP_MAX_CHARS);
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

/**
 * 发一条可重放的 taskboard 通知（主路径与 outbox 重试共用同一参数形态）。
 * Q2：`target_kind="session"` 默认追加 `--queue-if-offline`，`queued ...` 回执映射为 `{queued:true, offline:true}`；
 * label 目标不加排队 flag、也不解析 queued 回执（保持不可排队）。
 * 参数拼装/执行/回执由 `pi-notify-core#dispatchMailboxNotification` 统一处理。
 */
export function sendNotificationMessage({ env, id, targetKind, targetValue, text, runFn, timeoutMs }) {
	const isSession = targetKind === "session";
	const target = isSession ? { kind: "session", value: targetValue } : { kind: "label", value: targetValue };
	const event = {
		id,
		source: NOTIFY_FROM,
		kind: "notify",
		from: NOTIFY_FROM,
		text,
		target: isSession ? { sessionId: targetValue } : { label: targetValue },
		// 终态/阻塞是时效性通知：在目标会话的下一个窗口插入，不能等整轮收尾后再排队。
		deliverAs: "steer",
		policy: { queueIfOffline: isSession, pin: true },
	};
	const r = dispatchMailboxNotification(event, {
		env,
		bin: mailboxBin(env),
		timeoutMs: taskboardMailboxTimeoutMs(env, timeoutMs),
		runFn,
		allowQueueReceipt: isSession,
	});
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

/**
 * 终态/blocked 可丢旁路通知：`mailbox-send --session-id|--to <target> --id <id> --pin`，默认以 `steer` 在目标会话的下一个窗口投递（≤200字）。
 * 失败时调用方写持久 outbox（C1），后续由事务写入路径重试，不影响板状态。
 */
export function sendTaskNotification({ env, taskId, attempt, event, version, summary, session, label, runFn, timeoutMs }) {
	const id = `taskboard:${taskId}:${attempt}:${event}:v${version}`;
	const text = formatNotifyText({ taskId, attempt, event, summary });
	const targetKind = session ? "session" : "label";
	const targetValue = session ?? label;
	return sendNotificationMessage({ env, id, targetKind, targetValue, text, runFn, timeoutMs });
}
