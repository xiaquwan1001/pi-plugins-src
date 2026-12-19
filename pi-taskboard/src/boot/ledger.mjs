// boot/ledger.mjs —— boot 状态账本 v2（与 hub boot-state.json 兼容：runs + 每日 kickoff 计数）。
import fs from "node:fs";
import path from "node:path";

import { BootConfigError } from "./schedule.mjs";

export const BOOT_STATE_FILE = "boot-state.json";
export const BOOT_STATE_VERSION = 2;
export const BOOT_STATE_LEGACY_VERSIONS = [1];
export const BOOT_DAY_KEEP = 7;
// ---------- 状态 v2（与 hub boot-state.json 兼容） ----------

export function localDateKey(at = new Date()) {
	const date = at instanceof Date ? at : new Date(at);
	if (!Number.isFinite(date.getTime())) throw new BootConfigError("localDateKey 需要一个合法 Date");
	const pad = (n) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function localDayStartMs(at = new Date()) {
	const date = at instanceof Date ? at : new Date(at);
	if (!Number.isFinite(date.getTime())) throw new BootConfigError("localDayStartMs 需要一个合法 Date");
	return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0).getTime();
}

export function readBootLedger(file, { readFile = fs.readFileSync } = {}) {
	const empty = { runs: new Map(), days: {}, version: null, ok: false, missing: false };
	let raw;
	try {
		raw = readFile(file, "utf8");
	} catch (err) {
		return { ...empty, missing: err?.code === "ENOENT" };
	}
	let data;
	try {
		data = JSON.parse(raw);
	} catch {
		return empty;
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) return empty;
	const accepted = data.version === BOOT_STATE_VERSION || BOOT_STATE_LEGACY_VERSIONS.includes(data.version);
	if (!accepted) return empty;
	const runs = new Map();
	const runsTable = data.runs;
	if (runsTable && typeof runsTable === "object" && !Array.isArray(runsTable)) {
		for (const [key, value] of Object.entries(runsTable)) {
			const ms = typeof value === "number" ? value : Date.parse(value);
			if (key && Number.isFinite(ms)) runs.set(key, ms);
		}
	}
	const days = {};
	const daysTable = data.days;
	if (daysTable && typeof daysTable === "object" && !Array.isArray(daysTable)) {
		for (const [date, byCwd] of Object.entries(daysTable)) {
			if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
			if (!byCwd || typeof byCwd !== "object" || Array.isArray(byCwd)) continue;
			const row = {};
			for (const [cwd, entry] of Object.entries(byCwd)) {
				const n = Number(entry?.kickoffs);
				if (!cwd || !Number.isFinite(n) || n < 0) continue;
				row[cwd] = { kickoffs: Math.floor(n) };
			}
			days[date] = row;
		}
	}
	return { runs, days, version: data.version, ok: true, missing: false };
}

export function readBootState(file, opts = {}) {
	return readBootLedger(file, opts).runs;
}

export function bootStateContent(runs = new Map(), days = {}) {
	const table = {};
	for (const key of [...runs.keys()].sort()) {
		const ms = runs.get(key);
		if (Number.isFinite(ms)) table[key] = new Date(ms).toISOString();
	}
	const dayTable = {};
	for (const date of Object.keys(days).sort()) {
		const byCwd = days[date] ?? {};
		const row = {};
		for (const cwd of Object.keys(byCwd).sort()) {
			const n = Number(byCwd[cwd]?.kickoffs);
			if (Number.isFinite(n) && n > 0) row[cwd] = { kickoffs: Math.floor(n) };
		}
		if (Object.keys(row).length) dayTable[date] = row;
	}
	return `${JSON.stringify({ version: BOOT_STATE_VERSION, runs: table, days: dayTable }, null, 2)}\n`;
}

export function pruneDays(days = {}, keep = BOOT_DAY_KEEP) {
	const dates = Object.keys(days).sort();
	const drop = Math.max(0, dates.length - Math.max(1, keep));
	const kept = {};
	for (const date of dates.slice(drop)) kept[date] = days[date];
	return kept;
}

export function kickoffsToday(ledger, realCwd, at = new Date()) {
	const row = ledger?.days?.[localDateKey(at)] ?? {};
	return Number(row?.[realCwd]?.kickoffs) || 0;
}

export function recordKickoff(days = {}, realCwd, at = new Date()) {
	const date = localDateKey(at);
	const byCwd = { ...(days[date] ?? {}) };
	const prev = Number(byCwd[realCwd]?.kickoffs) || 0;
	byCwd[realCwd] = { kickoffs: prev + 1 };
	return pruneDays({ ...days, [date]: byCwd });
}

export function writeBootState(file, runs = new Map(), { writeFile = fs.writeFileSync, mkdirSync = fs.mkdirSync, days = {} } = {}) {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFile(file, bootStateContent(runs, days), { mode: 0o600 });
}
