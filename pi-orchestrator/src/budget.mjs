// budget.mjs —— 槽位现算（只读外部事实；不写任何文件）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { agentDir, expandHome, pidAlive, readJson } from "pi-plugin-kit";

import { scopesOverlap } from "./protocol.mjs";

/** 来源词表（与 pi-peer-agent/src/policy.mjs#SOURCES 同式；两包独立发布，靠用例守住同径）。 */
export const SPAWN_SOURCES = ["tool", "cli", "mailbox", "auto", "handoff"];

export const QUEUE_REASONS = [
	"deps",
	"budget:subagent_conc",
	"budget:peer_cwd",
	"budget:hub_live",
	"budget:peer_hour",
	"budget:goal_parallel",
	"retry_backoff",
];

function intEnv(env, name, fallback, min = 1) {
	const raw = env?.[name];
	if (typeof raw !== "string" || !raw.trim()) return fallback;
	const n = Number(raw.trim());
	if (!Number.isFinite(n) || !Number.isInteger(n) || n < min) return fallback;
	return n;
}

export function mailboxRoot(env = process.env) {
	const candidates = [env.PI_MAILBOX_DIR, env.PI_AUTO_MAILBOX_DIR, env.PI_WECHAT_MAILBOX];
	for (const c of candidates) {
		if (typeof c === "string" && c.trim()) {
			const expanded = expandHome(c.trim(), env);
			return expanded === "~" ? os.homedir() : expanded;
		}
	}
	return path.join(os.homedir(), ".pi", "agent", "mailbox");
}

export function readPresence({ env = process.env, now = Date.now() } = {}) {
	const dir = path.join(mailboxRoot(env), "presence");
	let names = [];
	try {
		names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
	} catch {
		return [];
	}
	const out = [];
	for (const name of names) {
		const e = readJson(path.join(dir, name));
		if (!e || typeof e !== "object" || Array.isArray(e)) continue;
		const pid = Number(e.pid);
		if (!Number.isInteger(pid) || pid <= 0) continue;
		if (typeof e.cwd !== "string" || !e.cwd.trim()) continue;
		const hb = e.heartbeatAt ? Date.parse(e.heartbeatAt) : NaN;
		// 心跳新 ≠ 进程还活着：死进程留下的名册件在 90s 内仍会被当成预算占用/编排者在位。
		const fresh = Number.isFinite(hb) && now - hb < 90_000 && pidAlive(pid);
		out.push({ ...e, fresh });
	}
	return out;
}

function realpathOrSelf(p) {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(String(p));
	}
}

/**
 * 子代理 run 归档会话（`subagent-artifacts/<runId>/run-0/session.jsonl`）不是平级 peer：
 * 判据与 `pi-peer-agent/src/state.mjs#isSubagentRunSessionFile` 同式（两包独立发布，靠用例守住同径）。
 * 否则编排者自己派出的 subagent 会占满同 cwd 的 peer 配额。
 */
function isSubagentRunSessionFile(file) {
	const text = typeof file === "string" ? file : "";
	if (!text) return false;
	return text.split(path.sep).some((part) => part === "subagent-artifacts" || /^run-\d+$/.test(part));
}

export function livePeersInCwd(cwd, presence, { selfPid = process.pid, now = Date.now() } = {}) {
	const target = realpathOrSelf(cwd);
	let count = 0;
	for (const e of presence ?? []) {
		if (!e || Number(e.pid) === selfPid) continue;
		if (e.fresh === false) continue;
		if (!pidAlive(Number(e.pid))) continue;
		if (isSubagentRunSessionFile(e.sessionFile)) continue;
		const hb = e.heartbeatAt ? Date.parse(e.heartbeatAt) : NaN;
		if (!Number.isFinite(hb) || now - hb >= 90_000) continue;
		if (realpathOrSelf(e.cwd ?? "") === target) count += 1;
	}
	return count;
}

/**
 * 会话自身来源（只读事实）：peer-agent 每次 spawn 都把 source 落进 `<agentDir>/state/session-spawn/spawns/<sessionId>.json`，
 * 编排者按自身 sessionId 反查它，从而在无人值守入口下继承真实来源而不是固定自报 `"tool"`。
 * 缺失 / 坏 JSON / 未知值 ⇒ 退回 `env.PI_SESSION_SPAWN_SOURCE`；仍无（或未知）⇒ `"tool"`。不写盘、不抛。
 * @param {{sessionId?: string|null, env?: Record<string, string|undefined>}} [input]
 * @returns {string}
 */
export function ownSource({ sessionId, env = process.env } = {}) {
	const pick = (value) => {
		if (typeof value !== "string") return null;
		const trimmed = value.trim();
		return SPAWN_SOURCES.includes(trimmed) ? trimmed : null;
	};
	const sid = typeof sessionId === "string" ? sessionId.trim() : "";
	if (sid) {
		const rec = readJson(path.join(agentDir(env), "state", "session-spawn", "spawns", `${sid}.json`));
		if (rec && typeof rec === "object" && !Array.isArray(rec)) {
			const fromLedger = pick(rec.source);
			if (fromLedger) return fromLedger;
		}
	}
	return pick(env?.PI_SESSION_SPAWN_SOURCE) ?? "tool";
}

export function readPeerAgentFacts({ env = process.env, now = Date.now() } = {}) {
	const dir = path.join(agentDir(env), "state", "session-spawn", "spawns");
	let names = [];
	try {
		names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
	} catch {
		names = [];
	}
	let spawnsLastHour = 0;
	for (const name of names) {
		const rec = readJson(path.join(dir, name));
		if (!rec || rec.reused === true) continue;
		const at = Number(rec.at ?? 0);
		if (at >= now - 3_600_000 && at <= now) spawnsLastHour += 1;
	}
	return {
		spawnsLastHour,
		maxPerHour: intEnv(env, "PI_SPAWN_MAX_PER_HOUR", 4),
		maxPeersPerCwd: intEnv(env, "PI_SPAWN_MAX_PEERS_PER_CWD", 2),
		maxDepth: intEnv(env, "PI_SPAWN_MAX_DEPTH", 2, 0),
	};
}

function defaultExec(cmd, args, { env, timeoutMs = 1500 } = {}) {
	const r = spawnSync(cmd, args, { env, encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] });
	return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error };
}

export function readHubFacts({ env = process.env, now = Date.now(), exec = defaultExec } = {}) {
	let maxLive = intEnv(env, "PI_HUB_MAX_LIVE", 0, 0);
	let maxLiveSource = maxLive > 0 ? "env" : "default";
	if (!(maxLive > 0)) {
		const cfgDir = expandHome(env.PI_HUB_CONFIG_DIR?.trim() || path.join(os.homedir(), ".config", "pi-hub"), env);
		const settings = readJson(path.join(cfgDir, "settings.json"));
		if (settings && Number.isInteger(settings.maxLive) && settings.maxLive > 0) {
			maxLive = settings.maxLive;
			maxLiveSource = "settings";
		}
	}
	if (!(maxLive > 0)) {
		maxLive = 3;
		maxLiveSource = "default";
	}
	let liveSessions = null;
	let liveSource = "unknown";
	try {
		const r = exec("pi-hub", ["status", "--json"], { env, timeoutMs: 1500 });
		if (r && r.code === 0 && typeof r.stdout === "string") {
			const parsed = JSON.parse(r.stdout.trim().split("\n")[0]);
			const live = parsed?.health?.liveSessions;
			if (Number.isInteger(live) && live >= 0) {
				liveSessions = live;
				liveSource = "hub-status";
			}
		}
	} catch {
		/* fall through */
	}
	if (liveSessions === null) {
		const presence = readPresence({ env, now });
		const hubs = presence.filter((e) => {
			if (!e.fresh) return false;
			const labels = Array.isArray(e.labels) ? e.labels : [];
			return e.mode === "rpc" || e.boot === true || labels.some((l) => String(l).startsWith("boot:") || l === "role:hub");
		});
		liveSessions = hubs.length;
		liveSource = "presence";
	}
	return {
		maxLive,
		maxLiveSource,
		liveSessions,
		liveSource,
		available: liveSessions === null ? null : Math.max(0, maxLive - liveSessions),
	};
}

export function countOrchestratorInFlight(tasks = [], goalId) {
	const subset = goalId ? tasks.filter((t) => t.goalId === goalId) : tasks;
	const inFlight = subset.filter((t) => t.state === "leased" || t.state === "delivered");
	return {
		inFlight: inFlight.length,
		subagentInFlight: subset.filter((t) => t.kind === "subagent" && t.state === "delivered").length,
		peerInFlight: inFlight.filter((t) => t.kind === "peer").length,
	};
}

export function slot({ tasks = [], goal, facts, presence, env = process.env, now = Date.now(), selfPid = process.pid } = {}) {
	const hubFacts = facts?.hub ?? readHubFacts({ env, now, ...(facts?.exec ? { exec: facts.exec } : {}) });
	const peerFacts = facts?.peer ?? readPeerAgentFacts({ env, now });
	const pres = presence ?? readPresence({ env, now });
	const allTasks = tasks;
	const inFlight = allTasks.filter((t) => t.state === "leased" || t.state === "delivered");
	const peerInFlight = inFlight.filter((t) => t.kind === "peer");
	const peerInFlightGlobal = peerInFlight.length;
	const peerCwdInFlight = new Map();
	for (const t of peerInFlight) {
		const key = realpathOrSelf(t.target?.cwd ?? "");
		peerCwdInFlight.set(key, (peerCwdInFlight.get(key) ?? 0) + 1);
	}
	const hubAvail = hubFacts.liveSessions === null ? 0 : Math.max(0, hubFacts.maxLive - Math.max(hubFacts.liveSessions, peerInFlightGlobal));
	const peerHourUnsent = allTasks.filter((t) => t.kind === "peer" && t.state === "leased" && !t.dispatch?.sentAt).length;
	const peerHourAvailable = Math.max(0, peerFacts.maxPerHour - peerFacts.spawnsLastHour - peerHourUnsent);
	const peerPerCwd = {};
	const cwds = new Set();
	if (goal?.main?.cwd) cwds.add(realpathOrSelf(goal.main.cwd));
	for (const t of allTasks) if (t.target?.cwd) cwds.add(realpathOrSelf(t.target.cwd));
	const capPerCwd = Math.max(0, Math.min(peerFacts.maxPeersPerCwd, 2) - 1); // 给主会话留 1
	for (const cwd of cwds) {
		const live = livePeersInCwd(cwd, pres, { selfPid, now });
		const used = peerCwdInFlight.get(cwd) ?? 0;
		const available = Math.max(0, capPerCwd - Math.max(live, used));
		peerPerCwd[cwd] = { live, used, cap: capPerCwd, available, ok: available > 0 };
	}
	const goalId = goal?.goalId;
	const goalTasks = goalId ? allTasks.filter((t) => t.goalId === goalId) : [];
	const goalInFlight = goalTasks.filter((t) => t.state === "leased" || t.state === "delivered").length;
	const goalCap = goal?.budget?.maxParallel ?? 4;
	const subDelivered = goalTasks.filter((t) => t.kind === "subagent" && t.state === "delivered").length;
	const subCap = Math.min(3, goalCap);
	return {
		hub: {
			maxLive: hubFacts.maxLive,
			liveSessions: hubFacts.liveSessions,
			maxLiveSource: hubFacts.maxLiveSource,
			liveSource: hubFacts.liveSource,
			available: hubAvail,
			ok: hubAvail > 0,
		},
		peerPerCwd,
		peerHour: {
			spawnsLastHour: peerFacts.spawnsLastHour,
			maxPerHour: peerFacts.maxPerHour,
			reserved: peerHourUnsent,
			available: peerHourAvailable,
			ok: peerHourAvailable > 0,
		},
		subagent: { inFlight: subDelivered, cap: subCap, available: Math.max(0, subCap - subDelivered), ok: subCap - subDelivered > 0 },
		goalParallel: { inFlight: goalInFlight, cap: goalCap, available: Math.max(0, goalCap - goalInFlight), ok: goalCap - goalInFlight > 0 },
	};
}

export function pickDispatchable(tasks, goal, slotReport, limit = 3, { now = Date.now() } = {}) {
	const allowed = [];
	const queued = [];
	const goalTasks = tasks.filter((t) => t.goalId === goal.goalId);
	const inFlightWorkers = goalTasks.filter((t) => (t.state === "leased" || t.state === "delivered") && t.role === "worker");
	const dispatchedWorkers = [];
	let subAvail = slotReport.subagent.available;
	let goalAvail = slotReport.goalParallel.available;
	let hubAvail = slotReport.hub.available;
	let peerHourAvail = slotReport.peerHour.available;
	const cwdAvail = new Map(Object.entries(slotReport.peerPerCwd).map(([k, v]) => [k, v.available]));
	const candidates = goalTasks
		.filter((t) => t.state === "queued")
		.sort((a, b) => (b.priority ?? 5) - (a.priority ?? 5) || String(a.timestamps?.queuedAt ?? "").localeCompare(String(b.timestamps?.queuedAt ?? "")));
	let max = Number.isInteger(limit) ? limit : goal.budget.maxParallel;
	max = Math.min(max, 3);
	for (const t of candidates) {
		if (allowed.length >= max) break;
		let reason;
		if (goalAvail <= 0) reason = "budget:goal_parallel";
		if (!reason && t.kind === "subagent") {
			if (subAvail <= 0) reason = "budget:subagent_conc";
			else if (t.role === "worker") {
				const clash =
					inFlightWorkers.some((w) => w.role === "worker" && realpathOrSelf(w.target.cwd) === realpathOrSelf(t.target.cwd) && scopesOverlap(w.spec?.writeScope, t.spec?.writeScope)) ||
					dispatchedWorkers.some((w) => realpathOrSelf(w.target.cwd) === realpathOrSelf(t.target.cwd) && scopesOverlap(w.spec?.writeScope, t.spec?.writeScope));
				if (clash) reason = "budget:goal_parallel";
			}
		} else if (!reason && t.kind === "peer") {
			const key = realpathOrSelf(t.target.cwd);
			const curCwd = cwdAvail.has(key) ? cwdAvail.get(key) : 1;
			if (hubAvail <= 0) reason = "budget:hub_live";
			else if (curCwd <= 0) reason = "budget:peer_cwd";
			else if (peerHourAvail <= 0) reason = "budget:peer_hour";
		}
		if (reason) {
			queued.push({ taskId: t.taskId, queueReason: reason });
			continue;
		}
		allowed.push(t);
		goalAvail -= 1;
		if (t.kind === "subagent") subAvail -= 1;
		if (t.kind === "subagent" && t.role === "worker") dispatchedWorkers.push(t);
		if (t.kind === "peer") {
			hubAvail -= 1;
			peerHourAvail -= 1;
			const key = realpathOrSelf(t.target.cwd);
			cwdAvail.set(key, (cwdAvail.get(key) ?? 0) - 1);
		}
	}
	return { allowed, queued };
}
