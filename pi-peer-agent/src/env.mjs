/**
 * env.mjs —— 阈值解析、深度口径与（P2 用的）子进程 env 形状（纯函数，无 IO）。
 *
 * 为什么单独一层：判定链（`policy.mjs`）必须是纯函数，而阈值来自 env。读取/回落规则集中在这里，
 * 判定链只收**已经解析好的数字**。默认**不限制**（阈值 0 = 无限）；只有显式设置 env 才启用上限。
 * 坏 env（非数字/负数）仍回落默认（0 = 无限），不会因为坏值变成「一律拒收」。
 */
import path from "node:path";

import { clampText } from "pi-plugin-kit";

/** 默认阈值（与 PLAN §3 一致；坏 env 回落到这里）。 */
export const DEFAULTS = {
	/** 递归拉起深度上限：0 = 不限制；正数时本次 spawn 的 depth > 这个值 ⇒ depth_exceeded。 */
	maxDepth: 0,
	/** 同一 cwd 的活平级会话上限（不含调用方自己）：0 = 不限制。 */
	maxPeersPerCwd: 0,
	/** 全局每小时 spawn 次数上限（读 ledger）：0 = 不限制。 */
	maxPerHour: 0,
	/** kickoff 的 UTF-8 字节上限（PLAN §2.1/§2.4）。 */
	maxKickoffBytes: 32 * 1024,
	/** goal 的字符上限（进审计与 hub 的 kickoff 头）。 */
	maxGoalChars: 200,
	/** `PI_MAILBOX_LABELS` 的标签条数上限：0 = 不限制（见 `buildChildEnv`）。 */
	maxLabels: 0,
};

/**
 * 读一个正整数 env。空白 / 非数字 / NaN / <= 0 ⇒ 默认值；`min` 可放宽下界。
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @param {number} fallback
 * @param {{min?: number}} [opts]
 * @returns {number}
 */
export function intFromEnv(env, name, fallback, opts = {}) {
	const min = typeof opts.min === "number" ? opts.min : 1;
	const raw = env?.[name];
	if (typeof raw !== "string") return fallback;
	const text = raw.trim();
	// `Number("") === 0`：未设置/空串必须回落默认，不能静默变成 0（那会把阈值变成「一律拒收」）。
	if (!text) return fallback;
	const value = Number(text);
	if (!Number.isFinite(value) || !Number.isInteger(value) || value < min) return fallback;
	return value;
}

/**
 * 本包全部阈值（每次调用现取 env，不缓存）。
 * 幂等窗口**不在这里**：v1 的幂等完全归 hub（`(from, sha256(brief))` 10 min，PLAN §4/§8）。
 * @param {Record<string, string | undefined>} [env]
 * @returns {{maxDepth:number, maxPeersPerCwd:number, maxPerHour:number, maxKickoffBytes:number,
 *   maxGoalChars:number, maxLabels:number}}
 */
export function thresholds(env = process.env) {
	return {
		// min:0 让「关掉 spawn」是合法取值（0 ⇒ 任何 spawn 都 depth_exceeded），而不是静默回落默认。
		maxDepth: intFromEnv(env, "PI_SPAWN_MAX_DEPTH", DEFAULTS.maxDepth, { min: 0 }),
		maxPeersPerCwd: intFromEnv(env, "PI_SPAWN_MAX_PEERS_PER_CWD", DEFAULTS.maxPeersPerCwd, { min: 0 }),
		maxPerHour: intFromEnv(env, "PI_SPAWN_MAX_PER_HOUR", DEFAULTS.maxPerHour, { min: 0 }),
		maxKickoffBytes: intFromEnv(env, "PI_SPAWN_MAX_KICKOFF_BYTES", DEFAULTS.maxKickoffBytes),
		maxGoalChars: intFromEnv(env, "PI_SPAWN_MAX_GOAL_CHARS", DEFAULTS.maxGoalChars),
		maxLabels: intFromEnv(env, "PI_MAILBOX_LABELS_MAX", DEFAULTS.maxLabels, { min: 0 }),
	};
}

/**
 * 调用方自己的 spawn 深度（`PI_SESSION_SPAWN_DEPTH`）：非负整数才认，否则 0。
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export function callerDepth(env = process.env) {
	return intFromEnv(env, "PI_SESSION_SPAWN_DEPTH", 0, { min: 0 });
}

/**
 * 本服务算出的子会话深度：`max(env 继承的调用方深度, 调用方显式 --depth) + 1`。
 *
 * 为什么两个都认（PLAN §2.2 provenance 参数）：进程外调用方（`handoff-watch` 是 python）拿不到
 * 被拉起会话的 env，只能把「调用链当前深度」当参数传进来；两者都给以较大者计。
 * 为什么还要 env 兜底：`--depth` 可以被伪造/漏传，env 继承是会话自己的事实，取大者才不会被绕过。
 * depth **只在真的 spawn 一次时 +1**：marker/env 透传不 +1（pi-auto 侧同口径）。
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {unknown} [explicitDepth]
 * @returns {number}
 */
export function nextDepth(env = process.env, explicitDepth) {
	const explicit =
		typeof explicitDepth === "number" && Number.isInteger(explicitDepth) && explicitDepth >= 0 ? explicitDepth : 0;
	return Math.max(callerDepth(env), explicit) + 1;
}

/**
 * `goal` 落库口径：trim 后 ≤`max`（默认 200）字符；空串 ⇒ `undefined`（不写字段）。
 * 截断唯一实现在 kit `clampText`，这里保留既有导出名与默认上限。
 * @param {unknown} goal
 * @param {number} [max]
 * @returns {string | undefined}
 */
export const clampGoal = (goal, max = DEFAULTS.maxGoalChars) => clampText(goal, max);

/**
 * 拼 `PI_MAILBOX_LABELS` 的值：`role:<role>`、调用方显式 labels、`project:<basename>`、
 * `spawned-by:<sessionId 前 8 位>`，去重后最多 `maxLabels` 条。
 * 标签只加不解析项目文法：本函数不校验标签本身的形状。
 * @param {{labels?: unknown[], role?: string, cwd?: string, parent?: string, maxLabels?: number}} input
 * @returns {string[]}
 */
export function buildLabels(input) {
	const out = [];
	const push = (value) => {
		const text = typeof value === "string" ? value.trim() : "";
		if (text && !out.includes(text)) out.push(text);
	};
	const role = typeof input.role === "string" ? input.role.trim() : "";
	if (role) push(`role:${role}`);
	// 身份三段（role / project / spawned-by）排在调用方附加标签之前：它们才是寻址用的，
	// 4 条上限截断时必须先保住。
	const base = typeof input.cwd === "string" ? path.basename(input.cwd) : "";
	if (base) push(`project:${base}`);
	const parent = typeof input.parent === "string" ? input.parent.trim() : "";
	if (parent && parent !== "cli") push(`spawned-by:${parent.slice(0, 8)}`);
	if (Array.isArray(input.labels)) for (const label of input.labels) push(label);
	const max = typeof input.maxLabels === "number" ? input.maxLabels : DEFAULTS.maxLabels;
	return max > 0 ? out.slice(0, max) : out;
}

/**
 * 子进程 env 形状：`PI_SESSION_SPAWN*` 自识别位 + `PI_MAILBOX_LABELS`（+ `PI_BOOT` / 兼容 `PI_HUB_BOOT`）。
 *
 * **v1 不调用本函数**：hub 拉起的子进程不接受调用方 env（`POST /v1/sessions` 没有 env 通道），
 * 所以 `capability()` 如实报 `envInjection:false`，provenance（source/depth/parent-goal/parent-session）
 * 只进审计与 ledger（PLAN §2.4/§10 P2）。本函数留给 P2 的本地传输与「hub 接受 env 字段」之后使用，
 * 现在只有用例在测它的形状。
 * @param {{source:string, depth:number, parent?:string|null, goal?:string|null, boot?:boolean,
 *   labels?:string[], role?:string, cwd?:string, maxLabels?:number}} input
 * @returns {Record<string,string>}
 */
export function buildChildEnv(input) {
	/** @type {Record<string,string>} */
	const env = {
		PI_SESSION_SPAWN: "1",
		PI_SESSION_SPAWN_SOURCE: String(input.source),
		PI_SESSION_SPAWN_DEPTH: String(input.depth),
		PI_SESSION_SPAWN_PARENT: input.parent ? String(input.parent) : "cli",
		PI_SESSION_SPAWN_GOAL: input.goal ? String(input.goal) : "",
	};
	const labels = buildLabels({
		labels: input.labels,
		role: input.role,
		cwd: input.cwd,
		parent: input.parent ?? "",
		maxLabels: input.maxLabels,
	});
	if (labels.length) env.PI_MAILBOX_LABELS = labels.join(",");
	if (input.boot === true) {
		env.PI_BOOT = "1";
		env.PI_HUB_BOOT = "1"; // 兼容旧消费者：两个名字一起给
	}
	return env;
}
