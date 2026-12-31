/**
 * 会话「当前认领任务」的只读读面（`pi-mailbox/tasks`）：
 * 信箱名册只说明谁在线，不说明这个会话已经接了哪件活。这里把「谁在线」补上任务归属，供
 * `mailbox-send --list` 展示与 `mailbox-send --avoid-claimed` 路由过滤使用。
 *
 * 语义（API v2）：
 *   - `claimedTask` **只**来自 `pi-taskboard/contract` 的当前有效认领
 *     （doing/reserved 有效租约或成员槽）；保留 `observedAt` / `expiresAt` / `status` / `matchedBy`。
 *     过期租约、终态/释放/归档/另一会话的认领由任务板契约过滤，本模块只接受 active 形状。
 *   - `handoffContext` 是独立字段，来自 `pi-agent-handoff/contract` 的历史交接上下文（`historical:true`、
 *     `active:false`、`claimStatus:"historical"`）。它只供 `--list` 展示，**永不进入** `claimedTask`
 *     或 `--avoid-claimed` 排除集合。
 *   - 有 `sessionId` 时只按 sessionId 精确匹配，不跨会话回退 PID；仅无 sessionId 的在线条目允许按
 *     PID + procStart 兜底（由任务板契约执行，缺/不符不猜）。
 *   - 两个来源都是可选 peer：没装包、读失败、未知未来 schema、缺库/缺文件、未命中等一律返回
 *     `null`（fail-open，调用方按无活跃认领处理；可能把消息投给已有工作的会话，需由调用方知情）。
 *     本模块只读、不写盘、不写日志。
 */
export const CLAIMED_TASK_API_VERSION = 2;

const TITLE_MAX_CHARS = 120;

const TASKBOARD_SOURCE = {
	source: "taskboard",
	specifier: "pi-taskboard/contract",
	exportName: "readTaskboardClaim",
	batchExportName: "readTaskboardClaims",
};
const HANDOFF_SOURCE = {
	source: "handoff",
	specifier: "pi-agent-handoff/contract",
	exportName: "readHandoffContext",
	batchExportName: "readHandoffContexts",
};

const moduleCache = new Map();

async function defaultModule(def) {
	if (!moduleCache.has(def.specifier)) {
		moduleCache.set(
			def.specifier,
			import(def.specifier).then(
				(mod) => mod ?? null,
				() => null,
			),
		);
	}
	return moduleCache.get(def.specifier);
}

async function defaultLoader(def) {
	const mod = await defaultModule(def);
	return typeof mod?.[def.exportName] === "function" ? mod[def.exportName] : null;
}

function enabled(env) {
	const raw = String(env?.PI_MAILBOX_CLAIMED_TASKS ?? "").trim().toLowerCase();
	return !["0", "off", "false", "no"].includes(raw);
}

function clampTitle(value) {
	if (typeof value !== "string") return null;
	const line = value.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
	if (!line) return null;
	const chars = Array.from(line);
	return chars.length > TITLE_MAX_CHARS ? `${chars.slice(0, TITLE_MAX_CHARS - 1).join("")}…` : line;
}

function textOrNull(value) {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

function buildTarget(entry) {
	return {
		sessionId: textOrNull(entry?.sessionId) ?? "",
		pid: Number.isInteger(Number(entry?.pid)) && Number(entry?.pid) > 0 ? Number(entry.pid) : null,
		procStart: textOrNull(entry?.procStart),
		cwd: textOrNull(entry?.cwd),
		sessionFile: textOrNull(entry?.sessionFile),
	};
}

function isActiveTaskboardClaim(raw) {
	if (!raw || typeof raw !== "object") return false;
	if (raw.kind === "handoff-history" || raw.historical === true) return false;
	if (raw.active === false || raw.activeClaim === false) return false;
	if (raw.source !== undefined && raw.source !== null && raw.source !== "taskboard") return false;
	if (raw.valid === false) return false;
	const status = textOrNull(raw.status ?? raw.claimStatus);
	if (status && status !== "active") return false;
	return true;
}

function normalizeClaim(raw) {
	if (!isActiveTaskboardClaim(raw)) return null;
	const title = clampTitle(raw.title ?? raw.goal);
	if (!title) return null;
	const attempt = Number(raw.attempt);
	const progress = Number(raw.progress);
	return {
		source: "taskboard",
		taskId: textOrNull(raw.taskId ?? raw.id),
		title,
		state: textOrNull(raw.state ?? raw.claimState),
		attempt: Number.isInteger(attempt) && attempt >= 0 ? attempt : null,
		memberId: textOrNull(raw.memberId),
		sessionId: textOrNull(raw.sessionId),
		briefFile: textOrNull(raw.briefFile),
		progress: Number.isFinite(progress) ? progress : null,
		at: textOrNull(raw.at ?? raw.updatedAt),
		observedAt: textOrNull(raw.observedAt),
		expiresAt: textOrNull(raw.expiresAt),
		taskExpiresAt: textOrNull(raw.taskExpiresAt),
		valid: true,
		status: textOrNull(raw.status ?? raw.claimStatus) ?? "active",
		matchedBy: textOrNull(raw.matchedBy),
	};
}

function normalizeHandoffContext(raw) {
	if (!raw || typeof raw !== "object") return null;
	const title = clampTitle(raw.title ?? raw.goal);
	if (!title) return null;
	const sourceSessionId = textOrNull(raw.sourceSessionId ?? raw.fromSessionId);
	return {
		kind: "handoff-history",
		source: "handoff",
		historical: true,
		active: false,
		activeClaim: false,
		claimStatus: "historical",
		title,
		goal: textOrNull(raw.goal),
		briefFile: textOrNull(raw.briefFile),
		sessionId: textOrNull(raw.sessionId),
		sourceSessionId,
		fromSessionId: sourceSessionId,
		at: textOrNull(raw.at),
		event: textOrNull(raw.event),
		via: textOrNull(raw.via),
		observedAt: textOrNull(raw.observedAt),
	};
}

/**
 * 读一个会话当前有效认领的任务（仅 taskboard 权威来源）；找不到/来源不可用/读失败返回 `null`
 * （fail-open）。历史交接上下文不在这里返回，见 `readHandoffContext`。
 *
 * @param {Record<string, any>} entry 名册条目（pid/cwd/sessionId/procStart/sessionFile）
 * @param {{env?:Record<string,string|undefined>, now?:number,
 *   loaders?:Record<string, Function | null | undefined>}} [opts]
 *   `loaders` 是测试注入面：传了就只按它给的来源函数跑（未给的来源视为不可用），不动态 import。
 */
export async function readClaimedTask(entry, opts = {}) {
	const env = opts.env ?? process.env;
	if (!enabled(env)) return null;
	if (!entry || typeof entry !== "object") return null;
	const target = buildTarget(entry);
	if (!target.sessionId && !target.pid) return null;
	try {
		const loader = opts.loaders ? opts.loaders.taskboard : await defaultLoader(TASKBOARD_SOURCE);
		if (typeof loader !== "function") return null;
		const raw = await loader(target, { env, now: opts.now });
		return normalizeClaim(raw);
	} catch {
		return null;
	}
}

/**
 * 读一个会话的交接历史上下文（仅展示用；结构上是 `handoff-history`，不是当前认领）。
 * 找不到/来源不可用/读失败/无 sessionId 返回 `null`。
 */
export async function readHandoffContext(entry, opts = {}) {
	const env = opts.env ?? process.env;
	if (!enabled(env)) return null;
	if (!entry || typeof entry !== "object") return null;
	const target = buildTarget(entry);
	if (!target.sessionId) return null;
	try {
		const loader = opts.loaders ? opts.loaders.handoff : await defaultLoader(HANDOFF_SOURCE);
		if (typeof loader !== "function") return null;
		const raw = await loader(target, { env, now: opts.now });
		return normalizeHandoffContext(raw);
	} catch {
		return null;
	}
}

async function collectClaims(entries, opts) {
	const env = opts.env ?? process.env;
	const result = Array(entries.length).fill(null);
	if (!enabled(env)) return result;
	const unique = new Map();
	entries.forEach((entry, index) => {
		const target = buildTarget(entry);
		if (!target.sessionId && !target.pid) return;
		const key = target.sessionId ? "sid:" + target.sessionId : "pid:" + target.pid + ":" + (target.procStart ?? "");
		if (!unique.has(key)) unique.set(key, { target, indices: [] });
		unique.get(key).indices.push(index);
	});
	if (!unique.size) return result;
	const groups = [...unique.values()];
	const batch = opts.loaders ? null : (await defaultModule(TASKBOARD_SOURCE))?.[TASKBOARD_SOURCE.batchExportName];
	let claims;
	if (typeof batch === "function") {
		try {
			const raw = await batch(groups.map(g => g.target), { env, now: opts.now });
			if (!Array.isArray(raw) || raw.length !== groups.length) return result;
			claims = raw.map(normalizeClaim);
		} catch {
			// An unavailable board is not a reason to reopen it once per session.
			return result;
		}
	} else {
		// Older optional peers and injected single-target readers.
		claims = await Promise.all(groups.map(g => readClaimedTask(g.target, opts)));
	}
	groups.forEach(({ indices }, i) => {
		for (const index of indices) result[index] = claims[i] ?? null;
	});
	return result;
}

async function collectHandoffContexts(entries, opts = {}) {
	const env = opts.env ?? process.env;
	const result = new Map();
	if (!enabled(env)) return result;
	const unique = new Map();
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		const target = buildTarget(entry);
		if (target.sessionId && !unique.has(target.sessionId)) unique.set(target.sessionId, target);
	}
	if (unique.size === 0) return result;
	if (opts.loaders) {
		const loader = opts.loaders.handoff;
		if (typeof loader !== "function") return result;
		for (const [sessionId, target] of unique) {
			try {
				const raw = await loader(target, { env, now: opts.now });
				const context = normalizeHandoffContext(raw);
				if (context) result.set(sessionId, context);
			} catch {
				/* 单个会话失败不影响其他会话 */
			}
		}
		return result;
	}
	const mod = await defaultModule(HANDOFF_SOURCE);
	const batch = mod?.[HANDOFF_SOURCE.batchExportName];
	if (typeof batch === "function") {
		try {
			const rawMap = batch([...unique.values()], { env, now: opts.now });
			const map = rawMap && typeof rawMap.get === "function" ? rawMap : new Map();
			for (const [sessionId, raw] of map) {
				const context = normalizeHandoffContext(raw);
				if (context) result.set(sessionId, context);
			}
			return result;
		} catch {
			/* 批读失败按空上下文 fail-open */
			return result;
		}
	}
	const single = mod?.[HANDOFF_SOURCE.exportName];
	if (typeof single !== "function") return result;
	for (const [sessionId, target] of unique) {
		try {
			const raw = await single(target, { env, now: opts.now });
			const context = normalizeHandoffContext(raw);
			if (context) result.set(sessionId, context);
		} catch {
			/* 单个会话失败不影响其他会话 */
		}
	}
	return result;
}

/**
 * 给名册条目逐条附上派生字段 `claimedTask`（仅 taskboard 当前有效认领）与 `handoffContext`
 * （历史交接上下文，独立字段）；不修改入参对象；两者都 fail-open 为 null。
 */
export async function annotateClaimedTasks(entries, opts = {}) {
	if (!Array.isArray(entries)) return [];
	const claimed = await collectClaims(entries, opts);
	const handoffContexts = await collectHandoffContexts(entries, opts);
	return entries.map((entry, index) => {
		const sessionId = typeof entry?.sessionId === "string" ? entry.sessionId.trim() : "";
		return {
			...entry,
			claimedTask: claimed[index],
			handoffContext: (sessionId && handoffContexts.get(sessionId)) || null,
		};
	});
}
