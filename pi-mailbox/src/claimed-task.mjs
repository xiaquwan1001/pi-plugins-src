/**
 * 会话「当前认领任务」的只读读面（`pi-mailbox/tasks`）：
 * 信箱名册只说明谁在线，不说明这个会话已经接了哪件活。这里把「谁在线」补上任务归属，供
 * `mailbox-send --list` 展示与 `mailbox-send --avoid-claimed` 路由过滤使用。
 *
 * 来源（按优先级）：
 *   1. `pi-taskboard/contract#readTaskboardClaim`：任务板 doing/reserved 租约 / 成员槽（sessionId/pid）；
 *   2. `pi-agent-handoff/contract#readHandoffClaim`：交接审计里该会话的 brief/goal。
 * 两个来源都是可选 peer（`peerDependenciesMeta.*.optional`）：没装包、读失败、库/文件缺、没命中
 * 一律返回 `null`（fail-open，调用方回退旧模式）。本模块只读、不写盘、不写日志。
 */
export const CLAIMED_TASK_API_VERSION = 1;

const TITLE_MAX_CHARS = 120;

const SOURCES = [
	{ source: "taskboard", specifier: "pi-taskboard/contract", exportName: "readTaskboardClaim" },
	{ source: "handoff", specifier: "pi-agent-handoff/contract", exportName: "readHandoffClaim" },
];

const moduleCache = new Map();

async function defaultLoader(def) {
	if (!moduleCache.has(def.specifier)) {
		moduleCache.set(
			def.specifier,
			import(def.specifier).then(
				(mod) => (typeof mod?.[def.exportName] === "function" ? mod[def.exportName] : null),
				() => null,
			),
		);
	}
	return moduleCache.get(def.specifier);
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

function normalizeClaim(raw, fallbackSource) {
	if (!raw || typeof raw !== "object") return null;
	const title = clampTitle(raw.title ?? raw.goal);
	if (!title) return null;
	const attempt = Number(raw.attempt);
	const progress = Number(raw.progress);
	return {
		source: textOrNull(raw.source) ?? fallbackSource,
		taskId: textOrNull(raw.taskId ?? raw.id),
		title,
		state: textOrNull(raw.state ?? raw.claimState),
		attempt: Number.isInteger(attempt) && attempt >= 0 ? attempt : null,
		memberId: textOrNull(raw.memberId),
		sessionId: textOrNull(raw.sessionId),
		briefFile: textOrNull(raw.briefFile),
		progress: Number.isFinite(progress) ? progress : null,
		at: textOrNull(raw.at ?? raw.updatedAt),
	};
}

/**
 * 读一个会话当前认领的任务；找不到/来源不可用/读失败返回 `null`（fail-open）。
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
	const target = {
		sessionId: textOrNull(entry.sessionId) ?? "",
		pid: Number.isInteger(Number(entry.pid)) && Number(entry.pid) > 0 ? Number(entry.pid) : null,
		procStart: textOrNull(entry.procStart),
		cwd: textOrNull(entry.cwd),
		sessionFile: textOrNull(entry.sessionFile),
	};
	if (!target.sessionId && !target.pid) return null;
	for (const def of SOURCES) {
		try {
			const loader = opts.loaders ? opts.loaders[def.source] : await defaultLoader(def);
			if (typeof loader !== "function") continue;
			const raw = await loader(target, { env, now: opts.now });
			const claim = normalizeClaim(raw, def.source);
			if (claim) return claim;
		} catch {
			/* 单个来源失败不阻断另一个来源 */
		}
	}
	return null;
}

/** 给名册条目逐条附上派生字段 `claimedTask`（不修改入参对象；同样 fail-open 为 null）。 */
export async function annotateClaimedTasks(entries, opts = {}) {
	if (!Array.isArray(entries)) return [];
	const pending = new Map();
	return Promise.all(
		entries.map(async (entry) => {
			const key = typeof entry?.sessionId === "string" && entry.sessionId.trim() ? `sid:${entry.sessionId.trim()}` : `pid:${entry?.pid ?? ""}`;
			if (!pending.has(key)) pending.set(key, readClaimedTask(entry, opts));
			return { ...entry, claimedTask: await pending.get(key) };
		}),
	);
}
