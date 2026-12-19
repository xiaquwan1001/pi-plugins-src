// boot/schedule.mjs —— cron/at 解析、限额与调度判定（纯函数，无 I/O）。

export const DEFAULT_WINDOW_MINUTES = 10;
export const MIN_WINDOW_MINUTES = 1;
export const MAX_WINDOW_MINUTES = 120;
export const BOOT_TICKS = ["boot", "schedule", "all"];
export const AT_CATCH_UP_MS = 23 * 3_600_000;
export class BootConfigError extends Error {
	constructor(message) {
		super(message);
		this.name = "BootConfigError";
		this.code = "boot_config_invalid";
	}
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
export function describeDuration(ms) {
	if (ms % 86400000 === 0) return `${ms / 86400000}d`;
	if (ms % 3600000 === 0) return `${ms / 3600000}h`;
	if (ms % 60000 === 0) return `${ms / 60000}m`;
	return `${Math.round(ms / 1000)}s`;
}
