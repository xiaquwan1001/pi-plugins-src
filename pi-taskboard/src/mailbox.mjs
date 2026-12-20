// mailbox.mjs —— mailbox-send 旁路出口（任务终态通知 + pump 复用空闲会话）。
// 不自己解析 mailbox 根、不读 presence：一律经 `mailbox-send` CLI（契约出口）。
// 这样既不引入第二套 mailboxRoot，也不新增 mailbox 根读方（docs/ownership.md 的读者表不变）。
import { spawnSync } from "node:child_process";

import { canonPath } from "pi-plugin-kit";
import { pickReusablePeer } from "pi-session-registry/lib";

export const FOLLOW_UP_MAX_CHARS = 200;
export const MAILBOX_TIMEOUT_MS = 15_000;
export const NOTIFY_FROM = "taskboard";
/** Q2：`target_kind="session"` 的通知/复用投递默认带离线排队（label 目标保持不可排队）。 */
export const QUEUE_IF_OFFLINE_FLAG = "--queue-if-offline";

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

function runMailbox(env, args, opts = {}) {
	const bin = opts.bin ?? mailboxBin(env);
	const timeoutRaw = Number(opts.timeoutMs ?? env?.PI_TASKBOARD_MAILBOX_TIMEOUT_MS);
	const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : MAILBOX_TIMEOUT_MS;
	if (typeof opts.runFn === "function") {
		try {
			const r = opts.runFn(bin, args) ?? {};
			const status = r.status ?? null;
			const stdout = String(r.stdout ?? "");
			const stderr = String(r.stderr ?? "");
			if (r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM") {
				return { ok: false, reason: "timeout", timedOut: true, message: "mailbox-send timed out", stdout, stderr };
			}
			if (r.error?.code === "ENOENT") {
				return { ok: false, reason: "mailbox-missing", message: `mailbox-send not found (${bin})`, stdout, stderr };
			}
			if (status !== 0) {
				return {
					ok: false,
					reason: "mailbox-failed",
					exitCode: status,
					message: `mailbox-send exited ${status ?? "error"}${stderr.trim() ? `: ${stderr.trim().split("\n")[0].slice(0, 200)}` : ""}`,
					stdout,
					stderr,
				};
			}
			return { ok: true, stdout, stderr };
		} catch (error) {
			return { ok: false, reason: "mailbox-failed", message: String(error?.message ?? error) };
		}
	}
	let r;
	try {
		r = spawnSync(bin, args, { encoding: "utf8", env, timeout: timeoutMs, killSignal: "SIGTERM", stdio: ["ignore", "pipe", "pipe"] });
	} catch (error) {
		return { ok: false, reason: "mailbox-failed", message: String(error?.message ?? error) };
	}
	const stdout = String(r.stdout ?? "");
	const stderr = String(r.stderr ?? "");
	if (r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM") {
		return { ok: false, reason: "timeout", timedOut: true, message: "mailbox-send timed out", stdout, stderr };
	}
	if (r.error?.code === "ENOENT") {
		return { ok: false, reason: "mailbox-missing", message: `mailbox-send not found (${bin})`, stdout, stderr };
	}
	if (r.status !== 0) {
		return {
			ok: false,
			reason: "mailbox-failed",
			exitCode: r.status,
			message: `mailbox-send exited ${r.status ?? "error"}${stderr.trim() ? `: ${stderr.trim().split("\n")[0].slice(0, 200)}` : ""}`,
			stdout,
			stderr,
		};
	}
	return { ok: true, stdout, stderr };
}

/**
 * 解析 `mailbox-send --queue-if-offline` 的 stdout 回执：`queued id=<id> session=<sid> file=<file>`。
 * 命中 ⇒ `{queued:true, offline:true, ...}`；无回执 ⇒ null（普通在线投递）。
 */
export function parseQueuedReceipt(stdout) {
	const line = String(stdout ?? "")
		.split(/\r?\n/)
		.map((l) => l.trim())
		.find((l) => /^queued\b/.test(l));
	if (!line) return null;
	const field = (name) => {
		const m = new RegExp(`(?:^|\\s)${name}=(\\S+)`).exec(line);
		return m ? m[1] : undefined;
	};
	return { queued: true, offline: true, queuedId: field("id"), queuedSessionId: field("session"), queuedFile: field("file") };
}

/** 终态/阻塞通知正文：≤200 字摘要。 */
export function formatNotifyText({ taskId, attempt, event, summary }) {
	const head = `taskboard ${taskId} ${event} (attempt ${attempt}): `;
	const body = String(summary ?? "").replace(/\s+/g, " ").trim() || "(no summary)";
	return truncateChars(`${head}${body}`, FOLLOW_UP_MAX_CHARS);
}

/**
 * 发一条可重放的 taskboard 通知（主路径与 outbox 重试共用同一参数形态）。
 * Q2：`target_kind="session"` 默认追加 `--queue-if-offline`，`queued ...` 回执映射为 `{queued:true, offline:true}`；
 * label 目标不加排队 flag、也不解析 queued 回执（保持不可排队）。
 */
export function sendNotificationMessage({ env, id, targetKind, targetValue, text, runFn, timeoutMs }) {
	const target = targetKind === "session" ? { kind: "session", value: targetValue } : { kind: "label", value: targetValue };
	const args =
		targetKind === "session"
			? ["--session-id", targetValue, "--from", NOTIFY_FROM, "--id", id, "--pin", "--follow-up", text, QUEUE_IF_OFFLINE_FLAG]
			: ["--to", targetValue, "--from", NOTIFY_FROM, "--id", id, "--pin", "--follow-up", text];
	const r = runMailbox(env, args, { runFn, timeoutMs });
	const receipt = r.ok && targetKind === "session" ? parseQueuedReceipt(r.stdout) : null;
	return {
		ok: r.ok,
		id,
		target,
		text,
		...(receipt ? { queued: true, offline: true, ...(receipt.queuedFile ? { queuedFile: receipt.queuedFile } : {}) } : {}),
		...(r.ok ? {} : { reason: r.reason, exitCode: r.exitCode, message: r.message }),
	};
}

/**
 * 终态/blocked 可丢旁路通知：`mailbox-send --session-id|--to <target> --id <id> --pin --follow-up <≤200字>`。
 * 失败时调用方写持久 outbox（C1）由 pump 退避重试，不影响板状态。
 */
export function sendTaskNotification({ env, taskId, attempt, event, version, summary, session, label, runFn, timeoutMs }) {
	const id = `taskboard:${taskId}:${attempt}:${event}:v${version}`;
	const text = formatNotifyText({ taskId, attempt, event, summary });
	const targetKind = session ? "session" : "label";
	const targetValue = session ?? label;
	return sendNotificationMessage({ env, id, targetKind, targetValue, text, runFn, timeoutMs });
}

/** 读在线名册（经 `mailbox-send --list --json`，不自己读 presence）。失败 = 没有可复用目标。 */
export function listMailboxPeers(env = process.env, opts = {}) {
	const r = runMailbox(env, ["--list", "--json"], opts);
	if (!r.ok) return { ok: false, reason: r.reason, message: r.message, peers: [] };
	let parsed;
	try {
		parsed = JSON.parse(String(r.stdout ?? "").trim() || "[]");
	} catch (error) {
		return { ok: false, reason: "mailbox-bad-json", message: String(error?.message ?? error), peers: [] };
	}
	if (!Array.isArray(parsed)) return { ok: false, reason: "mailbox-bad-json", message: "expected JSON array", peers: [] };
	return { ok: true, peers: parsed };
}

/**
 * 选同 cwd 的空闲真·平级会话：判据唯一实现在 `pi-session-registry/lib#pickReusablePeer`
 * （与 pi-peer-agent 同一份）；这里只保留 taskboard 的参数位次与 cwd 归一化。
 * - 空 cwd 没法比对 ⇒ 没有可复用目标（`null`）；
 * - 其余判据（busy 严格 false / 排除 self / 子代理归档 / 自动化托管 / excludeSessionIds / 必须有
 *   sessionId / cwd realpath 精确匹配）由 registry 统一判。
 */
export function reusableSessionFor(peers, cwd, excludeSessionIds = new Set(), env = process.env) {
	const target = canonPath(cwd, env);
	if (!target) return null;
	return pickReusablePeer(peers, { cwd: target, excludeSessionIds, env });
}

/**
 * pump 复用投递：`mailbox-send --session-id <sid> --id taskboard:dispatch:<task>:<attempt>:<token8> --pin --follow-up <brief> --queue-if-offline`。
 * 不依赖 `pi-peer-agent --reuse-live`（那条路径不带幂等 id）。
 * token8 取本次 reservation token 前 8 位：同一 reservation 重放幂等不变，新 reservation 换 id。
 * Q2：session 目标默认 `--queue-if-offline`；`queued ...` 回执映射 `{queued:true, offline:true}`。
 */
export function sendReuseDispatch({ env, sessionId, taskId, attempt, reservationToken, brief, runFn, timeoutMs }) {
	const token8 = String(reservationToken ?? "").slice(0, 8);
	const id = `taskboard:dispatch:${taskId}:${attempt}:${token8}`;
	const args = ["--session-id", sessionId, "--from", NOTIFY_FROM, "--id", id, "--pin", "--follow-up", brief, QUEUE_IF_OFFLINE_FLAG];
	const r = runMailbox(env, args, { runFn, timeoutMs });
	const receipt = r.ok ? parseQueuedReceipt(r.stdout) : null;
	return {
		ok: r.ok,
		id,
		...(receipt ? { queued: true, offline: true, ...(receipt.queuedFile ? { queuedFile: receipt.queuedFile } : {}) } : {}),
		...(r.ok ? {} : { reason: r.reason, timedOut: r.timedOut === true, exitCode: r.exitCode, message: r.message }),
	};
}
