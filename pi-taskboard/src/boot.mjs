// boot.mjs —— `taskboard boot`：开机/预约按白名单拉起会话（调度判定归 pi-taskboard）。
//
// 语义逐条对齐 pi-hub 的 boot 判定链与 CLI 行为（只做 HTTP 薄客户端，不引 hub 源码、不 shell 调 hub）：
//   - 配置 v1：`{version:1, limits?, sessions:[{cwd,name?,model?,enabled?,maxAgeHours?,
//     at?,every?,windowMinutes?,quota?/limits?}]}`，默认 `~/.config/pi-hub/boot-sessions.json`
//     （`PI_TASKBOARD_BOOT_CONFIG` > `PI_HUB_CONFIG_DIR/boot-sessions.json` > 默认）。
//     `prompt` 字段已废弃：解析不报错、归一化 `prompt:null` 并收 warnings（prompt_deprecated），首轮由
//     pi-auto boot-brief 从项目 `.pi/boot/INBOX.md`/pointers 单通道注入；`POST /v1/sessions` 一律带 `boot:true`。
//   - 状态 v2：`{version:2, runs:{<realCwd>|<tick>:ISO}, days:{<YYYY-MM-DD>:{<realCwd>:{kickoffs:N}}}}`，
//     与 hub 的 boot-state.json 完全兼容（可读 v1，只留最近 7 天）。
//   - 判定顺序：schedule → disabled → inactive → missing_dir → live → expired →
//     quota_kickoffs/quota_cost → too_many_live。
//   - tick 分工：boot=无 at/every + 桌面闸门；schedule=有 at/every（不过闸门）；all=都跑。
//   - 退出码：配置读不了 / JSON 坏 / 字段非法 = 2；其余（含全 skip）= 0；用法错 = 2。
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

import { agentDir, parseDurationMs, readJson } from "pi-plugin-kit";
import {
	DEFAULT_HUB_PORT,
	hubConfigDir,
	hubFetchJson,
	HUB_PATHS,
	normalizeHubHost,
	resolveHubEndpoint as resolveHubEndpointInClient,
} from "pi-hub-client";

import { expandHome } from "./paths.mjs";
import {
	BOOT_ALIASES_FILE,
	BOOT_LIST_FILE,
	parseAliases,
	parseBootList,
} from "./boot-list.mjs";

export { DEFAULT_HUB_PORT, hubConfigDir, normalizeHubHost };

export const BOOT_CONFIG_VERSION = 1;
export const BOOT_CONFIG_FILE = "boot-sessions.json";
export const DEFAULT_MAX_AGE_HOURS = 24;
/** 配置问题的退出码（其它一律 0）。 */
export const BOOT_EXIT_CONFIG = 2;

export const BOOT_STATE_FILE = "boot-state.json";
export const BOOT_STATE_VERSION = 2;
export const BOOT_STATE_LEGACY_VERSIONS = [1];
export const BOOT_DAY_KEEP = 7;

export const DEFAULT_WINDOW_MINUTES = 10;
export const MIN_WINDOW_MINUTES = 1;
export const MAX_WINDOW_MINUTES = 120;

export const BOOT_TICKS = ["boot", "schedule", "all"];

/** 关机跨过 at 窗口后仍补跑一次的上界：23 h（不是 24 h），与 hub 同口径。 */
export const AT_CATCH_UP_MS = 23 * 3_600_000;

/** `POST /v1/sessions` 的超时（服务端要真 spawn pi 并等 ready，实测 5–6 s）。 */
export const BOOT_OPEN_TIMEOUT_MS = 60_000;

/** 桌面闸门：轮询间隔与判据 unit。 */
export const DEFAULT_POLL_MS = 5000;
export const DESKTOP_UNIT = "graphical-session.target";

export class BootConfigError extends Error {
	constructor(message) {
		super(message);
		this.name = "BootConfigError";
		this.code = "boot_config_invalid";
	}
}

// ---------- 路径解析 ----------

export function bootConfigPath(configDir) {
	return path.join(configDir, BOOT_CONFIG_FILE);
}

export function bootStatePath(configDir) {
	return path.join(configDir, BOOT_STATE_FILE);
}

/** 默认配置路径：`PI_TASKBOARD_BOOT_CONFIG` > `<hubConfigDir>/boot-sessions.json`。 */
export function defaultBootConfigPath(env = process.env) {
	const explicit = env?.PI_TASKBOARD_BOOT_CONFIG?.trim();
	if (explicit) return path.resolve(expandHome(explicit, env));
	return bootConfigPath(hubConfigDir(env));
}

/** 默认状态路径：`PI_TASKBOARD_BOOT_STATE` > `<agentDir>/state/taskboard/boot-state.json`。 */
export function defaultBootStatePath(env = process.env) {
	const explicit = env?.PI_TASKBOARD_BOOT_STATE?.trim();
	if (explicit) return path.resolve(expandHome(explicit, env));
	return path.join(agentDir(env), "state", "taskboard", BOOT_STATE_FILE);
}

/** realpath 失败（目录不在、权限）就退回 path.resolve：判定用的是「同一条路径」而不是磁盘事实。 */
export function realpathSafe(p, fsImpl = fs) {
	try {
		return fsImpl.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

/** POSIX 归一化（与 hub `normalizeWorkspacePath` 同口径）：合并重复 `/`、去 `.`、消解 `..`、去尾 `/`。 */
export function normalizeWorkspacePath(raw) {
	if (typeof raw !== "string" || raw === "") return "";
	const absolute = raw.startsWith("/");
	const segments = [];
	for (const seg of raw.split("/")) {
		if (seg === "" || seg === ".") continue;
		if (seg === "..") {
			if (segments.length > 0 && segments[segments.length - 1] !== "..") segments.pop();
			else if (!absolute) segments.push("..");
			continue;
		}
		segments.push(seg);
	}
	const joined = segments.join("/");
	if (absolute) return `/${joined}`;
	return joined;
}

// ---------- 配置解析（v1） ----------

function optionalString(value, field, index) {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string") throw new BootConfigError(`sessions[${index}].${field} 必须是字符串`);
	const trimmed = value.trim();
	return trimmed ? trimmed : null;
}

const CRON_FIELDS = [
	{ name: "分", min: 0, max: 59 },
	{ name: "时", min: 0, max: 23 },
	{ name: "日", min: 1, max: 31 },
	{ name: "月", min: 1, max: 12 },
	{ name: "周", min: 0, max: 7 },
];

function cronField(raw, range, label) {
	const set = new Set();
	const parts = String(raw).split(",");
	for (const part of parts) {
		if (!part) throw new BootConfigError(`${label} 的${range.name}段有空项：${JSON.stringify(raw)}`);
		const chunks = part.split("/");
		if (chunks.length > 2) throw new BootConfigError(`${label} 的${range.name}段步长写坏了：${part}`);
		const [base, stepRaw] = chunks;
		let step = 1;
		if (stepRaw !== undefined) {
			if (!/^\d+$/.test(stepRaw) || Number(stepRaw) < 1) {
				throw new BootConfigError(`${label} 的${range.name}段步长必须是正整数：${part}`);
			}
			step = Number(stepRaw);
		}
		let lo;
		let hi;
		if (base === "*") {
			lo = range.min;
			hi = range.max;
		} else if (/^\d+$/.test(base)) {
			lo = Number(base);
			hi = stepRaw === undefined ? lo : range.max;
		} else {
			const m = /^(\d+)-(\d+)$/.exec(base);
			if (!m) throw new BootConfigError(`${label} 的${range.name}段只支持 * / n / a-b（可带 /n）：${part}`);
			lo = Number(m[1]);
			hi = Number(m[2]);
		}
		if (lo < range.min || hi > range.max) {
			throw new BootConfigError(`${label} 的${range.name}段越界（${range.min}-${range.max}）：${part}`);
		}
		if (lo > hi) throw new BootConfigError(`${label} 的${range.name}段起点大于终点：${part}`);
		for (let value = lo; value <= hi; value += step) set.add(value);
	}
	return set;
}

export function parseCronSchedule(spec, label = "every") {
	if (typeof spec !== "string") throw new BootConfigError(`${label} 必须是 5 段 cron 字符串`);
	const fields = spec.trim().split(/\s+/);
	if (spec.trim() === "" || fields.length !== 5) {
		throw new BootConfigError(`${label} 必须是 5 段 cron（分 时 日 月 周），读到 ${fields.length} 段：${JSON.stringify(spec)}`);
	}
	const [minutes, hours, dom, months, dow] = fields.map((raw, i) => cronField(raw, CRON_FIELDS[i], label));
	return { minutes, hours, dom, months, dow, domStar: fields[2] === "*", dowStar: fields[4] === "*", spec: fields.join(" ") };
}

export function cronMatches(schedule, date) {
	if (!schedule?.minutes) throw new BootConfigError("cronMatches 需要 parseCronSchedule() 的结果");
	if (!(date instanceof Date) || !Number.isFinite(date.getTime())) throw new BootConfigError("cronMatches 需要一个合法 Date");
	if (!schedule.minutes.has(date.getMinutes())) return false;
	if (!schedule.hours.has(date.getHours())) return false;
	if (!schedule.months.has(date.getMonth() + 1)) return false;
	const dow = date.getDay();
	const dowMatch = schedule.dow.has(dow) || (dow === 0 && schedule.dow.has(7));
	const domMatch = schedule.dom.has(date.getDate());
	if (schedule.domStar || schedule.dowStar) return domMatch && dowMatch;
	return domMatch || dowMatch;
}

export function parseAtLocal(text, label = "at") {
	if (typeof text !== "string") throw new BootConfigError(`${label} 必须是 "YYYY-MM-DDTHH:MM" 字符串`);
	const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(text.trim());
	if (!m) {
		throw new BootConfigError(`${label} 必须形如 YYYY-MM-DDTHH:MM（本地时区，无秒），读到 ${JSON.stringify(text)}`);
	}
	const [year, month, day, hour, minute] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
	const date = new Date(year, month - 1, day, hour, minute, 0, 0);
	const valid =
		date.getFullYear() === year &&
		date.getMonth() === month - 1 &&
		date.getDate() === day &&
		date.getHours() === hour &&
		date.getMinutes() === minute;
	if (!valid) throw new BootConfigError(`${label} 不是合法日期时间：${JSON.stringify(text)}`);
	return date.getTime();
}

export function normalizeSchedule(item, label = "session") {
	const source = item ?? {};
	const hasAt = source.at !== undefined && source.at !== null && source.at !== "";
	const hasEvery = source.every !== undefined && source.every !== null && source.every !== "";
	if (hasAt && hasEvery) {
		throw new BootConfigError(`${label} 不能同时写 at 与 every（一次性 vs 周期，语义冲突）`);
	}
	const windowMinutes = source.windowMinutes ?? DEFAULT_WINDOW_MINUTES;
	if (!Number.isInteger(windowMinutes) || windowMinutes < MIN_WINDOW_MINUTES || windowMinutes > MAX_WINDOW_MINUTES) {
		throw new BootConfigError(
			`${label}.windowMinutes 必须是 ${MIN_WINDOW_MINUTES}-${MAX_WINDOW_MINUTES} 的整数（读到 ${JSON.stringify(source.windowMinutes)}）`,
		);
	}
	return {
		atMs: hasAt ? parseAtLocal(source.at, `${label}.at`) : null,
		every: hasEvery ? parseCronSchedule(source.every, `${label}.every`) : null,
		windowMinutes,
	};
}

export function normalizeLimits(source, label = "limits") {
	if (source === undefined || source === null) return { kickoffsPerDay: null, costPerDayUsd: null };
	if (typeof source !== "object" || Array.isArray(source)) throw new BootConfigError(`${label} 必须是对象`);
	const kickoffs = source.kickoffsPerDay ?? null;
	if (kickoffs !== null && (!Number.isInteger(kickoffs) || kickoffs < 1)) {
		throw new BootConfigError(`${label}.kickoffsPerDay 必须是 ≥1 的整数（读到 ${JSON.stringify(source.kickoffsPerDay)}）`);
	}
	const cost = source.costPerDayUsd ?? null;
	if (cost !== null && (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0)) {
		throw new BootConfigError(`${label}.costPerDayUsd 必须是正数（USD，读到 ${JSON.stringify(source.costPerDayUsd)}）`);
	}
	return { kickoffsPerDay: kickoffs, costPerDayUsd: cost };
}

export function effectiveLimits(globals = {}, itemQuota = {}, label = "quota") {
	const base = normalizeLimits(globals, "limits");
	const own = normalizeLimits(itemQuota, label);
	return {
		kickoffsPerDay: own.kickoffsPerDay ?? base.kickoffsPerDay,
		costPerDayUsd: own.costPerDayUsd ?? base.costPerDayUsd,
	};
}

export function quotaDecision({ limits = {}, kickoffsToday: used = 0, costTodayUsd = null } = {}) {
	const norm = normalizeLimits(limits, "quota");
	const count = Number.isFinite(used) ? used : 0;
	const base = { kickoffsToday: count, costTodayUsd, limit: norm };
	if (norm.kickoffsPerDay !== null && count >= norm.kickoffsPerDay) {
		return { ...base, allowed: false, reason: "quota_kickoffs" };
	}
	if (norm.costPerDayUsd !== null && typeof costTodayUsd === "number" && Number.isFinite(costTodayUsd)) {
		if (costTodayUsd >= norm.costPerDayUsd) return { ...base, allowed: false, reason: "quota_cost" };
	}
	return { ...base, allowed: true, reason: "ok" };
}

export function bootTickOf(item = {}) {
	const hasAt = item.at !== undefined && item.at !== null && item.at !== "";
	const hasEvery = item.every !== undefined && item.every !== null && item.every !== "";
	return hasAt || hasEvery ? "schedule" : "boot";
}

export function bootStateKey(item, realCwd) {
	return `${realCwd}|${bootTickOf(item)}`;
}

export function scheduleDecision(item, nowMs = Date.now(), lastRunMs = null) {
	const { atMs, every, windowMinutes } = normalizeSchedule(item, "scheduleDecision");
	const windowMs = windowMinutes * 60_000;
	const last = Number.isFinite(lastRunMs) ? lastRunMs : null;
	if (atMs !== null) {
		if (nowMs < atMs) return { run: false, reason: "not_due" };
		if (last !== null && last >= atMs) return { run: false, reason: "ran_recently" };
		if (nowMs < atMs + windowMs) return { run: true, reason: "ok" };
		if (nowMs - atMs <= AT_CATCH_UP_MS) return { run: true, reason: "ok" };
		return { run: false, reason: "expired_at" };
	}
	if (every) {
		if (!cronMatches(every, new Date(nowMs))) return { run: false, reason: "not_due" };
		if (last !== null && nowMs - last < windowMs) return { run: false, reason: "ran_recently" };
		return { run: true, reason: "ok" };
	}
	return { run: true, reason: "ok" };
}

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

// ---------- 配置读取 ----------

export function normalizeBootSession(item, index = 0, globalLimits = { kickoffsPerDay: null, costPerDayUsd: null }, warnings = null) {
	if (!item || typeof item !== "object" || Array.isArray(item)) {
		throw new BootConfigError(`sessions[${index}] 必须是对象`);
	}
	const cwd = item.cwd;
	if (typeof cwd !== "string" || !cwd.trim()) throw new BootConfigError(`sessions[${index}].cwd 必填`);
	if (!path.isAbsolute(cwd)) throw new BootConfigError(`sessions[${index}].cwd 必须是绝对路径（读到 ${cwd}）`);
	const enabled = item.enabled ?? true;
	if (typeof enabled !== "boolean") throw new BootConfigError(`sessions[${index}].enabled 必须是布尔`);
	const maxAgeHours = item.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS;
	if (typeof maxAgeHours !== "number" || !Number.isFinite(maxAgeHours) || maxAgeHours <= 0) {
		throw new BootConfigError(`sessions[${index}].maxAgeHours 必须是正数`);
	}
	const schedule = normalizeSchedule(item, `sessions[${index}]`);
	// `prompt` 已废弃：不再作为首轮正文（单通道 boot-brief），只收一条 warning 并归一化为 null。
	if (Array.isArray(warnings) && item.prompt !== undefined && item.prompt !== null) {
		warnings.push({
			code: "prompt_deprecated",
			index,
			cwd,
			field: "prompt",
			message: `sessions[${index}].prompt 已废弃（首轮由 pi-auto boot-brief 从项目 .pi/boot/INBOX.md / pointers 注入），已忽略`,
		});
	}
	// 兼容条目级 `quota`（hub 现有字段）与 `limits`（别名）。
	const itemLimits = item.quota !== undefined && item.quota !== null ? item.quota : item.limits;
	const normalized = {
		cwd,
		name: optionalString(item.name, "name", index),
		model: optionalString(item.model, "model", index),
		prompt: null,
		enabled,
		maxAgeHours,
		at: schedule.atMs === null ? null : String(item.at).trim(),
		every: schedule.every === null ? null : schedule.every.spec,
		windowMinutes: schedule.windowMinutes,
		limits: effectiveLimits(globalLimits, itemLimits, `sessions[${index}].quota`),
	};
	if (item.source !== undefined && item.source !== null) normalized.source = String(item.source);
	if (item.alias !== undefined && item.alias !== null) normalized.alias = String(item.alias);
	if (item.coveredBy !== undefined && item.coveredBy !== null) normalized.coveredBy = String(item.coveredBy);
	return normalized;
}

export function parseBootConfig(raw) {
	let data;
	try {
		data = JSON.parse(raw);
	} catch (err) {
		throw new BootConfigError(`${BOOT_CONFIG_FILE} 不是合法 JSON：${err.message}`);
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) {
		throw new BootConfigError(`${BOOT_CONFIG_FILE} 顶层必须是对象`);
	}
	const version = data.version ?? BOOT_CONFIG_VERSION;
	if (version !== BOOT_CONFIG_VERSION) {
		throw new BootConfigError(`version 只支持 ${BOOT_CONFIG_VERSION}（读到 ${JSON.stringify(data.version)}）`);
	}
	const list = data.sessions ?? [];
	if (!Array.isArray(list)) throw new BootConfigError("sessions 必须是数组");
	const globalLimits = normalizeLimits(data.limits, "limits");
	const warnings = [];
	const sessions = list.map((item, index) => normalizeBootSession(item, index, globalLimits, warnings));
	return { version, sessions, limits: globalLimits, warnings };
}

export function readBootConfig(configDir, { readFile = fs.readFileSync } = {}) {
	return readBootFile(bootConfigPath(configDir), { readFile });
}

export function readBootFile(file, { readFile = fs.readFileSync } = {}) {
	let raw;
	try {
		raw = readFile(file, "utf8");
	} catch (err) {
		if (err?.code === "ENOENT") {
			return { version: BOOT_CONFIG_VERSION, sessions: [], warnings: [], file, missing: true };
		}
		throw new BootConfigError(`读不了 ${file}：${err?.code ?? err?.message ?? err}`);
	}
	return { ...parseBootConfig(raw), file, missing: false };
}

export function latestActivityByCwd(rows = [], { realpath = realpathSafe } = {}) {
	const map = new Map();
	for (const row of rows) {
		const cwd = row?.path ?? row?.cwd;
		if (typeof cwd !== "string" || !cwd) continue;
		const ms = Number(row?.updatedAtMs ?? row?.lastUsedMs ?? (row?.lastUsedAt ? Date.parse(row.lastUsedAt) : Number.NaN) ?? Date.parse(row?.updatedAt ?? ""));
		const fallback = Number.isFinite(ms) ? ms : Date.parse(row?.updatedAt ?? row?.lastUsedAt ?? "not-a-date");
		const value = Number.isFinite(ms) ? ms : fallback;
		if (!Number.isFinite(value)) continue;
		const key = realpath(cwd);
		const prev = map.get(key);
		if (prev === undefined || value > prev) map.set(key, value);
	}
	return map;
}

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

/** 合并常驻配置项与名单项：同一 cwd 已有常驻 schedule 项时，名单项标 `coveredBy: "permanent"`（不重复拉起）。 */
export function mergeBootSessions(permanent = [], list = [], { realpath = realpathSafe } = {}) {
	const covered = new Set();
	for (const item of permanent) {
		if (bootTickOf(item) === "schedule" && item.enabled !== false) covered.add(realpath(item.cwd));
	}
	const seen = new Set();
	const merged = [...permanent];
	for (const item of list) {
		const rc = realpath(item.cwd);
		if (covered.has(rc)) {
			merged.push({ ...item, coveredBy: "permanent" });
			continue;
		}
		if (seen.has(rc)) continue;
		seen.add(rc);
		merged.push(item);
	}
	return merged;
}

/** 与 pi-auto boot-brief 同口径的「可投出首轮简报」判据：INBOX 非空，或 pointers 至少一条有效指向非空文件。 */
export function bootBriefUsable(cwd, { readText = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return null; } } } = {}) {
	const inbox = readText(path.join(cwd, ".pi", "boot", "INBOX.md"));
	if (inbox && inbox.trim()) return true;
	const pointers = readText(path.join(cwd, ".pi", "boot", "pointers"));
	if (!pointers) return false;
	for (const raw of pointers.split("\n")) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const m = /^(.*?)(?::(\d+))?$/.exec(line);
		const file = (m?.[1] ?? "").trim();
		const n = m?.[2] === undefined ? 20 : Number(m[2]);
		if (!file || file.startsWith("/") || file.split("/").includes("..") || !Number.isInteger(n) || n <= 0) continue;
		const text = readText(path.join(cwd, file));
		if (text && text.trim()) return true;
	}
	return false;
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

// ---------- 时长解析 ----------

// 严格时长解析唯一实现在 pi-plugin-kit（2026-12-18 lane D）；这里只转出，保持既有导出名。
export { parseDurationMs };

export function describeDuration(ms) {
	if (ms % 86400000 === 0) return `${ms / 86400000}d`;
	if (ms % 3600000 === 0) return `${ms / 3600000}h`;
	if (ms % 60000 === 0) return `${ms / 60000}m`;
	return `${Math.round(ms / 1000)}s`;
}

// ---------- hub 薄 HTTP 客户端 ----------

/**
 * 端点解析：委托 L1 `pi-hub-client`（2026-12-18 lane B）。本文件保留既有调用形状（options 对象）
 * 与返回的 `port` 字段（`--wait-ready` 超时提示文案用）。
 * 传输面（URL/鉴权头/超时信号/文本→JSON）已委托 `pi-hub-client#hubFetchJson`（lane H）；
 * `hubRequest` 只保留本包的 `{ok,status,data}` 形状、`hub_unreachable` 抛错口径与未解析端点守卫。
 */
export const resolveHubEndpoint = ({ env = process.env, port = null, configDir = null } = {}) =>
	resolveHubEndpointInClient(env, { port, configDir });

export async function hubRequest({
	endpoint,
	fetchImpl = fetch,
	method = "GET",
	apiPath,
	body,
	timeoutMs = 5000,
} = {}) {
	const target = { url: endpoint?.url ?? "<unresolved>", token: endpoint?.token ?? "" };
	let res;
	try {
		res = await hubFetchJson(target, { method, apiPath, body, timeoutMs, fetchImpl });
	} catch (error) {
		const err = new Error(`hub unreachable at ${target.url}${apiPath}: ${error?.message ?? error}`);
		err.code = "hub_unreachable";
		err.cause = error;
		throw err;
	}
	// 本包口径：非 JSON 非空响应交 {raw:text}；空响应/空 JSON 交 null；合法 JSON 交解析值。
	const data = res.parsed ? res.body : res.rawText ? { raw: res.rawText } : null;
	return { ok: res.ok === true, status: res.status, data };
}

export function resolveMaxLive({ env = process.env, configDir = null } = {}) {
	const dir = configDir || hubConfigDir(env);
	const settings = readJson(path.join(dir, "settings.json"));
	const normalize = (value) => {
		if (typeof value === "string" && /^\d+$/.test(value.trim())) value = Number(value.trim());
		if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 1_000_000) return null;
		return value;
	};
	const fromSettings = settings && typeof settings === "object" && !Array.isArray(settings) ? normalize(settings.maxLive) : null;
	if (fromSettings !== null) return fromSettings;
	const fromEnv = normalize(env?.PI_HUB_MAX_LIVE);
	if (fromEnv !== null) return fromEnv;
	return 0;
}

// ---------- 执行器（CLI 主体） ----------

export function bootUsage() {
	return [
		"taskboard boot [--tick boot|schedule|all] [--dry-run] [--json]",
		"               [--config FILE] [--state FILE] [--wait-ready 60s] [--desktop-grace 5m] [--port N]",
		"  开机/预约按 boot-sessions.json 白名单拉起会话（默认配置 ~/.config/pi-hub/boot-sessions.json）",
		"  --tick boot      只跑无 at/every 条目（带桌面闸门）",
		"  --tick schedule  只跑有 at/every 条目（不过桌面闸门）",
		"  --tick all       都跑（默认）",
		"  --dry-run        只判定并打印将拉起的会话，不建会话、不写状态",
		"  --json           stdout 只输出一个 JSON（warn 走 stderr）",
		"  --list-file F    名单文件（默认与 boot-sessions.json 同目录的 boot-list.txt；PI_TASKBOARD_BOOT_LIST 可覆盖）",
		"  --aliases-file F 别名表（默认同目录 boot-aliases.tsv；PI_TASKBOARD_BOOT_ALIASES 可覆盖）",
		"  --no-list        不读名单（只用 boot-sessions.json）",
	].join("\n");
}

function apiError(data, status) {
	const err = new Error(data?.error?.message ?? `HTTP ${status}`);
	err.code = data?.error?.code ?? null;
	return err;
}

/**
 * `taskboard boot` 执行体。返回 `{code, stdout, stderr}`（与 cli.mjs 的返回形状一致）。
 * 所有外部依赖（fetch/时钟/sleep/桌面探针/进程统计）都可注入，单测不联网、不 sleep。
 */
export async function runBoot({
	tick = "all",
	dryRun = false,
	json = false,
	config = null,
	state = null,
	waitReady = null,
	desktopGrace = null,
	port = null,
	listFile = null,
	aliasesFile = null,
	noList = false,
	env = process.env,
	fetchImpl = fetch,
	now = Date.now,
	sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	probeDesktop = null,
	readProcStat = null,
	execFileImpl = null,
	existsDir = (p) => fs.existsSync(p),
	realpath = realpathSafe,
	maxLive = null,
} = {}) {
	let out = "";
	let err = "";
	const appendOut = (line) => {
		out += `${line}\n`;
	};
	const appendErr = (line) => {
		err += `${line}\n`;
	};
	const emit = (line) => {
		if (!json) appendOut(line);
	};
	const warn = (line) => {
		if (json) appendErr(line);
		else appendOut(line);
	};
	const finish = (code) => ({ code, stdout: out, stderr: err });

	const tickValue = String(tick ?? "all").trim();
	if (!BOOT_TICKS.includes(tickValue)) {
		appendErr(`--tick 只支持 ${BOOT_TICKS.join(" | ")}（收到 ${tickValue || "空"}）`);
		return finish(BOOT_EXIT_CONFIG);
	}

	const configFlag = config === null || config === undefined || config === "" ? null : String(config);
	const configFile = configFlag ? path.resolve(expandHome(configFlag, env)) : defaultBootConfigPath(env);
	let cfg;
	try {
		cfg = readBootFile(configFile);
	} catch (e) {
		if (e instanceof BootConfigError) {
			appendErr(`taskboard boot: ${e.message}`);
			return finish(BOOT_EXIT_CONFIG);
		}
		throw e;
	}
	const configWarnings = Array.isArray(cfg.warnings) ? cfg.warnings : [];
	for (const w of configWarnings) {
		warn(`BOOT warn ${w.code} cwd=${w.cwd} index=${w.index} field=${w.field} ${w.message}`);
	}

	// ---- 名单（boot-list.txt + boot-aliases.tsv）：运行期叠加，不写回 boot-sessions.json ----
	const configDirPath = path.dirname(configFile);
	const listFlag = listFile === null || listFile === undefined || listFile === "" ? null : String(listFile);
	const listDisabled = noList === true;
	const listEnv = env?.PI_TASKBOARD_BOOT_LIST?.trim() || null;
	const listPath = listDisabled
		? null
		: listFlag
			? path.resolve(expandHome(listFlag, env))
			: listEnv
				? path.resolve(expandHome(listEnv, env))
				: path.join(configDirPath, BOOT_LIST_FILE);
	const aliasesFlag = aliasesFile === null || aliasesFile === undefined || aliasesFile === "" ? null : String(aliasesFile);
	const aliasesEnv = env?.PI_TASKBOARD_BOOT_ALIASES?.trim() || null;
	const aliasesPath = aliasesFlag
		? path.resolve(expandHome(aliasesFlag, env))
		: aliasesEnv
			? path.resolve(expandHome(aliasesEnv, env))
			: path.join(configDirPath, BOOT_ALIASES_FILE);
	let listInfo = { file: listPath, missing: true, disabled: listDisabled, aliasesFile: aliasesPath, aliases: 0, errors: [], warnings: [] };
	let listSessions = [];
	if (listPath) {
		let aliasMap = new Map();
		let aliasesText = null;
		try {
			aliasesText = fs.readFileSync(aliasesPath, "utf8");
		} catch (e) {
			if (e?.code !== "ENOENT") {
				appendErr(`taskboard boot: 读不了别名表 ${aliasesPath}：${e?.code ?? e?.message ?? e}`);
				return finish(BOOT_EXIT_CONFIG);
			}
		}
		if (aliasesText !== null) {
			const parsedAliases = parseAliases(aliasesText);
			if (parsedAliases.errors.length) {
				for (const e of parsedAliases.errors) appendErr(`taskboard boot: ${BOOT_ALIASES_FILE} line ${e.line}: ${e.message}`);
				return finish(BOOT_EXIT_CONFIG);
			}
			aliasMap = parsedAliases.map;
		}
		let listText = null;
		try {
			listText = fs.readFileSync(listPath, "utf8");
		} catch (e) {
			if (e?.code !== "ENOENT") {
				appendErr(`taskboard boot: 读不了名单 ${listPath}：${e?.code ?? e?.message ?? e}`);
				return finish(BOOT_EXIT_CONFIG);
			}
		}
		if (listText !== null) {
			const parsedList = parseBootList(listText, {
				aliases: aliasMap,
				nowMs: now(),
				homeDir: expandHome("~", env),
				parseAt: parseAtLocal,
			});
			if (parsedList.errors.length) {
				for (const e of parsedList.errors) appendErr(`taskboard boot: ${BOOT_LIST_FILE} line ${e.line}: ${e.message}`);
				return finish(BOOT_EXIT_CONFIG);
			}
			for (const w of parsedList.warnings) warn(`BOOT warn list_duplicate line=${w.line} alias=${w.alias ?? "-"} ${w.message}`);
			listSessions = parsedList.sessions.map((item, index) => normalizeBootSession(item, index, cfg.limits));
			listInfo = { file: listPath, missing: false, disabled: false, aliasesFile: aliasesPath, aliases: aliasMap.size, errors: [], warnings: parsedList.warnings };
		}
	}
	const sessions = mergeBootSessions(cfg.sessions, listSessions, { realpath });

	// ---- 图形桌面闸门（只对 boot tick 生效） ----
	let gate = null;
	const graceRaw = desktopGrace === null || desktopGrace === undefined || desktopGrace === "" ? null : String(desktopGrace);
	if (graceRaw !== null) {
		const graceMs = parseDurationMs(graceRaw);
		if (graceMs === null) {
			appendErr("--desktop-grace 格式：5m / 90s");
			return finish(BOOT_EXIT_CONFIG);
		}
		if (tickValue !== "boot") {
			warn(`BOOT warn desktop_gate=ignored tick=${tickValue}`);
		} else if (dryRun) {
			emit(`BOOT dry-run desktop_gate=bypassed grace=${describeDuration(graceMs)}`);
		} else {
			const bt = readProcStat ? bootTimeMs({ readFile: readProcStat, nowMs: now() }) : bootTimeMs({ nowMs: now() });
			if (!bt.ok) warn("BOOT warn desktop_gate=no_btime（读不到 /proc/stat btime，grace 从此刻起算）");
			const probe = probeDesktop ?? (() => isDesktopActive({ execFileImpl: execFileImpl ?? execFile }));
			gate = await awaitDesktopGate({ graceMs, bootMs: bt.bootMs, probe, now, sleep, log: emit });
			if (gate.skipped) {
				const skipped = sessions
					.map((item, index) => ({ item, index }))
					.filter(({ item }) => bootTickOf(item) === "boot")
					.map(({ item, index }) => ({
						index,
						cwd: item.cwd,
						realCwd: realpath(item.cwd),
						name: item.name,
						model: item.model,
						prompt: item.prompt,
						action: "skip",
						reason: "desktop_present",
					}));
				for (const entry of skipped) emit(`BOOT skip cwd=${entry.realCwd} reason=desktop_present`);
				if (json) {
					appendOut(
						JSON.stringify(
							{
								file: cfg.file,
								missing: Boolean(cfg.missing),
								dryRun,
								warnings: configWarnings,
								gate: { skipped: true, waitedMs: gate.waitedMs, polls: gate.polls },
								opened: [],
								skipped,
							},
							null,
							2,
						),
					);
				}
				return finish(0);
			}
		}
	}

	const endpoint = resolveHubEndpoint({ env, port });
	const hubCfgDir = hubConfigDir(env);
	const stateFile = state !== null && state !== undefined && String(state).trim() !== ""
		? path.resolve(expandHome(String(state), env))
		: configFlag
			? path.join(path.dirname(configFile), BOOT_STATE_FILE)
			: defaultBootStatePath(env);

	// ---- --wait-ready：轮询 /v1/health 到超时 ----
	const waitRaw = waitReady === null || waitReady === undefined || waitReady === "" ? null : String(waitReady);
	if (waitRaw !== null) {
		const waitMs = parseDurationMs(waitRaw);
		if (waitMs === null) {
			appendErr("--wait-ready 格式：60s / 2m");
			return finish(BOOT_EXIT_CONFIG);
		}
		const deadline = now() + waitMs;
		for (;;) {
			let healthy = false;
			try {
				const health = await hubRequest({ endpoint, fetchImpl, method: "GET", apiPath: HUB_PATHS.health, timeoutMs: 1500 });
				healthy = health.ok && health.data?.ok === true;
			} catch {
				healthy = false;
			}
			if (healthy) break;
			if (now() >= deadline) {
				appendErr(`taskboard boot: hub 在 ${describeDuration(waitMs)} 内没有就绪（端口 ${endpoint?.port ?? "?"}）`);
				break;
			}
			await sleep(500);
		}
	}

	// ---- live 集合（必须校验 data.live === true） ----
	let live = [];
	let skipAllReason = null;
	try {
		const res = await hubRequest({ endpoint, fetchImpl, method: "GET", apiPath: `${HUB_PATHS.sessions}?live=1`, timeoutMs: 5000 });
		if (!res.ok) skipAllReason = "hub_unreachable";
		else if (res.data?.live !== true) skipAllReason = "hub_too_old";
		else if (Array.isArray(res.data?.sessions)) live = res.data.sessions;
	} catch {
		skipAllReason = "hub_unreachable";
	}

	// ---- 工作区（inactive 标记 + 最近活动） ----
	let inactive = new Set();
	let latestActivity = new Map();
	try {
		const res = await hubRequest({ endpoint, fetchImpl, method: "GET", apiPath: `${HUB_PATHS.workspaces}?limit=2000`, timeoutMs: 5000 });
		if (!res.ok) {
			warn(`BOOT warn workspaces_unreadable status=${res.status}（inactive 标记与最近活动按空集合处理）`);
		} else if (Array.isArray(res.data?.workspaces)) {
			for (const row of res.data.workspaces) {
				const normalized = normalizeWorkspacePath(row?.path);
				if (!normalized) continue;
				if (row?.inactive === true) inactive.add(normalized);
				const ms = row?.lastUsedAt ? Date.parse(row.lastUsedAt) : Number.NaN;
				if (Number.isFinite(ms)) {
					const key = realpath(normalized);
					const prev = latestActivity.get(key);
					if (prev === undefined || ms > prev) latestActivity.set(key, ms);
				}
			}
		}
	} catch {
		warn("BOOT warn workspaces_unreachable（inactive 标记与最近活动按空集合处理）");
	}

	const ledger = readBootLedger(stateFile);
	const lastRun = ledger.runs;
	if (!ledger.ok && !ledger.missing && Boolean(sessions.length)) {
		warn(`BOOT warn state_unreadable file=${stateFile} version=${ledger.version ?? "none"}（今日 kickoff 计数按 0 起算）`);
	}
	const tally = new Map();
	for (const [cwd, entry] of Object.entries(ledger.days[localDateKey(new Date(now()))] ?? {})) {
		tally.set(cwd, Number(entry?.kickoffs) || 0);
	}

	// ---- 成本读数（仅当有条目配了 costPerDayUsd 才调 /v1/usage） ----
	const needsCost = sessions.some((item) => item.limits?.costPerDayUsd != null);
	let costByCwd = new Map();
	let costInfo = null;
	if (needsCost) {
		const sinceMs = localDayStartMs(new Date(now()));
		const sinceIso = new Date(sinceMs).toISOString();
		try {
			const res = await hubRequest({
				endpoint,
				fetchImpl,
				method: "GET",
				apiPath: `${HUB_PATHS.usage}?since=${encodeURIComponent(sinceIso)}`,
				timeoutMs: 5000,
			});
			if (!res.ok) {
				warn(`BOOT warn usage_unavailable status=${res.status}（成本按无读数处理，不拦）`);
			} else if (!res.data || typeof res.data !== "object" || typeof res.data.byCwd !== "object" || res.data.byCwd === null) {
				warn("BOOT warn usage_unavailable bad_response（成本按无读数处理，不拦）");
			} else {
				const map = new Map();
				for (const [key, value] of Object.entries(res.data.byCwd)) {
					const usd = Number(value);
					if (key && Number.isFinite(usd)) map.set(key, usd);
				}
				costByCwd = map;
				costInfo = {
					costUsd: Number.isFinite(Number(res.data.costUsd)) ? Number(res.data.costUsd) : null,
					sessions: Number.isFinite(Number(res.data.sessions)) ? Number(res.data.sessions) : null,
					unreadable: Number.isFinite(Number(res.data.unreadable)) ? Number(res.data.unreadable) : null,
				};
			}
		} catch {
			warn("BOOT warn usage_unreachable（成本按无读数处理，不拦）");
		}
	}

	const effectiveMaxLive = maxLive !== null && maxLive !== undefined ? Number(maxLive) || 0 : resolveMaxLive({ env, configDir: hubCfgDir });
	const plan = planBootSessions({
		sessions,
		live,
		maxLive: effectiveMaxLive,
		latestActivity,
		tick: tickValue,
		lastRun,
		kickoffs: tally,
		costByCwd,
		inactive,
		nowMs: now(),
		existsDir,
		realpath,
	});

	let opened = [];
	let skipped = [];
	for (const decision of plan.decisions) {
		if (decision.action === "open" && !bootBriefUsable(decision.cwd)) {
			warn(`BOOT warn no-brief cwd=${decision.realCwd}（缺可用的 .pi/boot/pointers 与 INBOX.md：拉起的会话无首轮简报）`);
		}
	}
	if (skipAllReason) {
		for (const decision of plan.decisions) {
			const entry = { ...decision, action: "skip", reason: skipAllReason };
			skipped.push(entry);
			emit(`BOOT skip cwd=${entry.realCwd} reason=${skipAllReason}`);
		}
	} else {
		const result = await executeBoot({
			decisions: plan.decisions,
			dryRun,
			log: (line) => (String(line).startsWith("BOOT warn") ? warn(line) : emit(line)),
			openSession: async ({ cwd, name, model }) => {
				const res = await hubRequest({
					endpoint,
					fetchImpl,
					method: "POST",
					apiPath: HUB_PATHS.sessions,
					body: {
						cwd,
						...(name ? { name } : {}),
						...(model ? { model } : {}),
						// 单通道注入：所有条目一律带 boot:true（首轮由 pi-auto boot-brief 注入，不再发 prompt）。
						boot: true,
					},
					timeoutMs: BOOT_OPEN_TIMEOUT_MS,
				});
				if (!res.ok) throw apiError(res.data, res.status);
				if (res.data?.boot === undefined) {
					warn("BOOT warn boot_env=unsupported（hub 未回显 boot；升级 hub 后开机简报才会注入）");
				} else if (res.data.boot !== true) {
					warn(`BOOT warn boot_env=attached cwd=${cwd}（会话被别的 pi 持有，不 spawn，简报不会注入）`);
				}
				return res.data?.session ?? null;
			},
		});
		opened = result.opened;
		skipped = result.skipped;
	}

	// 配额判定读数单独一行（journal 对账）
	for (const entry of skipped) {
		if (entry.reason !== "quota_kickoffs" && entry.reason !== "quota_cost") continue;
		const q = entry.quota ?? {};
		const limit = q.limit ?? {};
		const cost = q.costTodayUsd == null ? "-" : `$${q.costTodayUsd.toFixed(3)}`;
		const costLimit = limit.costPerDayUsd == null ? "-" : `$${limit.costPerDayUsd.toFixed(2)}`;
		emit(
			`BOOT quota cwd=${entry.realCwd} reason=${entry.reason} kickoffs=${q.kickoffsToday ?? 0}/${limit.kickoffsPerDay ?? "-"} cost=${cost}/${costLimit}`,
		);
	}

	// 去重状态：只在真的 BOOT ok 后写（dry-run / skip 不写）；prompt 已废弃，无 prompt 失败分支。
	if (!dryRun && opened.length) {
		const runs = new Map(lastRun);
		const stamp = now();
		let days = ledger.days;
		for (const entry of opened) {
			runs.set(bootStateKey(sessions[entry.index] ?? {}, entry.realCwd), stamp);
			days = recordKickoff(days, entry.realCwd, new Date(stamp));
		}
		try {
			writeBootState(stateFile, runs, { days });
		} catch (e) {
			warn(`BOOT warn state_write_failed file=${stateFile} err=${e?.code ?? e?.message ?? e}`);
		}
	}

	if (json) {
		appendOut(
			JSON.stringify(
				{
					file: cfg.file,
					missing: Boolean(cfg.missing),
					dryRun,
					warnings: configWarnings,
					list: listInfo,
					sessionsTotal: sessions.length,
					gate: gate ? { skipped: false, waitedMs: gate.waitedMs, polls: gate.polls } : null,
					liveBefore: plan.liveBefore,
					willOpen: plan.willOpen,
					liveAfter: plan.liveAfter,
					quota: {
						date: localDateKey(new Date(now())),
						kickoffsToday: Object.fromEntries([...tally.entries()].sort()),
						costTodayUsd: costInfo ? Object.fromEntries([...costByCwd.entries()].sort()) : null,
						scanned: costInfo,
					},
					opened,
					skipped,
				},
				null,
				2,
			),
		);
	}
	return finish(0);
}
