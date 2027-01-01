/**
 * pi-agent-handoff 的只读契约出口（`pi-agent-handoff/contract`）：
 * 「这个会话当初从哪份 handoff brief / goal 接手」——给 pi-mailbox 等外部只读消费方用的**历史上下文**。
 *
 * 重要语义（API v1，向后兼容新增历史标记与批内入口）：交接审计只是运行历史轨迹，不是当前认领，也不是任务状态机。
 *   - `dispatch` / `swapped` 只说明当时有一次成功交接；不推断任务已完成、失败或承接会话仍持有工作；
 *   - 历史上下文始终带 `historical:true` / `active:false` / `activeClaim:false` / `claimStatus:"historical"`，
 *     `isActiveHandoffClaim` / `filterActiveHandoffClaims` 永远不会把历史记录输出为活跃认领；
 *   - 当前有效认领只来自 `pi-taskboard/contract`，不要用历史上下文做硬性路由排除。
 *   - readHandoffRoute 只追溯已确认交出的回调地址，不授予新会话调度权。
 *
 * 真源是只读审计 `<agentDir>/state/agent-handoff/audit.log`（含 `audit.log.<数字>` 轮转）：
 *   - hub 路径成功投递写 `event:"dispatch"` + `toSessionId` + `goal`/`briefFile`；
 *   - TUI 换会话写 `event:"swapped"` + `replacementSessionId` + `goal`/`briefFile`。
 * 本模块只读、纯 Node、零宿主 import；任何读失败/并发轮转/坏行/越界路径都 fail-open（空上下文），
 * 不改任何交接状态；cwd 只用于核对工作区，brief 只允许落在 `<state>/briefs/` 子树内。
 * 批量读取（`readHandoffContexts` / `annotateHandoffContexts`）对每份审计文件只完整读取一次，
 * 在单遍扫描里为多个会话取最新历史上下文。
 */
import fs from "node:fs";
import path from "node:path";

import { agentDir, canonPath, expandHome } from "pi-plugin-kit";

export const HANDOFF_CONTRACT_API_VERSION = 1;

const TITLE_MAX_CHARS = 120;

function stateRootFromEnv(env = process.env) {
	const raw = typeof env?.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "";
	// 与扩展入口 agentDirFromEnv 同口径：`PI_CODING_AGENT_DIR=~` 展开家目录，其余走 kit.agentDir。
	const dir = raw === "~" ? expandHome("~", env) : agentDir(env);
	return path.join(dir, "state", "agent-handoff");
}

/** `<agentDir>/state/agent-handoff`（与交接扩展的 stateDir 同式）。 */
export function handoffStateRoot(env = process.env) {
	return stateRootFromEnv(env);
}

/** `<stateDir>/briefs`：brief 归档目录（安全读取白名单根）。 */
export function handoffBriefsDir(env = process.env) {
	return path.join(stateRootFromEnv(env), "briefs");
}

function clampTitle(value) {
	if (typeof value !== "string") return null;
	const line = value.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
	if (!line) return null;
	const chars = Array.from(line);
	return chars.length > TITLE_MAX_CHARS ? `${chars.slice(0, TITLE_MAX_CHARS - 1).join("")}…` : line;
}

function textOrNull(value) {
	if (typeof value !== "string") return null;
	const text = value.trim();
	return text || null;
}

/** 只接受 `<briefsDir>` 子树内真实存在的普通文件；越界/符号链接逃逸/不存在 ⇒ null。 */
function safeBriefFile(raw, briefsDir) {
	if (typeof raw !== "string" || !raw.trim()) return null;
	try {
		const base = fs.realpathSync(briefsDir);
		const real = fs.realpathSync(raw);
		if (real !== base && !real.startsWith(`${base}${path.sep}`)) return null;
		if (!fs.statSync(real).isFile()) return null;
		return real;
	} catch {
		return null;
	}
}

function briefFirstLine(file, cache) {
	if (cache?.has(file)) return cache.get(file);
	let title = null;
	try {
		const text = fs.readFileSync(file, "utf8");
		for (const line of text.split(/\r?\n/)) {
			const cleaned = line.replace(/^\s{0,3}#{1,6}\s*/, "").trim();
			if (!cleaned) continue;
			if (cleaned.startsWith("```")) continue;
			title = clampTitle(cleaned);
			break;
		}
	} catch {
		/* 读失败按没有标题处理 */
	}
	cache?.set(file, title);
	return title;
}

function normalizeNow(now) {
	if (typeof now === "number" && Number.isFinite(now)) return now;
	if (now instanceof Date && Number.isFinite(now.getTime())) return now.getTime();
	if (typeof now === "string" && now.trim()) {
		const parsed = Date.parse(now);
		if (Number.isFinite(parsed)) return parsed;
	}
	return Date.now();
}

function targetSessionIdOf(target) {
	if (typeof target === "string") return target.trim();
	return typeof target?.sessionId === "string" ? target.sessionId.trim() : "";
}

/** 审计记录指向的接手会话（兼容旧字段与新别名）。 */
function recordTargetSessionId(record) {
	if (!record || typeof record !== "object") return "";
	for (const key of ["toSessionId", "replacementSessionId", "targetSessionId", "handoffSessionId"]) {
		const value = textOrNull(record[key]);
		if (value) return value;
	}
	return "";
}

/** 审计记录来源会话（旧字段 sessionId / fromSessionId / from）。 */
function recordSourceSessionId(record) {
	if (!record || typeof record !== "object") return null;
	for (const key of ["fromSessionId", "sessionId", "from"]) {
		const value = textOrNull(record[key]);
		if (value) return value;
	}
	return null;
}

function recordEvent(record) {
	if (!record || typeof record !== "object") return null;
	const event = textOrNull(record.event) ?? textOrNull(record.eventType);
	return event === "dispatch" || event === "swapped" ? event : null;
}

/** 历史匹配：只认成功 dispatch / swapped；拒收/失败 dispatch（带 reason）不算。 */
function matchesHistoryRecord(record) {
	const event = recordEvent(record);
	if (!event) return false;
	if (event === "dispatch" && record.reason) return false;
	return Boolean(recordTargetSessionId(record));
}

function buildHistoricalContext(record, sessionId, briefsDir, observedAt, briefCache) {
	const goal = clampTitle(record.goal);
	const briefFile = safeBriefFile(record.briefFile, briefsDir);
	const title = goal ?? (briefFile ? briefFirstLine(briefFile, briefCache) : null);
	if (!title) return null;
	const fromSessionId = recordSourceSessionId(record);
	const at = textOrNull(record.ts) ?? textOrNull(record.at);
	const event = recordEvent(record);
	return {
		kind: "handoff-history",
		source: "handoff",
		historical: true,
		active: false,
		activeClaim: false,
		claimStatus: "historical",
		title,
		goal,
		briefFile,
		sessionId,
		sourceSessionId: fromSessionId,
		fromSessionId,
		at,
		event,
		via: textOrNull(record.via),
		observedAt: new Date(observedAt).toISOString(),
	};
}

/** 审计日志 + 历史轮转文件（新→旧按 mtime 排序；只认 `audit.log` / `audit.log.<数字>`）。 */
function auditFiles(stateDir) {
	const names = ["audit.log"];
	let entries = [];
	try {
		entries = fs.readdirSync(stateDir);
	} catch {
		return [path.join(stateDir, "audit.log")];
	}
	for (const name of entries) {
		if (/^audit\.log\.\d+$/.test(name)) names.push(name);
	}
	const withTime = names.map((name) => {
		const file = path.join(stateDir, name);
		let mtime = -1;
		try {
			mtime = fs.statSync(file).mtimeMs;
		} catch {
			/* 不存在/缺失轮转文件 */
		}
		return { file, mtime };
	});
	return withTime
		.sort((a, b) => b.mtime - a.mtime)
		.map((item) => item.file);
}

function auditRoot(opts) {
	return typeof opts.stateDir === "string" && opts.stateDir.trim() ? opts.stateDir : stateRootFromEnv(opts.env ?? process.env);
}

function* auditRecords(stateDir, needle) {
	for (const file of auditFiles(stateDir)) {
		let text;
		try {
			text = fs.readFileSync(file, "utf8");
		} catch {
			continue;
		}
		if (needle && !text.includes(needle)) continue;
		const lines = text.split(/\r?\n/);
		for (let i = lines.length - 1; i >= 0; i -= 1) {
			const line = lines[i].trim();
			if (!line || (needle && !line.includes(needle))) continue;
			let record;
			try {
				record = JSON.parse(line);
			} catch {
				continue;
			}
			yield record;
		}
	}
}

// Resolve a local pointer only for its recorded recipient. Never guess from the
// newest file in a workspace, a session_start observation, or text in a prompt.
export function readHandoffPointer({ sessionId, cwd } = {}, opts = {}) {
	if (!textOrNull(sessionId) || sessionId === "unknown" || !textOrNull(cwd) || !path.isAbsolute(cwd)) return null;
	const stateDir = auditRoot(opts);
	const workspace = canonPath(cwd, opts.env);
	let pointer = null;
	for (const row of auditRecords(stateDir, JSON.stringify(sessionId))) {
		const to = row?.event === "dispatch" && row.provider === "hub" ? row.toSessionId
			: row?.event === "swapped" && !row.provider ? row.replacementSessionId : null;
		if (to !== sessionId || row.reason || row.promptFailed || row.ok === false) continue;
		if (row.kickoffMode !== "pointer" || (row.relation !== undefined && row.relation !== "handoff") ||
			!textOrNull(row.cwd) || !path.isAbsolute(row.cwd) || canonPath(row.cwd, opts.env) !== workspace ||
			!textOrNull(row.sessionId) || row.sessionId === sessionId || row.sessionId === "unknown") return null;
		const dir = path.join(stateDir, "briefs");
		const file = safeBriefFile(row.briefFile, dir);
		if (!file || (pointer && pointer !== file)) return null;
		// Only the archive itself, not a link to a different brief or a nested directory.
		try {
			if (path.dirname(row.briefFile) !== dir || !fs.lstatSync(row.briefFile).isFile()) return null;
		} catch {
			return null;
		}
		pointer = file;
	}
	return pointer;
}

// TUI session_start can precede model refusal; require the command's actual swap.
// Never infer a target from a PID, workspace recency, a brief or last-handoff.json.
function* confirmedDepartures({ sessionId, cwd, since } = {}, opts, chain = false) {
	const from = textOrNull(sessionId);
	const start = typeof since === "string" ? Date.parse(since) : NaN;
	const end = normalizeNow(opts.now);
	if (!from || from === "unknown" || !Number.isFinite(start) || !textOrNull(cwd) || !path.isAbsolute(cwd)) return;
	const env = opts.env ?? process.env;
	const workspace = canonPath(cwd, env);
	for (const record of auditRecords(auditRoot(opts), chain ? undefined : JSON.stringify(from))) {
		const source = record?.sessionId;
		if (!textOrNull(source) || source === "unknown" || (!chain && source !== from)) continue;
		if (record.reason || record.promptFailed || record.ok === false) continue;
		if (record.relation !== undefined && record.relation !== "handoff") continue;
		const to = record.event === "dispatch" && record.provider === "hub" ? record.toSessionId
			: record.event === "swapped" ? record.replacementSessionId : null;
		if (typeof to !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(to) || to === source || to === "unknown") continue;
		const at = typeof record.ts === "string" ? Date.parse(record.ts) : NaN;
		if (!(at >= start && at <= end)) continue;
		if (!textOrNull(record.cwd) || !path.isAbsolute(record.cwd) || canonPath(record.cwd, env) !== workspace) continue;
		yield { fromSessionId: source, toSessionId: to, event: record.event, at: record.ts };
	}
}

/** A positive, time-scoped departure receipt, not a claim by the replacement. */
export function readHandoffDeparture(target, opts = {}) {
	return confirmedDepartures(target, opts).next().value ?? null;
}

/** Resolve an existing self-subscription at send time. Read each audit file once.
 * The first transfer after subscribing wins; resuming an old session and handing
 * it off again must not divert earlier subscriptions from their new owner. */
export function readHandoffRoute(target, opts = {}) {
	const edges = [...confirmedDepartures(target, opts, true)];
	if (!edges.length) return null;
	// Audit files are scanned newest first. Preserve append order for equal timestamps.
	edges.reverse().sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
	let sessionId = target.sessionId.trim();
	const seen = new Set([sessionId]);
	const departures = [];
	for (const edge of edges) {
		if (edge.fromSessionId !== sessionId) continue;
		departures.push(edge);
		sessionId = edge.toSessionId;
		if (seen.has(sessionId)) return { sessionId: null, departures, reason: "handoff-cycle" };
		seen.add(sessionId);
	}
	return departures.length ? { sessionId, departures } : null;
}

/** One pass per audit file; newest usable context for each requested session. */
function collectHistoricalContexts(sessionIds, opts) {
	const wanted = new Set(sessionIds.map(textOrNull).filter(Boolean));
	const result = new Map();
	if (wanted.size === 0) return result;
	const stateDir = auditRoot(opts);
	const briefsDir = path.join(stateDir, "briefs");
	const observedAt = normalizeNow(opts.now);
	const briefCache = new Map();
	for (const record of auditRecords(stateDir)) {
		if (!matchesHistoryRecord(record)) continue;
		const sessionId = recordTargetSessionId(record);
		if (!wanted.has(sessionId) || result.has(sessionId)) continue;
		const context = buildHistoricalContext(record, sessionId, briefsDir, observedAt, briefCache);
		if (context) result.set(sessionId, context);
	}
	return result;
}

/**
 * 读一个会话的交接历史上下文（只读）。命中审计里最新一条可用的成功 `dispatch`/`swapped` 记录，
 * 返回带 `at`/事件类型/来源标识的历史上下文；结构上明确不属于当前认领。
 * 找不到/坏数据/越界路径/无 sessionId 一律返回 `null`（调用方按空上下文 fail-open）。
 *
 * @param {{sessionId?:string}} target
 * @param {{env?:Record<string,string|undefined>, stateDir?:string, now?:number}} [opts]
 */
export function readHandoffContext(target = {}, opts = {}) {
	const sessionId = targetSessionIdOf(target);
	if (!sessionId) return null;
	return collectHistoricalContexts([sessionId], opts).get(sessionId) ?? null;
}

/**
 * 批内读取多个会话的交接历史上下文：返回 `Map<sessionId, HandoffContext>`。
 * 每份审计文件只完整读取一次，不随会话数线性重复读取；接受字符串数组或 `{sessionId}` 数组。
 * 无会话 ID 的条目被忽略；查不到时不放入 Map（调用方用 `map.get(id) ?? null`）。
 *
 * @param {Array<string | {sessionId?:string}>} targets
 * @param {{env?:Record<string,string|undefined>, stateDir?:string, now?:number}} [opts]
 */
export function readHandoffContexts(targets = [], opts = {}) {
	const sessionIds = Array.isArray(targets) ? targets.map(targetSessionIdOf).filter(Boolean) : [];
	return collectHistoricalContexts(sessionIds, opts);
}

/**
 * 给列表条目批内附上 `handoffContext`（历史上下文；不修改入参对象）。
 * 一次扫描所有审计文件，适合 `annotate`/`--list` 这类列表读取；不改写审计日志。
 *
 * @param {Array<Record<string, any>>} entries
 * @param {{env?:Record<string,string|undefined>, stateDir?:string, now?:number}} [opts]
 */
export function annotateHandoffContexts(entries = [], opts = {}) {
	if (!Array.isArray(entries)) return [];
	const contexts = readHandoffContexts(
		entries.map((entry) => targetSessionIdOf(entry)),
		opts,
	);
	return entries.map((entry) => ({
		...(entry && typeof entry === "object" ? entry : {}),
		handoffContext: contexts.get(targetSessionIdOf(entry)) ?? null,
	}));
}

/**
 * 判断一个值是否是「当前有效交接认领」。交接审计只产生历史上下文，因此对任何历史/旧导出值恒为 false；
 * 仅用于让过滤方显式确认不会把历史记录输出为活跃。
 */
export function isActiveHandoffClaim(value) {
	return Boolean(
		value &&
			typeof value === "object" &&
			value.kind === "handoff-active-claim" &&
			value.active === true &&
			value.activeClaim === true &&
			value.historical === false &&
			value.claimStatus === "active",
	);
}

/** 过滤出当前有效交接认领；对审计历史上下文/旧导出恒返回空数组。 */
export function filterActiveHandoffClaims(items) {
	return Array.isArray(items) ? items.filter(isActiveHandoffClaim) : [];
}

/**
 * 旧导出，保留形状兼容：仍返回 `{source:"handoff", title, goal, briefFile, sessionId, at, event}`，
 * 但明确标注为历史/非活跃认领（`historical:true`、`active:false`、`activeClaim:false`、
 * `claimStatus:"historical"`）。消费方不得再把它当成可排除会话的当前认领；新代码请用
 * `readHandoffContext` / `readHandoffContexts` / `annotateHandoffContexts`。
 *
 * @param {{sessionId?:string}} target
 * @param {{env?:Record<string,string|undefined>, stateDir?:string, now?:number}} [opts]
 */
export function readHandoffClaim(target = {}, opts = {}) {
	const context = readHandoffContext(target, opts);
	if (!context) return null;
	return {
		source: "handoff",
		title: context.title,
		goal: context.goal,
		briefFile: context.briefFile,
		sessionId: context.sessionId,
		at: context.at,
		event: context.event,
		historical: true,
		active: false,
		activeClaim: false,
		claimStatus: "historical",
	};
}
