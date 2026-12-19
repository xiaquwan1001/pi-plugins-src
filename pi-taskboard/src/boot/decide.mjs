// boot/decide.mjs —— 开机判定链与桌面闸门（纯判定 / 可注入 I/O）。
import fs from "node:fs";
import { execFile } from "node:child_process";

import { normalizeWorkspacePath, realpathSafe } from "./config.mjs";
import { bootStateKey, bootTickOf, quotaDecision, scheduleDecision } from "./schedule.mjs";

export const DEFAULT_POLL_MS = 5000;
export const DESKTOP_UNIT = "graphical-session.target";
// ---------- 判定链 ----------

export function planBootSessions({
	sessions = [],
	live = [],
	maxLive = 0,
	nowMs = Date.now(),
	latestActivity = new Map(),
	existsDir = (p) => fs.existsSync(p),
	realpath = realpathSafe,
	tick = "all",
	lastRun = new Map(),
	kickoffs = new Map(),
	costByCwd = new Map(),
	inactive = new Set(),
} = {}) {
	const inactiveKeys = new Set();
	for (const raw of inactive instanceof Set ? inactive : Array.isArray(inactive) ? inactive : []) {
		const normalized = normalizeWorkspacePath(raw);
		if (normalized) inactiveKeys.add(normalized);
	}
	const liveKeys = new Set();
	for (const row of live) {
		if (typeof row?.cwd === "string" && row.cwd) liveKeys.add(realpath(row.cwd));
	}
	const liveBefore = liveKeys.size;
	let liveCount = liveBefore;
	const decisions = [];
	const counts = { open: 0, skip: 0 };
	for (const [index, item] of sessions.entries()) {
		if (tick !== "all" && bootTickOf(item) !== tick) continue;
		const realCwd = realpath(item.cwd);
		const base = {
			index,
			cwd: item.cwd,
			realCwd,
			name: item.name ?? null,
			model: item.model ?? null,
			prompt: item.prompt || null,
			action: "open",
			reason: null,
			...(item.source ? { source: item.source } : {}),
			...(item.alias ? { alias: item.alias } : {}),
			...(item.coveredBy ? { coveredBy: item.coveredBy } : {}),
		};
		const skip = (reason) => {
			counts.skip += 1;
			decisions.push({ ...base, action: "skip", reason });
		};
		const schedule = scheduleDecision(item, nowMs, lastRun.get(bootStateKey(item, realCwd)) ?? null);
		if (!schedule.run) {
			skip(schedule.reason);
			continue;
		}
		if (item.coveredBy) {
			skip("covered");
			continue;
		}
		if (!item.enabled) {
			skip("disabled");
			continue;
		}
		if (inactiveKeys.has(normalizeWorkspacePath(item.cwd))) {
			skip("inactive");
			continue;
		}
		if (!existsDir(item.cwd)) {
			skip("missing_dir");
			continue;
		}
		if (liveKeys.has(realCwd)) {
			skip("live");
			continue;
		}
		const last = latestActivity.get(realCwd);
		if (Number.isFinite(last) && nowMs - last > item.maxAgeHours * 3_600_000) {
			skip("expired");
			continue;
		}
		const quota = quotaDecision({
			limits: item.limits ?? {},
			kickoffsToday: kickoffs.get(realCwd) ?? 0,
			costTodayUsd: costByCwd.has(realCwd) ? costByCwd.get(realCwd) : null,
		});
		if (!quota.allowed) {
			counts.skip += 1;
			decisions.push({
				...base,
				action: "skip",
				reason: quota.reason,
				quota: {
					kickoffsToday: quota.kickoffsToday,
					costTodayUsd: quota.costTodayUsd,
					limit: quota.limit,
				},
			});
			continue;
		}
		if (maxLive > 0 && liveCount >= maxLive) {
			skip("too_many_live");
			continue;
		}
		liveCount += 1;
		counts.open += 1;
		decisions.push(base);
	}
	return { decisions, counts, liveBefore, liveAfter: liveCount, willOpen: counts.open };
}

function openFailureReason(err) {
	const code = err?.code ?? null;
	const text = String(err?.message ?? "");
	if (code === "too_many_live") return "too_many_live";
	if (code === "session_locked") return "lock_conflict";
	if (code === "ENOENT" || code === "file_not_found" || /no such file/i.test(text)) return "file_missing";
	if (code === "EACCES" || code === "EPERM") return "permission_denied";
	return "open_failed";
}
export async function executeBoot({
	decisions = [],
	openSession,
	log = () => {},
	dryRun = false,
} = {}) {
	const opened = [];
	const skipped = [];
	for (const decision of decisions) {
		if (decision.action !== "open") {
			skipped.push(decision);
			const skipTag = decision.source === "list" ? ` source=list alias=${decision.alias ?? "-"}` : "";
			log(`BOOT skip cwd=${decision.realCwd} reason=${decision.reason}${skipTag}`);
			continue;
		}
		const sourceTag = decision.source === "list" ? ` source=list alias=${decision.alias ?? "-"}` : "";
		if (dryRun) {
			opened.push({ ...decision, prompt: null, id: null });
			log(`BOOT dry-run cwd=${decision.realCwd}${sourceTag}`);
			continue;
		}
		let session;
		try {
			session = await openSession({ cwd: decision.cwd, name: decision.name, model: decision.model });
		} catch (err) {
			const reason = openFailureReason(err);
			skipped.push({ ...decision, action: "skip", reason });
			log(`BOOT skip cwd=${decision.realCwd} reason=${reason}`);
			continue;
		}
		const id = session?.id ?? session?.session?.id ?? null;
		opened.push({ ...decision, prompt: null, id });
		log(`BOOT ok id=${id ?? "?"} cwd=${decision.realCwd}${sourceTag}`);
	}
	return { opened, skipped };
}
// ---------- 桌面闸门 ----------

export function bootTimeMs({ readFile = (p) => fs.readFileSync(p, "utf8"), nowMs = Date.now() } = {}) {
	try {
		const raw = readFile("/proc/stat");
		const seconds = Number(/^btime (\d+)$/m.exec(String(raw))?.[1]);
		if (!Number.isFinite(seconds) || seconds <= 0) return { ok: false, bootMs: nowMs };
		return { ok: true, bootMs: seconds * 1000 };
	} catch {
		return { ok: false, bootMs: nowMs };
	}
}

export function isDesktopActive({ unit = DESKTOP_UNIT, execFileImpl = execFile, timeoutMs = 4000 } = {}) {
	return new Promise((resolve) => {
		execFileImpl("systemctl", ["--user", "is-active", unit], { timeout: timeoutMs }, (err, stdout) => {
			const state = String(stdout ?? "").trim();
			if (state === "active") return resolve(true);
			if (err && err.code === "ENOENT") return resolve(false);
			resolve(false);
		});
	});
}

export async function awaitDesktopGate({
	graceMs,
	bootMs,
	probe,
	now = Date.now,
	sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	pollMs = DEFAULT_POLL_MS,
	log = () => {},
} = {}) {
	if (!(graceMs > 0)) return { skipped: false, waitedMs: 0, polls: 0 };
	const deadline = bootMs + graceMs;
	const start = now();
	const graceText = `${Math.round(graceMs / 1000)}s`;
	log(`BOOT wait desktop_gate grace=${graceText} until=boot+${graceText}`);
	let polls = 0;
	for (;;) {
		polls += 1;
		if (await probe()) {
			const waitedMs = Math.max(0, now() - start);
			log(`BOOT desktop_gate=hit waited=${Math.round(waitedMs / 1000)}s grace=${graceText}`);
			return { skipped: true, waitedMs, polls };
		}
		const remain = deadline - now();
		if (remain <= 0) {
			log(`BOOT desktop_gate=pass waited=${Math.round(Math.max(0, now() - start) / 1000)}s grace=${graceText}`);
			return { skipped: false, waitedMs: Math.max(0, now() - start), polls };
		}
		await sleep(Math.min(pollMs, remain));
	}
}
