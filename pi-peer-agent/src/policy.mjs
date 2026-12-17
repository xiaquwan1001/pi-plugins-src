/**
 * policy.mjs —— 判定链的**纯函数**（PLAN §3）：入参闸 → 来源闸 → 复用闸 → 配额闸。
 *
 * 这里不读文件、不发请求、不写盘：所有事实（cwd 是否真实存在、presence 里几个活会话）由
 * `spawn-api.mjs` 先算好传进来。好处是每条判据都能用一张表直接测，阴性控制不需要起进程。
 *
 * **没有反重闸**：v1 的幂等完全归 hub（`POST /v1/handoff` 的 `(from, sha256(brief))` 10 min），
 * 本包不建第二张表、也不拿本地 ledger 判「会不会建出第二个会话」（PLAN §2.4/§4/§8）。
 *
 * 冻结词表（PLAN §2.1）：调用方只写日志，不按字符串分支。
 */
export const SOURCES = ["tool", "cli", "mailbox", "auto", "handoff"];

/** 无值守来源：必须显式放行（`--allow`）或该 realpath 在 handoff-watch 的 allow.json 里开启。 */
export const UNATTENDED_SOURCES = ["mailbox", "auto", "handoff"];

/** SpawnReason 词表（`invalid_input` 之外的都原样进结果与审计）。 */
export const REASONS = [
	"invalid_input",
	"cwd_missing",
	"cwd_not_allowed",
	"no-transport",
	"too_many_peer",
	"quota",
	"depth_exceeded",
	"dedupe",
	"too_many_live",
	"prompt_rejected",
	"session_locked",
	"hub_unreachable",
	"hub_too_old",
	"mailbox_missing",
	"mailbox_failed",
	"internal",
];

/**
 * v1 无法兑现的输入（PLAN §10 P2）：hub 的 handoff 没有 name/model/env 通道，
 * 所以这些字段一律**显式拒收**，不做静默忽略。键名即调用方写法（provider 用 camelCase、CLI 用 `--kebab`）。
 */
export const V1_UNSUPPORTED_INPUTS = [
	{ key: "name", flag: "--name" },
	{ key: "model", flag: "--model" },
	{ key: "boot", flag: "--boot" },
	{ key: "role", flag: "--role" },
	{ key: "labels", flag: "--labels" },
	{ key: "workScope", flag: "--work-scope" },
];

/** 拒收文案（CLI 与 provider 共用一条，避免两处措辞漂移）。 */
export const V1_UNSUPPORTED_MESSAGE = "v1 不支持（hub handoff 无此通道），见 PLAN §10 P2";

/**
 * 找出本次输入里第一个 v1 兑现不了的字段。`undefined`/`null`/空数组/`false` 视为「没给」
 * （工具参数与 flag 默认值都会长成这些形状，不该因为它们存在就拒收）。
 * @param {Record<string, any>} input
 * @returns {{key:string, flag:string}|null}
 */
export function unsupportedInput(input) {
	for (const entry of V1_UNSUPPORTED_INPUTS) {
		const value = input?.[entry.key];
		if (value === undefined || value === null || value === false) continue;
		if (Array.isArray(value) && value.length === 0) continue;
		if (typeof value === "string" && !value.trim()) continue;
		return entry;
	}
	return null;
}

/**
 * kickoff 原文（PLAN §2.4）：v1 的 kickoff **就是调用方给的 brief**，
 * `【pi:handoff:kickoff】 # <goal>` 头由 hub 自己拼；本包不拼标签、不拼工作域
 * （hub 的 40 字符下限 / 32 KB 上限都按原文计）。
 * @param {{kickoff?: unknown}} input
 * @returns {string}
 */
export function kickoffText(input) {
	return typeof input.kickoff === "string" ? input.kickoff : "";
}

/**
 * allow.json 的形状（handoff-watch 的唯一真源，本包只读）：`{version:1, defaultEnabled, workspaces:[{path, enabled}]}`。
 * 任何不确定形态 ⇒ `(defaultEnabled:false, {})`，**fail-closed**：坏文件不许变成全开。
 * @param {unknown} doc
 * @returns {{defaultEnabled:boolean, workspaces:Record<string,boolean>, problem?:string}}
 */
export function parseAllowDocument(doc) {
	const closed = { defaultEnabled: false, workspaces: {} };
	if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { ...closed, problem: "allow-not-object" };
	const record = /** @type {Record<string, unknown>} */ (doc);
	if (record.version !== 1) return { ...closed, problem: "allow-version" };
	if (typeof record.defaultEnabled !== "boolean") return { ...closed, problem: "allow-default-not-bool" };
	const list = record.workspaces === undefined ? [] : record.workspaces;
	if (!Array.isArray(list)) return { ...closed, problem: "allow-workspaces-not-list" };
	/** @type {Record<string,boolean>} */
	const workspaces = {};
	for (const item of list) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return { ...closed, problem: "allow-entry-not-object" };
		const entry = /** @type {Record<string, unknown>} */ (item);
		if (typeof entry.path !== "string" || !entry.path.trim()) return { ...closed, problem: "allow-entry-path" };
		const enabled = entry.enabled === undefined ? true : entry.enabled;
		if (typeof enabled !== "boolean") return { ...closed, problem: "allow-entry-enabled" };
		workspaces[entry.path] = enabled;
	}
	return { defaultEnabled: record.defaultEnabled, workspaces };
}

/**
 * 这个 realpath 在 allow.json 里开不开：条目优先，否则 `defaultEnabled`（与 handoff-watch 的 `workspace_enabled()` 同式）。
 * @param {{defaultEnabled:boolean, workspaces:Record<string,boolean>}} allow
 * @param {string} cwdReal
 * @returns {boolean}
 */
export function allowWorkspace(allow, cwdReal) {
	if (!cwdReal) return false;
	if (Object.prototype.hasOwnProperty.call(allow.workspaces, cwdReal)) return allow.workspaces[cwdReal] === true;
	return allow.defaultEnabled === true;
}

/**
 * 来源闸（PLAN §3-2）：`tool`/`cli` 默认放行；无值守来源要 `--allow` 或 allow.json 开启。
 * @param {{source:string, explicitAllow?:boolean, allow?:{defaultEnabled:boolean, workspaces:Record<string,boolean>}, cwdReal?:string}} input
 * @returns {boolean}
 */
export function sourceAllowed(input) {
	if (!UNATTENDED_SOURCES.includes(input.source)) return true;
	if (input.explicitAllow === true) return true;
	return allowWorkspace(input.allow ?? { defaultEnabled: false, workspaces: {} }, input.cwdReal ?? "");
}

/**
 * @typedef {{ok:false, reason:string, message:string, candidates?:Array<{id:string, cwd:string, pid?:number}>}} Reject
 * @typedef {{ok:true, plan:"spawn"|"reuse", peer?:Record<string, unknown>}} Accept
 */

/**
 * 判定链本体（纯函数）。facts 的每个字段都由调用方准备好；顺序与 PLAN §3 一致，先命中先返回。
 *
 * @param {{
 *   cwd?: string|null, cwdExists?: boolean, kickoff?: string, kickoffBytes?: number,
 *   source?: string, depth?: number, maxDepth:number, maxKickoffBytes:number,
 *   allowed?: boolean, cwdReal?: string,
 *   reuseLive?: boolean, livePeer?: Record<string, unknown>|null,
 *   peersInCwd?: number, maxPeersPerCwd:number, spawnsThisHour?: number, maxPerHour:number,
 * }} facts
 * @returns {Accept|Reject}
 */
export function evaluateSpawn(facts) {
	// 1. 入参闸
	const cwd = typeof facts.cwd === "string" ? facts.cwd.trim() : "";
	if (!cwd) return reject("cwd_missing", "cwd is required");
	if (facts.cwdExists !== true) return reject("cwd_missing", `cwd does not exist: ${cwd}`);
	if (!SOURCES.includes(String(facts.source))) {
		return reject("invalid_input", `unknown source: ${String(facts.source)}`);
	}
	const kickoff = typeof facts.kickoff === "string" ? facts.kickoff : "";
	if (!kickoff.trim()) return reject("invalid_input", "kickoff is empty");
	const bytes = typeof facts.kickoffBytes === "number" ? facts.kickoffBytes : Buffer.byteLength(kickoff, "utf8");
	if (bytes > facts.maxKickoffBytes) {
		return reject("invalid_input", `kickoff is too large (${bytes} > ${facts.maxKickoffBytes} bytes)`);
	}
	const depth = typeof facts.depth === "number" ? facts.depth : 0;
	if (!Number.isInteger(depth) || depth < 1) {
		return reject("depth_exceeded", `invalid spawn depth ${depth}`);
	}
	if (facts.maxDepth > 0 && depth > facts.maxDepth) {
		return reject("depth_exceeded", `spawn depth ${depth} exceeds PI_SPAWN_MAX_DEPTH=${facts.maxDepth}`);
	}

	// 2. 来源闸
	if (facts.allowed !== true) {
		return reject("cwd_not_allowed", `source ${String(facts.source)} is unattended and this workspace is not enabled`);
	}

	// 3. 复用闸
	if (facts.reuseLive === true && facts.livePeer) return { ok: true, plan: "reuse", peer: facts.livePeer };

	// 4. 配额闸（两个独立闸，先同 cwd，再全局）
	const peers = typeof facts.peersInCwd === "number" ? facts.peersInCwd : 0;
	if (facts.maxPeersPerCwd > 0 && peers >= facts.maxPeersPerCwd) {
		return reject("too_many_peer", `${peers} live peer session(s) in this cwd (max ${facts.maxPeersPerCwd})`);
	}
	const hour = typeof facts.spawnsThisHour === "number" ? facts.spawnsThisHour : 0;
	if (facts.maxPerHour > 0 && hour >= facts.maxPerHour) {
		return reject("quota", `${hour} spawn(s) in the last hour (max ${facts.maxPerHour})`);
	}

	return { ok: true, plan: "spawn" };
}

/**
 * @param {string} reason
 * @param {string} message
 * @returns {Reject}
 */
function reject(reason, message) {
	return { ok: false, reason, message };
}

/**
 * CLI 退出码（PLAN §2.2）：0 成功 / 2 用法 / 3 前置不满足 / 4 环境不可用。
 * @param {string} reason
 * @returns {0|2|3|4}
 */
export function exitCodeForReason(reason) {
	if (reason === "invalid_input") return 2;
	if (reason === "hub_unreachable" || reason === "hub_too_old" || reason === "no-transport" || reason === "internal") {
		return 4;
	}
	return 3;
}
