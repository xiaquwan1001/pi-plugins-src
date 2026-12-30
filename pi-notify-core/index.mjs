/**
 * pi-notify-core —— 统一通知事件契约 / 纯策略决策 / mailbox-send 出口参数与结果映射（L1 库）。
 *
 * 本文件是纯 JS（`.mjs`）+ 手写 `index.d.mts`：发布出口 `pi-notify-core` 要从 node_modules 被纯 Node
 * 直接 import，所以只依赖零 runtime 依赖的 `pi-plugin-kit`、不 import 宿主 pi，也不 import 其他 workspace 包。
 * 类型真源是 `index.d.mts`，改签名两侧一起改。
 *
 * 本库不碰磁盘、不读 presence 文件、不真正执行 CLI（`runMailboxSend` 只在没注入 `runFn` 时才 spawn）：
 * - `normalizeNotificationEvent`：把外部通知输入收成精确 event 形状（不合法一律 `reason:"invalid"`）；
 * - `planNotification`：纯函数决策（deliver/queue/spawn/wake/reject/drop），口径对齐 mailbox-send 的安全边界；
 * - `buildMailboxSendArgs` / `parseMailboxQueuedReceipt` / `runMailboxSend`：统一出口参数与结果映射；
 * - `buildReuseDeliveryEvent` / `planReuseDelivery` / `buildReuseDeliveryArgs`：复用投递（非通知策略出口）
 *   的事件/plan/argv 构造（固定 deliver、无 `--queue-if-offline`、保留 `--id` 幂等）；
 * - `dispatchMailboxNotification`：按「先 normalize、有 ctx 才 plan、无 ctx 直投 CLI」的统一出口。
 */
import { spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { notifyTag, tagMessage } from "pi-plugin-kit";

/** 本库对外接口版本（破坏性变更必须抬这个常量）。 */
export const NOTIFY_CORE_API_VERSION = 1;

/** 策略动作词表。 */
export const NOTIFY_ACTIONS = Object.freeze(["deliver", "queue", "spawn", "wake", "reject", "drop"]);

/**
 * 出口结果状态词表。
 * 当前 `dispatchMailboxNotification` 实际会产生 sent/queued/failed/rejected/dropped；
 * spawned/woken 为 plan 动作（spawn/wake）预留的语义词，不删以免破坏导出面（API v1）。
 */
export const NOTIFY_STATUSES = Object.freeze(["sent", "queued", "spawned", "woken", "failed", "rejected", "dropped"]);

/** 原因词表（与 mailbox-send / peer / taskboard 现有 underscore 口径一致）。 */
export const NOTIFY_REASONS = Object.freeze([
	"ok",
	"offline",
	"label-offline",
	"missing",
	"ambiguous",
	"self",
	"duplicate",
	"expired",
	"invalid",
	"label-queue-unsupported",
	"spawn-needs-cwd",
	"wake-needs-cwd",
	"wake-ambiguous",
	"mailbox_missing",
	"mailbox_failed",
	"timeout",
]);

const SOURCE_RE = /^[a-z0-9][a-z0-9-]*$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/;

const DEFAULT_POLICY = Object.freeze({
	queueIfOffline: false,
	spawnIfMissing: false,
	wake: false,
	includeSelf: false,
	pin: true,
	includeBoot: false,
});

const MAILBOX_TIMEOUT_MS = 15_000;

function invalid(error) {
	return { ok: false, reason: "invalid", error };
}

function isPlainObject(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeTarget(raw) {
	if (!isPlainObject(raw)) return { error: "target 必须是对象" };
	const allowed = new Set(["sessionId", "label", "pid", "cwd"]);
	let presentKey;
	let presentValue;
	for (const [key, value] of Object.entries(raw)) {
		if (value === undefined) continue;
		if (!allowed.has(key)) return { error: `target 不认识字段 ${key}（只允许 sessionId/label/pid/cwd 之一）` };
		if (presentKey !== undefined) return { error: "target 必须恰好给 sessionId/label/pid/cwd 之一（不能多选）" };
		presentKey = key;
		presentValue = value;
	}
	if (presentKey === undefined) return { error: "target 必须给 sessionId/label/pid/cwd 之一" };
	if (presentKey === "sessionId") {
		if (typeof presentValue !== "string") return { error: "target.sessionId 必须是字符串" };
		const value = presentValue.trim();
		if (!value || value.length > 128 || CONTROL_RE.test(value)) {
			return { error: "target.sessionId 需要 1..128 个字符且不含控制符" };
		}
		return { target: { sessionId: value } };
	}
	if (presentKey === "label") {
		if (typeof presentValue !== "string") return { error: "target.label 必须是字符串" };
		const value = presentValue.trim();
		if (!value || value.length > 64 || CONTROL_RE.test(value)) {
			return { error: "target.label 需要 1..64 个字符且不含控制符" };
		}
		return { target: { label: value } };
	}
	if (presentKey === "pid") {
		if (!Number.isInteger(presentValue) || presentValue <= 0) {
			return { error: "target.pid 必须是正整数" };
		}
		return { target: { pid: presentValue } };
	}
	if (typeof presentValue !== "string") return { error: "target.cwd 必须是字符串" };
	const value = presentValue.trim();
	if (!value || CONTROL_RE.test(value)) return { error: "target.cwd 需要非空字符串且不含控制符" };
	return { target: { cwd: value } };
}

function normalizePolicy(raw) {
	if (raw === undefined || raw === null) return { policy: { ...DEFAULT_POLICY } };
	if (!isPlainObject(raw)) return { error: "policy 必须是对象" };
	/** @type {Record<string, boolean>} */
	const policy = { ...DEFAULT_POLICY };
	for (const [key, value] of Object.entries(raw)) {
		if (value === undefined) continue;
		if (!Object.hasOwn(DEFAULT_POLICY, key)) return { error: `policy 不认识字段 ${key}` };
		if (typeof value !== "boolean") return { error: `policy.${key} 必须是布尔值` };
		policy[key] = value;
	}
	return { policy };
}

function normalizeSpawn(raw) {
	if (raw === undefined || raw === null) return { spawn: undefined };
	if (!isPlainObject(raw)) return { error: "spawn 必须是对象" };
	/** @type {{goal?: string, allow?: boolean, bin?: string}} */
	const spawn = {};
	if (raw.goal !== undefined) {
		if (typeof raw.goal !== "string" || !raw.goal.trim()) return { error: "spawn.goal 必须是非空字符串" };
		spawn.goal = raw.goal.trim();
	}
	if (raw.allow !== undefined) {
		if (typeof raw.allow !== "boolean") return { error: "spawn.allow 必须是布尔值" };
		spawn.allow = raw.allow;
	}
	if (raw.bin !== undefined) {
		if (typeof raw.bin !== "string" || !raw.bin.trim()) return { error: "spawn.bin 必须是非空字符串" };
		spawn.bin = raw.bin.trim();
	}
	return { spawn };
}

function normalizeDeliverAs(raw) {
	if (raw === undefined || raw === null) return { deliverAs: "steer" };
	if (typeof raw !== "string") return { error: "deliverAs 必须是 steer 或 followUp" };
	const value = raw.trim().toLowerCase();
	if (value === "steer") return { deliverAs: "steer" };
	if (value === "followup" || value === "follow-up" || value === "follow_up") return { deliverAs: "followUp" };
	return { error: "deliverAs 必须是 steer 或 followUp" };
}

function normalizeExpiresAt(raw) {
	if (raw === undefined || raw === null) return { expiresAt: undefined };
	if (typeof raw !== "string") return { error: "expiresAt 必须是 ISO 时间字符串" };
	const value = raw.trim();
	if (!ISO_RE.test(value) || !Number.isFinite(Date.parse(value))) {
		return { error: `expiresAt 不是合法 ISO 时间：${JSON.stringify(raw)}` };
	}
	return { expiresAt: value };
}

/**
 * 标准化一条通知输入；任何不合法输入都返回 `{ok:false, reason:"invalid", error}`，不抛。
 * 输出 event 只含约定字段（不夹带 undefined 键）。
 * @param {unknown} input
 * @returns {{ok:true, event:Record<string, any>} | {ok:false, reason:"invalid", error:string}}
 */
export function normalizeNotificationEvent(input) {
	if (!isPlainObject(input)) return invalid("notification 必须是对象");
	/** @type {Record<string, any>} */
	const event = {};

	if (input.id !== undefined) {
		if (typeof input.id !== "string") return invalid("id 必须是字符串");
		const id = input.id.trim();
		if (!id || id.length > 128 || CONTROL_RE.test(id)) return invalid("id 需要 1..128 个字符且不含控制符");
		event.id = id;
	}

	if (typeof input.source !== "string" || !SOURCE_RE.test(input.source)) {
		return invalid("source 必填，且须为小写 ASCII [a-z0-9][a-z0-9-]*");
	}
	event.source = input.source;

	let kind = "notify";
	if (input.kind !== undefined && input.kind !== null) {
		if (typeof input.kind !== "string" || !SOURCE_RE.test(input.kind)) {
			return invalid("kind 须为小写 ASCII [a-z0-9][a-z0-9-]*");
		}
		kind = input.kind;
	}
	event.kind = kind;

	if (typeof input.text !== "string" || !input.text.trim()) return invalid("text 必填且非空");
	event.text = input.text;

	if (input.from !== undefined && input.from !== null) {
		if (typeof input.from !== "string") return invalid("from 必须是字符串");
		const from = input.from.trim();
		if (from) event.from = from;
	}

	const targetResult = normalizeTarget(input.target);
	if (targetResult.error) return invalid(targetResult.error);
	event.target = targetResult.target;

	const deliverAsResult = normalizeDeliverAs(input.deliverAs);
	if (deliverAsResult.error) return invalid(deliverAsResult.error);
	event.deliverAs = deliverAsResult.deliverAs;

	const expiresAtResult = normalizeExpiresAt(input.expiresAt);
	if (expiresAtResult.error) return invalid(expiresAtResult.error);
	if (expiresAtResult.expiresAt !== undefined) event.expiresAt = expiresAtResult.expiresAt;

	const policyResult = normalizePolicy(input.policy);
	if (policyResult.error) return invalid(policyResult.error);
	const policy = policyResult.policy;
	event.policy = policy;

	const spawnResult = normalizeSpawn(input.spawn);
	if (spawnResult.error) return invalid(spawnResult.error);
	if (spawnResult.spawn !== undefined) event.spawn = spawnResult.spawn;

	if (input.attachments !== undefined && input.attachments !== null) {
		if (!Array.isArray(input.attachments)) return invalid("attachments 必须是字符串数组");
		const attachments = [];
		for (const item of input.attachments) {
			if (typeof item !== "string" || !item.trim()) return invalid("attachments 的每一项必须是非空字符串");
		}
		for (const item of input.attachments) attachments.push(item);
		event.attachments = attachments;
	}

	if (input.meta !== undefined && input.meta !== null) {
		if (!isPlainObject(input.meta)) return invalid("meta 必须是对象");
		event.meta = { ...input.meta };
	}

	// 互斥/目标限制（与 mailbox-send 用法门同口径，提前在 normalize 拦掉防分叉）。
	if (policy.spawnIfMissing && event.target.cwd === undefined) {
		return invalid("spawnIfMissing 需 cwd（只允许 target.cwd）");
	}
	if (policy.queueIfOffline && event.target.sessionId === undefined) {
		return invalid("queueIfOffline 只配 sessionId（仅支持 target.sessionId）");
	}
	if (policy.wake && policy.spawnIfMissing) return invalid("wake 与 spawnIfMissing 互斥");
	if (policy.wake && policy.queueIfOffline) return invalid("wake 与 queueIfOffline 互斥");
	if (event.spawn !== undefined && !policy.spawnIfMissing && !policy.wake) {
		return invalid("spawn 只在 spawnIfMissing 或 wake 开启时有效");
	}
	if (policy.wake && Array.isArray(event.attachments) && event.attachments.length > 0) {
		return invalid("wake 不支持 attachments");
	}

	return { ok: true, event };
}

/**
 * 来源标签：薄包装 pi-plugin-kit 的 `notifyTag`（参数不合法时与 kit 一样抛）。
 * @param {string} source
 * @param {string} [kind]
 * @returns {string}
 */
export function notificationTag(source, kind) {
	return notifyTag(source, kind);
}

/**
 * 给正文幂等打来源标签（薄包装 pi-plugin-kit 的 `tagMessage`）。
 * @param {string} text
 * @param {string} source
 * @param {string} [kind]
 * @returns {string}
 */
export function tagNotificationText(text, source, kind) {
	return tagMessage(text, source, kind);
}

function eventTargetInfo(event) {
	const target = isPlainObject(event?.target) ? event.target : {};
	if (typeof target.sessionId === "string") return { kind: "session", value: target.sessionId };
	if (typeof target.label === "string") return { kind: "label", value: target.label };
	if (typeof target.pid === "number") return { kind: "pid", value: target.pid };
	if (typeof target.cwd === "string") return { kind: "cwd", value: target.cwd };
	return undefined;
}

function entryTarget(entry) {
	return {
		pid: entry?.pid ?? null,
		sessionId: entry?.sessionId ?? null,
		cwd: entry?.cwd ?? null,
		labels: Array.isArray(entry?.labels) ? [...entry.labels] : [],
	};
}

function selfMatch(entry, self) {
	if (!self || typeof self !== "object") return false;
	if (self.pid !== undefined && self.pid !== null && entry?.pid === self.pid) return true;
	return typeof self.sessionId === "string" && self.sessionId !== "" && entry?.sessionId === self.sessionId;
}

function matchEntryCwd(entryCwd, targetCwd) {
	if (typeof entryCwd !== "string" || !entryCwd) return false;
	if (entryCwd === targetCwd) return true;
	const prefix = targetCwd.endsWith("/") ? targetCwd : `${targetCwd}/`;
	return entryCwd.startsWith(prefix);
}

function matchPresence(entries, info, includeBoot) {
	if (!info) return [];
	// boot 过滤只在「无身份选择器的范围目标 target.cwd」生效（mailbox-send 口径）；
	// sessionId/label/pid 是身份选择器，显式点名即不过滤 boot（wake + 身份同理）。
	if (info.kind === "session") {
		return entries.filter((entry) => entry && typeof entry.sessionId === "string" && entry.sessionId === info.value);
	}
	if (info.kind === "pid") {
		return entries.filter((entry) => entry && Number(entry.pid) === info.value);
	}
	if (info.kind === "label") {
		const wanted = String(info.value).toLowerCase();
		return entries.filter((entry) => {
			if (!entry || !Array.isArray(entry.labels)) return false;
			return entry.labels.some((label) => String(label).toLowerCase() === wanted);
		});
	}
	if (info.kind === "cwd") {
		return entries.filter((entry) => {
			if (!entry) return false;
			if (!includeBoot && entry.boot === true) return false;
			return matchEntryCwd(entry.cwd, info.value);
		});
	}
	return [];
}

function deliveredSetContains(deliveredIds, id) {
	if (!id) return false;
	if (deliveredIds instanceof Set) return deliveredIds.has(id);
	if (Array.isArray(deliveredIds)) return deliveredIds.includes(id);
	if (deliveredIds && typeof deliveredIds.has === "function") return Boolean(deliveredIds.has(id));
	return false;
}

function makePlanResult(event, policy, action, reason, target) {
	const info = eventTargetInfo(event);
	return {
		action,
		reason,
		...(target !== undefined ? { target } : {}),
		policy,
		event,
		audit: {
			source: event?.source ?? null,
			kind: event?.kind ?? "notify",
			eventId: event?.id ?? null,
			action,
			reason,
			targetKind: info?.kind ?? null,
			targetValue: info?.value ?? null,
		},
	};
}

/**
 * 纯策略决策：不碰盘、不读 env、不抛（输入按 normalize 后的 event 形状，也容忍缺省 ctx）。
 * @param {Record<string, any>} event
 * @param {{presence?: Array<Record<string, any>>, self?: {pid?: number, sessionId?: string}, deliveredIds?: Set<string> | string[], now?: number}} [ctx]
 * @returns {{action:string, reason:string, target?:Record<string, any>, policy:Record<string, boolean>, event:Record<string, any>, audit:Record<string, any>}}
 */
export function planNotification(event, ctx = {}) {
	const policy = { ...DEFAULT_POLICY, ...(isPlainObject(event?.policy) ? event.policy : {}) };
	const entries = Array.isArray(ctx?.presence) ? ctx.presence.filter((entry) => entry && typeof entry === "object") : [];
	const now = Number.isFinite(ctx?.now) ? ctx.now : Date.now();

	// 1) 过期优先（drop）。
	if (typeof event?.expiresAt === "string") {
		const expiresMs = Date.parse(event.expiresAt);
		if (Number.isFinite(expiresMs) && expiresMs <= now) {
			return makePlanResult(event, policy, "drop", "expired");
		}
	}

	// 2) 幂等键命中已投递台账（drop）。
	if (deliveredSetContains(ctx?.deliveredIds, event?.id)) {
		return makePlanResult(event, policy, "drop", "duplicate");
	}

	const info = eventTargetInfo(event);
	if (!info) return makePlanResult(event, policy, "reject", "missing");

	// 3) wake 优先：强制直接唤醒语义（即使目标在线也返回 wake）。
	if (policy.wake) {
		if (info.kind === "cwd") {
			return makePlanResult(event, policy, "wake", "ok", { cwd: info.value });
		}
		const matches = matchPresence(entries, info, policy.includeBoot);
		if (matches.length > 1) return makePlanResult(event, policy, "reject", "wake-ambiguous");
		if (matches.length === 0) return makePlanResult(event, policy, "reject", "wake-needs-cwd");
		const entry = matches[0];
		if (typeof entry.cwd !== "string" || !entry.cwd) {
			return makePlanResult(event, policy, "reject", "wake-needs-cwd");
		}
		return makePlanResult(event, policy, "wake", "ok", { cwd: entry.cwd });
	}

	if (policy.spawnIfMissing && info.kind !== "cwd") {
		return makePlanResult(event, policy, "reject", "spawn-needs-cwd");
	}

	if (info.kind === "session") {
		const matches = matchPresence(entries, info, policy.includeBoot);
		if (matches.length > 1) return makePlanResult(event, policy, "reject", "ambiguous");
		if (matches.length === 0) {
			if (policy.queueIfOffline) {
				return makePlanResult(event, policy, "queue", "ok", { sessionId: info.value });
			}
			return makePlanResult(event, policy, "reject", "offline");
		}
		const entry = matches[0];
		if (selfMatch(entry, ctx?.self) && !policy.includeSelf) {
			return makePlanResult(event, policy, "reject", "self");
		}
		return makePlanResult(event, policy, "deliver", "ok", entryTarget(entry));
	}

	if (info.kind === "pid") {
		const matches = matchPresence(entries, info, policy.includeBoot);
		if (matches.length > 1) return makePlanResult(event, policy, "reject", "ambiguous");
		if (matches.length === 0) return makePlanResult(event, policy, "reject", "offline");
		const entry = matches[0];
		if (selfMatch(entry, ctx?.self) && !policy.includeSelf) {
			return makePlanResult(event, policy, "reject", "self");
		}
		return makePlanResult(event, policy, "deliver", "ok", entryTarget(entry));
	}

	if (info.kind === "label") {
		if (policy.queueIfOffline) return makePlanResult(event, policy, "reject", "label-queue-unsupported");
		const matches = matchPresence(entries, info, policy.includeBoot);
		// 歧义先于自投判定：即使命中的含 self，也先按歧义拒绝。
		if (matches.length > 1) return makePlanResult(event, policy, "reject", "ambiguous");
		if (matches.length === 0) return makePlanResult(event, policy, "reject", "label-offline");
		const entry = matches[0];
		if (selfMatch(entry, ctx?.self) && !policy.includeSelf) {
			return makePlanResult(event, policy, "reject", "self");
		}
		return makePlanResult(event, policy, "deliver", "ok", entryTarget(entry));
	}

	if (info.kind === "cwd") {
		const matches = matchPresence(entries, info, policy.includeBoot);
		if (matches.length > 1) return makePlanResult(event, policy, "reject", "ambiguous");
		if (matches.length === 1) {
			const entry = matches[0];
			if (selfMatch(entry, ctx?.self) && !policy.includeSelf) {
				return makePlanResult(event, policy, "reject", "self");
			}
			return makePlanResult(event, policy, "deliver", "ok", entryTarget(entry));
		}
		if (policy.spawnIfMissing) {
			return makePlanResult(event, policy, "spawn", "ok", { cwd: info.value });
		}
		return makePlanResult(event, policy, "reject", "offline");
	}

	return makePlanResult(event, policy, "reject", "missing");
}

/**
 * 把标准化事件（+可选 plan）映射为 `mailbox-send` 的 argv（不含 bin）。
 * 顺序：身份/范围参数在最前 → --from（空值省略）→ --id → --pin/--no-pin → 动作旗标 → --follow-up/--steer →
 * --queue-if-offline → --include-self/--include-boot → --expires-at → --attach… → `--` → 正文（必须在末尾）。
 * @param {Record<string, any>} event
 * @param {{action?: string, policy?: Record<string, boolean>} | undefined} [planOrContext]
 * @returns {string[]}
 */
export function buildMailboxSendArgs(event, planOrContext) {
	const policy = {
		...DEFAULT_POLICY,
		...(isPlainObject(event?.policy) ? event.policy : {}),
		...(isPlainObject(planOrContext?.policy) ? planOrContext.policy : {}),
	};
	const action = planOrContext?.action;
	const target = isPlainObject(event?.target) ? event.target : {};
	const info = eventTargetInfo(event);
	const args = [];

	// 身份/范围参数在最前。
	if (typeof target.sessionId === "string") args.push("--session-id", target.sessionId);
	else if (typeof target.label === "string") args.push("--to", target.label);
	else if (typeof target.pid === "number") args.push("--pid", String(target.pid));
	else if (typeof target.cwd === "string") args.push("-C", target.cwd);

	const fromRaw = event?.from || event?.source || "";
	const from = typeof fromRaw === "string" ? fromRaw.trim() : "";
	if (from) args.push("--from", from);

	if (event?.id) args.push("--id", String(event.id));

	const targetKind = info?.kind;
	const isPureCwdOrActionTarget =
		targetKind === "cwd" || action === "wake" || action === "spawn" || policy.wake === true;
	if (policy.pin === false) args.push("--no-pin");
	else if (!isPureCwdOrActionTarget) args.push("--pin");

	if (action === "wake" || policy.wake === true) args.push("--wake");
	if (action === "spawn" || policy.spawnIfMissing === true) args.push("--spawn-if-missing");
	if (isPlainObject(event?.spawn)) {
		if (typeof event.spawn.goal === "string" && event.spawn.goal) args.push("--spawn-goal", event.spawn.goal);
		if (event.spawn.allow === true) args.push("--spawn-allow");
		if (typeof event.spawn.bin === "string" && event.spawn.bin) args.push("--spawn-bin", event.spawn.bin);
	}

	if (event?.deliverAs === "followUp") args.push("--follow-up");
	else if (event?.kind === "completion" && event.deliverAs === "steer") args.push("--steer");

	// label 目标绝不输出 --queue-if-offline（只有 session 目标可排队）。
	if (typeof target.sessionId === "string" && (policy.queueIfOffline === true || action === "queue")) {
		args.push("--queue-if-offline");
	}
	if (policy.includeSelf === true) args.push("--include-self");
	if (policy.includeBoot === true) args.push("--include-boot");
	if (typeof event?.expiresAt === "string" && event.expiresAt) args.push("--expires-at", event.expiresAt);
	if (Array.isArray(event?.attachments)) {
		for (const attachment of event.attachments) args.push("--attach", String(attachment));
	}

	// `--` 终止选项解析：正文即使以 `-` 开头也不会被 mailbox-send 当未知选项。
	args.push("--", String(event?.text ?? ""));
	return args;
}

/**
 * 复用投递（`pi-peer-agent` 复用已有会话投 kickoff）的事件构造。
 * 非通知策略出口：固定 `source/kind/from`、目标优先 `sessionId` 否则 `pid`（二者必居其一）、
 * 幂等 `id` 由调用方传入（`--id` 幂等），policy 固定 `queueIfOffline:false`（绝不输出
 * `--queue-if-offline`）与 `pin:true`（与 mailbox 默认一致）。非法输入不抛，返回
 * `{ok:false, reason:"mailbox_failed", error}`（沿用既有失败词表）。
 * @param {{text?:unknown, pid?:unknown, sessionId?:unknown, id?:unknown, from?:unknown}} input
 * @returns {{ok:true, event:Record<string, any>} | {ok:false, reason:"mailbox_failed", error:string}}
 */
export function buildReuseDeliveryEvent(input) {
	const raw = isPlainObject(input) ? input : {};
	const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
	const pid = Number(raw.pid);
	const target = sessionId ? { sessionId } : Number.isInteger(pid) && pid > 0 ? { pid } : undefined;
	if (!target) return { ok: false, reason: "mailbox_failed", error: "no target pid" };
	const normalized = normalizeNotificationEvent({
		...(typeof raw.id === "string" && raw.id ? { id: raw.id } : {}),
		source: "pi-peer-agent",
		kind: "reuse",
		from: typeof raw.from === "string" && raw.from.trim() ? raw.from.trim() : "pi-peer-agent",
		text: typeof raw.text === "string" ? raw.text : "",
		target,
		policy: { queueIfOffline: false, pin: true },
	});
	if (!normalized.ok) return { ok: false, reason: "mailbox_failed", error: normalized.error };
	return normalized;
}

/**
 * 复用投递的纯计划：目标是调用方已经选定的在线 peer，不需要再读 presence；固定 deliver
 * （不 queue / 不 spawn / 不 wake）。只接受 session/pid 目标，其余按 missing 拒绝。
 * @param {Record<string, any>} event
 * @returns {{action:string, reason:string, target?:Record<string, any>, policy:Record<string, boolean>, event:Record<string, any>, audit:Record<string, any>}}
 */
export function planReuseDelivery(event) {
	const policy = { ...DEFAULT_POLICY, ...(isPlainObject(event?.policy) ? event.policy : {}) };
	const info = eventTargetInfo(event);
	if (!info || (info.kind !== "session" && info.kind !== "pid")) {
		return makePlanResult(event, policy, "reject", "missing");
	}
	const target = {
		pid: info.kind === "pid" ? info.value : null,
		sessionId: info.kind === "session" ? info.value : null,
		cwd: null,
		labels: [],
	};
	return makePlanResult(event, policy, "deliver", "ok", target);
}

/**
 * 复用投递的 argv 构造：复用 `buildMailboxSendArgs`，默认按 `planReuseDelivery(event)` 固定为
 * deliver（无 `--queue-if-offline`）；顺序/转义/正文末尾 `--` 口径与统一出口一致。
 * @param {Record<string, any>} event
 * @param {{action?: string, policy?: Record<string, boolean>} | undefined} [planOrContext]
 * @returns {string[]}
 */
export function buildReuseDeliveryArgs(event, planOrContext) {
	return buildMailboxSendArgs(event, planOrContext ?? planReuseDelivery(event));
}

/**
 * 解析 `mailbox-send --queue-if-offline` 的 stdout 回执：`queued id=... session=... file=...`。
 * 命中 ⇒ `{queued:true, offline:true, queuedId?, queuedSessionId?, queuedFile?}`；无回执 ⇒ null。
 * @param {unknown} stdout
 */
export function parseMailboxQueuedReceipt(stdout) {
	const line = String(stdout ?? "")
		.split(/\r?\n/)
		.map((part) => part.trim())
		.find((part) => /^queued\b/.test(part));
	if (!line) return null;
	const field = (name) => {
		const match = new RegExp(`(?:^|\\s)${name}=(\\S+)`).exec(line);
		return match ? match[1] : undefined;
	};
	return {
		queued: true,
		offline: true,
		queuedId: field("id"),
		queuedSessionId: field("session"),
		queuedFile: field("file"),
	};
}

function resolveMailboxBin(env, explicitBin) {
	if (typeof explicitBin === "string" && explicitBin.trim()) return explicitBin.trim();
	const candidates = [
		env?.PI_NOTIFY_MAILBOX_BIN,
		env?.PI_TASKBOARD_MAILBOX_BIN,
		env?.PI_SESSION_SPAWN_MAILBOX_BIN,
	];
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
	}
	return "mailbox-send";
}

function resolveMailboxTimeout(env, explicitTimeoutMs) {
	const explicit = Number(explicitTimeoutMs);
	if (Number.isFinite(explicit) && explicit > 0) return explicit;
	const envRaw = Number(env?.PI_NOTIFY_MAILBOX_TIMEOUT_MS);
	if (Number.isFinite(envRaw) && envRaw > 0) return envRaw;
	return MAILBOX_TIMEOUT_MS;
}

/**
 * 调用 `mailbox-send`（或注入的 runFn），把 spawnSync 的异常/退出码统一映射成结构化结果，不抛。
 * @param {string[]} args
 * @param {{env?:Record<string,string|undefined>, bin?:string, timeoutMs?:number, killSignal?:string, runFn?:Function}} [deps]
 * @returns {{ok:boolean, stdout:string, stderr:string, exitCode?:number|null, reason?:string, message?:string}}
 */
export function runMailboxSend(args, deps = {}) {
	const env = deps?.env ?? process.env;
	const bin = resolveMailboxBin(env, deps?.bin);
	const timeoutMs = resolveMailboxTimeout(env, deps?.timeoutMs);
	const killSignal = typeof deps?.killSignal === "string" && deps.killSignal ? deps.killSignal : "SIGTERM";

	let result;
	try {
		if (typeof deps?.runFn === "function") {
			result = deps.runFn(bin, args) ?? {};
		} else {
			result = spawnSync(bin, args, {
				encoding: "utf8",
				env,
				timeout: timeoutMs,
				killSignal,
				stdio: ["ignore", "pipe", "pipe"],
			});
		}
	} catch (error) {
		return {
			ok: false,
			stdout: "",
			stderr: "",
			reason: "mailbox_failed",
			message: String(error?.message ?? error),
		};
	}

	const stdout = String(result?.stdout ?? "");
	const stderr = String(result?.stderr ?? "");
	const status = result?.status === undefined ? null : result.status;

	if (result?.error?.code === "ETIMEDOUT" || result?.signal === "SIGTERM") {
		return {
			ok: false,
			reason: "timeout",
			message: "mailbox-send timed out",
			...(status !== null ? { exitCode: status } : {}),
			stdout,
			stderr,
		};
	}
	if (result?.error?.code === "ENOENT") {
		return {
			ok: false,
			reason: "mailbox_missing",
			message: `mailbox-send not found (${bin})`,
			stdout,
			stderr,
		};
	}
	if (status !== 0) {
		const firstErr = stderr.trim().split("\n")[0];
		return {
			ok: false,
			reason: "mailbox_failed",
			exitCode: status,
			message: `mailbox-send exited ${status ?? "error"}${firstErr ? `: ${firstErr.slice(0, 200)}` : ""}`,
			stdout,
			stderr,
		};
	}
	return { ok: true, stdout, stderr };
}

function rawInputTarget(input) {
	if (!isPlainObject(input) || !isPlainObject(input.target)) return undefined;
	const keys = ["sessionId", "label", "pid", "cwd"].filter((key) => input.target[key] !== undefined);
	if (keys.length !== 1) return undefined;
	const key = keys[0];
	const value = input.target[key];
	if (typeof value !== "string" && typeof value !== "number") return undefined;
	return { kind: key === "sessionId" ? "session" : key, value };
}

function queuedFields(receipt) {
	if (!receipt) return {};
	return {
		queued: true,
		offline: true,
		...(receipt.queuedId !== undefined ? { queuedId: receipt.queuedId } : {}),
		...(receipt.queuedSessionId !== undefined ? { queuedSessionId: receipt.queuedSessionId } : {}),
		...(receipt.queuedFile !== undefined ? { queuedFile: receipt.queuedFile } : {}),
	};
}

/**
 * 统一通知出口：normalize →（有 plan/ctx 才 plan）→ build args → runMailboxSend → 结果映射。
 * 不抛运行期错误；只在入参本身不可解释时返回 rejected/invalid。
 * @param {unknown} input
 * @param {{plan?: Record<string, any>, ctx?: Record<string, any>, allowQueueReceipt?: boolean, env?:Record<string,string|undefined>, bin?:string, timeoutMs?:number, killSignal?:string, runFn?:Function}} [deps]
 */
export function dispatchMailboxNotification(input, deps = {}) {
	const normalized = normalizeNotificationEvent(input);
	if (!normalized.ok) {
		const rawId = isPlainObject(input) && typeof input.id === "string" && input.id ? input.id : undefined;
		const target = rawInputTarget(input);
		return {
			ok: false,
			status: "rejected",
			reason: "invalid",
			error: normalized.error,
			...(rawId !== undefined ? { id: rawId } : {}),
			...(target !== undefined ? { target } : {}),
		};
	}
	const event = normalized.event;
	const id = event.id ?? null;
	const targetInfo = eventTargetInfo(event);
	const target = targetInfo ? { kind: targetInfo.kind, value: targetInfo.value } : undefined;

	let plan;
	const hasPlan = deps?.plan !== undefined && deps?.plan !== null;
	const hasCtx = deps?.ctx !== undefined && deps?.ctx !== null;
	if (hasPlan) plan = deps.plan;
	else if (hasCtx) plan = planNotification(event, deps.ctx);

	if (plan && (plan.action === "reject" || plan.action === "drop")) {
		return {
			ok: false,
			status: plan.action === "drop" ? "dropped" : "rejected",
			reason: plan.reason,
			id,
			...(target !== undefined ? { target } : {}),
		};
	}

	// wake/spawn 的实际投递目标是 plan 解析出的 cwd：用 `{cwd}` 构造投递事件出 `-C <cwd>`，
	// 不再拿旧身份（sessionId/label/pid）让 CLI 重新解一遍名册（可能已变化/歧义）。
	let deliveryEvent = event;
	if (
		(plan?.action === "wake" || plan?.action === "spawn") &&
		typeof plan.target?.cwd === "string" &&
		plan.target.cwd
	) {
		deliveryEvent = { ...event, target: { cwd: plan.target.cwd } };
	}
	const args = buildMailboxSendArgs(deliveryEvent, plan);
	const run = runMailboxSend(args, deps);

	if (!run.ok) {
		return {
			ok: false,
			status: "failed",
			id,
			...(target !== undefined ? { target } : {}),
			text: event.text,
			args,
			reason: run.reason,
			...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
			...(run.message !== undefined ? { message: run.message } : {}),
			stdout: run.stdout,
			stderr: run.stderr,
		};
	}

	const canParseReceipt = targetInfo?.kind === "session" || deps?.allowQueueReceipt === true;
	const receipt = canParseReceipt ? parseMailboxQueuedReceipt(run.stdout) : null;
	return {
		ok: true,
		status: receipt ? "queued" : "sent",
		id,
		...(target !== undefined ? { target } : {}),
		text: event.text,
		args,
		...queuedFields(receipt),
		stdout: run.stdout,
		stderr: run.stderr,
	};
}

/** One callback for both producers. Keep status and delivery IDs owned by the caller. */
export function dispatchCompletionNotification({ source, id, target, goal, status, sessionId, taskId }, deps = {}) {
	const peer = source === "pi-peer-agent";
	const line = stripVTControlCharacters(String(goal ?? "")).replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim() || "未命名";
	const chars = Array.from(line);
	const preview = chars.slice(0, 20).join("") + (chars.length > 20 ? "…" : "");
	// Only offer a copyable command for a worker session, never a subagent run ID or path.
	const safeId = (value) => typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(value) && !/\.jsonl(?:\.gz)?$/i.test(value);
	const ref = safeId(sessionId) ? `pi --session ${sessionId}` : safeId(taskId) ? `taskboard show ${taskId}` : "";
	const text = tagMessage(`goal“${preview}” ${status}${ref ? ` · ${ref}` : ""}`, peer ? "peer-agent" : "taskboard");
	const session = target?.sessionId !== undefined;
	const env = { ...(deps.env ?? process.env) };
	// Per-invocation opt-in: old mailbox-send versions still queue rather than reject a new flag.
	if (session) env.PI_MAILBOX_RESUME_IF_OFFLINE ??= "1";
	return dispatchMailboxNotification({
		id, source, kind: "completion", from: source, text, target, deliverAs: "steer",
		// An explicitly addressed callback may run under the recipient process.
		policy: { queueIfOffline: session, pin: true, includeSelf: session || Boolean(target?.label) },
	}, { ...deps, env });
}

/**
 * 统一审计对象（便于消费方落事件）：兼容 plan 结果与 dispatch 结果。
 * @param {Record<string, any>} event
 * @param {Record<string, any>} result
 */
export function buildNotificationAudit(event, result) {
	const info = eventTargetInfo(event);
	const resultTarget = isPlainObject(result?.target) && result.target.kind !== undefined
		? { kind: result.target.kind, value: result.target.value }
		: undefined;
	const targetKind = result?.audit?.targetKind ?? resultTarget?.kind ?? info?.kind ?? null;
	const targetValue = result?.audit?.targetValue ?? resultTarget?.value ?? info?.value ?? null;
	return {
		source: event?.source ?? null,
		kind: event?.kind ?? "notify",
		eventId: event?.id ?? null,
		action: result?.action ?? null,
		status: result?.status ?? null,
		reason: result?.reason ?? null,
		targetKind,
		targetValue,
	};
}
