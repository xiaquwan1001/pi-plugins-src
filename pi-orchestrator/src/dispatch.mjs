// dispatch.mjs —— 通道封装：mailbox-send / peer provider/CLI / subagent 批量参数（不触碰账本状态）。
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { formatResultNotice, formatTaskTag } from "./protocol.mjs";

export function mailboxSendArgv({ sessionId, id, from = "pi-orchestrator", text, followUp = true, pin = true }) {
	const argv = ["--session-id", String(sessionId), "--id", String(id), "--from", from];
	if (followUp) argv.push("--follow-up");
	if (pin) argv.push("--pin");
	argv.push(String(text));
	return argv;
}

function resolveBin(bin, fallbackRel) {
	if (path.isAbsolute(bin) || bin.includes("/")) return bin;
	// 仓库相对回退（仅当 PATH 找不到时）
	try {
		const fallback = path.resolve(import.meta.dirname, fallbackRel);
		if (fs.existsSync(fallback)) return fallback;
	} catch {
		/* ignore */
	}
	return bin;
}

export function defaultRunCli(bin, argv, { env = process.env, timeoutMs = 20_000 } = {}) {
	const r = spawnSync(bin, argv, { env, encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] });
	return {
		code: r.status ?? -1,
		stdout: r.stdout ?? "",
		stderr: r.stderr ?? "",
		error: r.error,
	};
}

function runWithFallback(bin, fallbackRel, argv, opts) {
	let r = (opts.runCli ?? defaultRunCli)(bin, argv, opts);
	if (r.error?.code === "ENOENT" && !path.isAbsolute(bin) && !bin.includes("/")) {
		const fb = resolveBin(bin, fallbackRel);
		if (fb !== bin) r = (opts.runCli ?? defaultRunCli)(fb, argv, opts);
	}
	return r;
}

export function sendViaMailbox(args, { env = process.env, runCli, timeoutMs = 20_000 } = {}) {
	const bin = env.PI_ORCH_MAILBOX_BIN?.trim() || "mailbox-send";
	const { sessionId, id, from = "pi-orchestrator", text, followUp = true, pin = true } = typeof args === "object" && !Array.isArray(args) ? args : {};
	const argv = Array.isArray(args) ? args : mailboxSendArgv({ sessionId, id, from, text, followUp, pin });
	const r = runWithFallback(bin, "../../pi-mailbox/bin/mailbox-send", argv, { env, runCli, timeoutMs });
	if (r.error?.code === "ENOENT") return { ok: false, reason: "mailbox-missing", message: "mailbox-send not found", exitCode: -1 };
	if (r.code === 0) return { ok: true, stdout: r.stdout, exitCode: 0 };
	if (r.code === 3) {
		const wrong = /wrong-instance/i.test(`${r.stdout}\n${r.stderr}`);
		return {
			ok: false,
			reason: wrong ? "wrong-instance" : "no-recipient",
			message: (r.stderr || r.stdout || "no matching session").trim().slice(0, 200),
			exitCode: 3,
			stdout: r.stdout,
			stderr: r.stderr,
		};
	}
	if (r.code === 4) {
		return {
			ok: false,
			reason: "mailbox-unavailable",
			message: (r.stderr || r.stdout || "mailbox unavailable").trim().slice(0, 200),
			exitCode: 4,
			stdout: r.stdout,
			stderr: r.stderr,
		};
	}
	return {
		ok: false,
		reason: "mailbox-failed",
		message: (r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 200),
		exitCode: r.code,
		stdout: r.stdout,
		stderr: r.stderr,
	};
}

const SPAWN_PROVIDER_VERSION = 1;

/** 与 pi-peer-agent `resolveSpawnProvider()` 同口径：区分没装与版本不认（`provider === null` 仅用于测试强制走 CLI）。 */
function lookupProvider(provider) {
	if (provider === null) return { ok: false, reason: "no-provider", message: "spawn provider disabled" };
	const found = provider !== undefined ? provider : globalThis[Symbol.for("pi.session.spawn.provider")];
	if (!found) return { ok: false, reason: "no-provider", message: "pi-peer-agent provider not registered" };
	if (found.version !== SPAWN_PROVIDER_VERSION) {
		return {
			ok: false,
			reason: `version-mismatch:${String(found.version)}:${SPAWN_PROVIDER_VERSION}`,
			message: `pi-peer-agent provider version mismatch (got v${String(found.version)}, want v${SPAWN_PROVIDER_VERSION})`,
		};
	}
	if (typeof found.spawn !== "function") {
		return { ok: false, reason: "invalid-provider", message: "spawn provider has no spawn()" };
	}
	return { ok: true, provider: found };
}

export async function spawnPeerFromProvider(input, { provider, env = process.env, runCli, timeoutMs = 60_000 } = {}) {
	const { cwd, kickoff, goal, source, parentSessionId, from, parentPid } = input ?? {};
	const lookup = lookupProvider(provider);
	if (!lookup.ok && lookup.reason !== "no-provider") {
		// 装了但版本不认/形状坏：报失配，不静默退回 CLI（否则诊断会指向「没装」）。
		return { ok: false, reason: lookup.reason, message: lookup.message, source: "provider", retryable: false };
	}
	const found = lookup.ok ? lookup.provider : null;
	// 不内置 "tool" 默认值：来源必须由调用方按会话事实传入（漏传会绕过 peer-agent 的来源闸）。
	if (typeof source !== "string" || !source.trim()) {
		return {
			ok: false,
			reason: "invalid_input",
			message: "spawnPeerFromProvider requires an explicit source",
			retryable: false,
			source: found ? "provider" : "cli",
		};
	}
	if (found) {
		try {
			const r = await found.spawn({
				cwd,
				kickoff,
				goal,
				source,
				...(parentSessionId ? { parentSessionId } : {}),
				...(from ? { from } : {}),
				...(parentPid ? { parentPid } : {}),
			});
			if (r && r.ok === true) {
				return { ok: true, sessionId: r.sessionId, pid: r.pid, reused: r.reused === true, source: "provider", raw: r };
			}
			return {
				ok: false,
				reason: r?.reason ?? "spawn_rejected",
				message: r?.message ?? "spawn rejected",
				retryable: r?.retryable,
				source: "provider",
			};
		} catch (error) {
			return { ok: false, reason: "internal", message: String(error?.message ?? error).slice(0, 200), source: "provider" };
		}
	}
	// CLI fallback
	const bin = env.PI_ORCH_PEER_AGENT_BIN?.trim() || "pi-peer-agent";
	let kickoffFile;
	try {
		const tmpDir = path.join(env.PI_CODING_AGENT_DIR || path.join(process.env.HOME || "/tmp", ".pi", "agent"), "state", "orchestrator", "briefs");
		fs.mkdirSync(tmpDir, { recursive: true });
		kickoffFile = path.join(tmpDir, `.kickoff-${Date.now()}-${process.pid}.txt`);
		fs.writeFileSync(kickoffFile, String(kickoff ?? ""), "utf8");
		const argv = ["--cwd", String(cwd ?? ""), "--kickoff-file", kickoffFile, "--source", source, "--json"];
		if (goal) argv.push("--goal", String(goal).slice(0, 200));
		if (parentSessionId) argv.push("--parent-session", String(parentSessionId));
		if (from) argv.push("--from", String(from));
		const r = runWithFallback(bin, "../../pi-peer-agent/bin/pi-peer-agent.mjs", argv, { env, runCli, timeoutMs });
		if (r.error?.code === "ENOENT") return { ok: false, reason: "peer-agent-missing", message: "pi-peer-agent not found", source: "cli" };
		let parsed;
		try {
			parsed = JSON.parse(String(r.stdout ?? "").trim().split("\n").filter(Boolean).pop() ?? "");
		} catch {
			parsed = undefined;
		}
		if (r.code === 0 && parsed?.ok === true) {
			return { ok: true, sessionId: parsed.sessionId, pid: parsed.pid, source: "cli", raw: parsed };
		}
		return {
			ok: false,
			reason: parsed?.reason ?? (r.code === 4 ? "hub_unreachable" : r.code === 2 ? "invalid_input" : "spawn_rejected"),
			message: parsed?.message ?? (r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 200),
			source: "cli",
		};
	} finally {
		if (kickoffFile) {
			try {
				fs.rmSync(kickoffFile, { force: true });
			} catch {
				/* ignore */
			}
		}
	}
}

export function buildTaskPrompt(task, goal, { briefReader } = {}) {
	const tag = formatTaskTag({ taskId: task.taskId, attempt: task.dispatch?.attempt ?? 1, goalId: goal?.goalId });
	let brief = "";
	if (task.brief) brief = task.brief;
	else if (task.spec?.briefPath) {
		try {
			brief = typeof briefReader === "function" ? briefReader(task.spec.briefPath) : fs.readFileSync(task.spec.briefPath, "utf8");
		} catch {
			brief = "";
		}
	}
	const attempt = task.dispatch?.attempt ?? 1;
	const cmd = `pi-orch result submit --task ${task.taskId} --attempt ${attempt} --file <json|-> --json`;
	return [
		tag,
		`brief: ${task.spec?.briefPath ?? "(inline)"}`,
		"",
		brief,
		"",
		`结果提交（必做，在收尾前执行；summary ≤600 字符 / ≤6 行）: ${cmd}`,
	].join("\n");
}

export function buildSubagentArgs({ tasks, goal, briefReader } = {}) {
	return {
		async: true,
		tasks: (tasks ?? []).map((t) => ({
			agent: t.role,
			task: buildTaskPrompt(t, goal, { briefReader }),
			label: t.taskId,
			...(t.target?.cwd ? { cwd: t.target.cwd } : {}),
		})),
	};
}

export function notifyResult({ task, result, orchSessionId, env = process.env, runCli } = {}) {
	if (!orchSessionId) return false;
	const text = formatResultNotice({ taskId: task.taskId, attempt: result.attempt, status: result.status, summary: result.summary });
	const r = sendViaMailbox(
		mailboxSendArgv({ sessionId: orchSessionId, id: `result:${task.taskId}:${result.attempt}`, text }),
		{ env, runCli },
	);
	return r.ok === true;
}

export function deliverDigest({ goal, seq, text, env = process.env, runCli } = {}) {
	const sid = goal?.main?.sessionId;
	if (!sid) return { ok: false, reason: "no-recipient", message: "goal.main.sessionId is null" };
	const r = sendViaMailbox(
		mailboxSendArgv({ sessionId: sid, id: `digest:${goal.goalId}:${seq}`, text }),
		{ env, runCli },
	);
	return r;
}

export function classifySpawnReason(reason, retryableHint) {
	const map = {
		too_many_live: { class: "spawn", retryable: true, queueReason: "budget:hub_live" },
		prompt_rejected: { class: "spawn", retryable: true, queueReason: "retry_backoff" },
		hub_unreachable: { class: "spawn", retryable: true, queueReason: "retry_backoff" },
		hub_too_old: { class: "spawn", retryable: true, queueReason: "retry_backoff" },
		quota: { class: "spawn", retryable: false, queueReason: "budget:peer_hour" },
		too_many_peer: { class: "spawn", retryable: false, queueReason: "budget:peer_cwd" },
		depth_exceeded: { class: "spawn", retryable: false, queueReason: null },
		cwd_not_allowed: { class: "spawn", retryable: false, queueReason: null },
		not_allowlisted: { class: "spawn", retryable: false, queueReason: null },
		invalid_input: { class: "spawn", retryable: false, queueReason: null },
		internal: { class: "spawn", retryable: false, queueReason: null },
		"peer-agent-missing": { class: "spawn", retryable: false, queueReason: null },
	};
	if (map[reason]) return map[reason];
	return { class: "spawn", retryable: retryableHint === true, queueReason: retryableHint === true ? "retry_backoff" : null };
}
