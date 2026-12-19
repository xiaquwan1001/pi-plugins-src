// boot/config.mjs —— boot 配置路径、配置解析（v1）、名单合并与可投简报判据。
import fs from "node:fs";
import path from "node:path";

import { agentDir } from "pi-plugin-kit";
import { hubConfigDir } from "pi-hub-client";

import { expandHome } from "../paths.mjs";
import { BOOT_STATE_FILE } from "./ledger.mjs";
import { BootConfigError, effectiveLimits, normalizeLimits, normalizeSchedule, bootTickOf } from "./schedule.mjs";

export const BOOT_CONFIG_VERSION = 1;
export const BOOT_CONFIG_FILE = "boot-sessions.json";
export const DEFAULT_MAX_AGE_HOURS = 24;
/** 配置问题的退出码（其它一律 0）。 */
export const BOOT_EXIT_CONFIG = 2;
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
function optionalString(value, field, index) {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string") throw new BootConfigError(`sessions[${index}].${field} 必须是字符串`);
	const trimmed = value.trim();
	return trimmed ? trimmed : null;
}
// ---------- 配置读取 ----------

export function normalizeBootSession(item, index = 0, globalLimits = { kickoffsPerDay: null, costPerDayUsd: null }, warnings = null) {
	if (!item || typeof item !== "object" || Array.isArray(item)) {
		throw new BootConfigError(`sessions[${index}] 必须是对象`);
	}
	const cwd = item.cwd;
	if (typeof cwd !== "string" || !cwd.trim()) throw new BootConfigError(`sessions[${index}].cwd 必填`);
	if (!path.isAbsolute(cwd)) throw new BootConfigError(`sessions[${index}].cwd 必须是绝对路径（读到 ${cwd}）`);
	// 默认关：只有显式 `enabled: true` 才允许 boot 拉起（避免配置漏写字段被默认启用）。
	const enabled = item.enabled ?? false;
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
