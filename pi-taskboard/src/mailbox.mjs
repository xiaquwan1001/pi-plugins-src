// mailbox.mjs —— mailbox-send 旁路出口（任务终态通知 + pump 复用空闲会话）。
// 不自己解析 mailbox 根、不读 presence：一律经 `mailbox-send` CLI（契约出口）。
// 这样既不引入第二套 mailboxRoot，也不新增 mailbox 根读方（docs/ownership.md 的读者表不变）。
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

import { expandHome } from "./paths.mjs";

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

/** 终态/阻塞通知正文：≤200 字摘要。 */
export function formatNotifyText({ taskId, attempt, event, summary }) {
	const head = `taskboard ${taskId} ${event} (attempt ${attempt}): `;
	const body = String(summary ?? "").replace(/\s+/g, " ").trim() || "(no summary)";
	return truncateChars(`${head}${body}`, FOLLOW_UP_MAX_CHARS);
}

/**
 * 终态/blocked 的可丢旁路通知：`mailbox-send --session-id|--to <target> --id <id> --pin --follow-up <≤200字>`。
 * 失败/目标已换实例只由调用方记 event，不重试、不影响板状态。
 */
export function sendTaskNotification({ env, taskId, attempt, event, version, summary, session, label, runFn, timeoutMs }) {
	const id = `taskboard:${taskId}:${attempt}:${event}:v${version}`;
	const text = formatNotifyText({ taskId, attempt, event, summary });
	const target = session ? { kind: "session", value: session } : { kind: "label", value: label };
	const args = session
		? ["--session-id", session, "--from", NOTIFY_FROM, "--id", id, "--pin", "--follow-up", text]
		: ["--to", label, "--from", NOTIFY_FROM, "--id", id, "--pin", "--follow-up", text];
	const r = runMailbox(env, args, { runFn, timeoutMs });
	return {
		ok: r.ok,
		id,
		target,
		text,
		...(r.ok ? {} : { reason: r.reason, exitCode: r.exitCode, message: r.message }),
	};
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

function canonCwd(p, env = process.env) {
	const text = typeof p === "string" ? p : "";
	if (!text) return "";
	try {
		return fs.realpathSync(expandHome(text, env));
	} catch {
		return path.resolve(String(expandHome(text, env)));
	}
}

/** 与 pi-peer-agent 同判据：子代理 run 归档不是平级会话。 */
export function isSubagentRunSessionFile(file) {
	const text = typeof file === "string" ? file : "";
	if (!text) return false;
	return text.split(path.sep).some((part) => part === "subagent-artifacts" || /^run-\d+$/.test(part));
}

/**
 * 选同 cwd 的空闲真·平级会话：
 * - `busy` 必须**严格等于 false**（缺失/未知不当作空闲，`busy:true` 跳过）；
 * - 排除本会话（`self:true`）、子代理 run 归档、自动化托管会话（`boot:true` / `bootSession` 非空——
 *   值班/专门调度的启动器会话不是 worker，mailbox 默认发送面也跳过它们）；
 * - 排除 `excludeSessionIds`（调用方传入：本拍已用，以及 taskboard 已派发/参与过/创建过任务的会话——
 *   不允许把任务再派给已经发过一次的不活跃会话或调度者会话）；
 * - 必须有 `sessionId`（按 `--session-id` 钉实例投递）；
 * - cwd 按 realpath 精确匹配。
 */
export function reusableSessionFor(peers, cwd, excludeSessionIds = new Set(), env = process.env) {
	const target = canonCwd(cwd, env);
	if (!target) return null;
	for (const entry of Array.isArray(peers) ? peers : []) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		if (entry.self === true) continue;
		if (entry.busy !== false) continue;
		if (entry.boot === true) continue;
		if (typeof entry.bootSession === "string" && entry.bootSession.trim() !== "") continue;
		const pid = Number(entry.pid);
		if (!Number.isInteger(pid) || pid <= 0) continue;
		const sessionId = typeof entry.sessionId === "string" ? entry.sessionId.trim() : "";
		if (!sessionId) continue;
		if (excludeSessionIds.has(sessionId)) continue;
		if (isSubagentRunSessionFile(entry.sessionFile)) continue;
		if (canonCwd(entry.cwd, env) !== target) continue;
		return {
			pid,
			sessionId,
			cwd: String(entry.cwd ?? ""),
			labels: Array.isArray(entry.labels) ? entry.labels.map((l) => String(l)) : [],
		};
	}
	return null;
}

/**
 * pump 复用投递：`mailbox-send --session-id <sid> --id taskboard:dispatch:<task>:<attempt>:<token8> --pin --follow-up <brief>`。
 * 不依赖 `pi-peer-agent --reuse-live`（那条路径不带幂等 id）。
 * token8 取本次 reservation token 前 8 位：同一 reservation 重放幂等不变，新 reservation 换 id。
 */
export function sendReuseDispatch({ env, sessionId, taskId, attempt, reservationToken, brief, runFn, timeoutMs }) {
	const token8 = String(reservationToken ?? "").slice(0, 8);
	const id = `taskboard:dispatch:${taskId}:${attempt}:${token8}`;
	const args = ["--session-id", sessionId, "--from", NOTIFY_FROM, "--id", id, "--pin", "--follow-up", brief];
	const r = runMailbox(env, args, { runFn, timeoutMs });
	return { ok: r.ok, id, ...(r.ok ? {} : { reason: r.reason, timedOut: r.timedOut === true, exitCode: r.exitCode, message: r.message }) };
}
