/**
 * spawn/orchestrate.mjs —— spawn 调用编排与落账（判定顺序严格按 PLAN §3；副作用只在最后一步）。
 *
 * v1 只用 hub 0.87.0+ 的通用会话面（`POST /v1/sessions` → `POST /v1/sessions/:id/prompt`，幂等归 hub）。
 * 首轮 kickoff 与 `pi-agent-handoff` 统一为**文件指针**：brief 全文归档到 `state/session-spawn/briefs/`，
 * 投给 hub/复用会话的只是路径指针（远端 hub 或写盘失败才退回全文）。
 * 本包不拼 kickoff 标签、不注入子进程 env、不建第二张幂等表 —— 这三件事都是 P2（PLAN §10）。
 */
import { parseKickoffModel } from "pi-plugin-kit";
import { resolveAllowFile } from "./allow.mjs";
import { gatherFacts } from "./facts.mjs";
import { notifyPeers } from "./notify.mjs";
import { transports } from "./transports.mjs";
import { HUB_MIN_BRIEF_CHARS } from "../transports/hub.mjs";
import { V1_UNSUPPORTED_MESSAGE, evaluateSpawn, kickoffText, unsupportedInput } from "../policy.mjs";
import { appendAudit, deliverViaMailboxSend, recordSpawn } from "../state.mjs";
import { normalizeNotifyInput, scheduleCompletionWatch } from "../completion.mjs";
import { prepareSpawnKickoff, removeKickoffBrief } from "../kickoff.mjs";

/**
 * @typedef {{
 *   env: Record<string,string|undefined>, fetchImpl: Function|undefined, now: number,
 *   transport: {id:string, probe:Function, spawn:Function}, allowFile: string,
 *   presence: Array<Record<string, any>>|undefined,
 * }} ResolvedDeps
 */

/**
 * 拉起一个平级会话（PLAN §2.1 的 `spawn(input)`）。
 *
 * 入参只有这些字段；`name`/`boot`/`role`/`labels`/`workScope` 在 v1 一律 `invalid_input`
 * （见 PLAN §10 P2）——不做静默忽略，免得调用方以为生效了。
 *
 * @param {{
 *   cwd: string, kickoff: string, source?: string, goal?: string, model?: string, existingSessionId?: string, reuseLive?: boolean, allow?: boolean,
 *   dryRun?: boolean, depth?: number, parentGoal?: string, parentSessionId?: string, from?: string,
 *   parentPid?: number, parentCwd?: string, callerSessionId?: string, notifyOnDone?: boolean, notifySession?: string,
 * }} input
 * @param {{env?:Record<string,string|undefined>, fetchImpl?:Function, now?:number,
 *   transport?:{id:string, probe:Function, spawn:Function}, allowFile?:string,
 *   presence?:Array<Record<string,any>>}} [deps]
 * @returns {Promise<Record<string, any>>}
 */
export async function spawn(input, deps = {}) {
	const startedAt = Date.now();
	const unsupported = unsupportedInput(input);
	if (unsupported) {
		return {
			ok: false,
			reason: "invalid_input",
			message: `${unsupported.flag} ${V1_UNSUPPORTED_MESSAGE}`,
			retryable: false,
		};
	}
	const model = input.model;
	if (model !== undefined && !parseKickoffModel(model)) {
		return { ok: false, reason: "invalid_input", message: "model must be an exact provider/model ID", retryable: false };
	}
	if (model && input.reuseLive === true) {
		return { ok: false, reason: "invalid_input", message: "model cannot be verified with reuseLive; omit reuseLive", retryable: false };
	}
	const selection = model ? { model } : {};
	const notifyInput = normalizeNotifyInput(input);
	if ("error" in notifyInput) {
		return { ok: false, reason: "invalid_input", message: notifyInput.error, retryable: false };
	}
	/** @type {ResolvedDeps} */
	const resolved = {
		env: deps.env ?? process.env,
		fetchImpl: deps.fetchImpl,
		now: typeof deps.now === "number" ? deps.now : Date.now(),
		transport: deps.transport ?? transports().hub,
		allowFile: deps.allowFile ?? resolveAllowFile(deps.env ?? process.env),
		presence: deps.presence,
	};
	const facts = gatherFacts(input, resolved);
	const verdict = evaluateSpawn({
		cwd: facts.cwd,
		cwdExists: facts.cwdExists,
		kickoff: facts.kickoff,
		kickoffBytes: facts.kickoffBytes,
		source: facts.source,
		depth: facts.depth,
		maxDepth: facts.limits.maxDepth,
		maxKickoffBytes: facts.limits.maxKickoffBytes,
		allowed: facts.allowed,
		reuseLive: input.reuseLive === true,
		livePeer: facts.livePeer,
		peersInCwd: facts.peers.length,
		maxPeersPerCwd: facts.limits.maxPeersPerCwd,
		spawnsThisHour: facts.spawnsThisHour,
		maxPerHour: facts.limits.maxPerHour,
	});
	if (verdict.ok === false) {
		return { ok: false, reason: verdict.reason, message: verdict.message, retryable: false };
	}
	// v1 的 brief = 调用方原文（头由 hub 拼，PLAN §2.4）。首轮 prompt 统一走文件指针：
	// 全文先归档到 `<stateRoot>/briefs/`，投给 hub/复用会话的只是路径指针（见 `../kickoff.mjs`）。
	const brief = kickoffText({ kickoff: facts.kickoff });
	const owner = facts.from || facts.parentSession || "peer";

	// dry-run：只回决策，不探测传输、不建会话、不写盘。
	if (input.dryRun === true) {
		return {
			ok: true,
			dryRun: true,
			plan: verdict.plan,
			...selection,
			transport: "hub",
			...(verdict.plan === "reuse" ? { sessionId: String(verdict.peer?.sessionId ?? "") } : {}),
			depth: facts.depth,
		};
	}

	// 复用闸：不建会话，把 brief 的**文件指针**投给该 cwd 已有的活会话（PLAN §3-4）。
	if (verdict.plan === "reuse") {
		const peer = verdict.peer ?? {};
		const pid = Number(peer.pid);
		const prepared = prepareSpawnKickoff({
			brief,
			goal: facts.goal,
			cwd: facts.cwdReal,
			owner,
			source: facts.source,
			env: resolved.env,
			now: resolved.now,
			hub: false,
		});
		// 只经 mailbox-send（mailbox 根的唯一写者是 pi-mailbox）。
		const delivered = deliverViaMailboxSend({
			text: prepared.body,
			pid,
			sessionId: typeof peer.sessionId === "string" ? peer.sessionId : undefined,
			env: resolved.env,
		});
		if (delivered.ok !== true) {
			// 还没投出任何东西：删掉刚归档的 brief（失败路径零写盘）；既有归档不误删。
			if (prepared.created) removeKickoffBrief(prepared.briefFile, 2);
			return { ok: false, reason: delivered.reason, message: delivered.message, retryable: false };
		}
		const sessionId = typeof peer.sessionId === "string" ? peer.sessionId : "";
		const reusedNotify = notifyInput.enabled
			? { enabled: true, scheduled: false, targetSession: notifyInput.targetSession, reason: "reused" }
			: undefined;
		appendAudit(
			{
				source: facts.source,
				cwd: facts.cwdReal,
				goal: facts.goal ?? null,
				depth: facts.depth,
				parentGoal: facts.parentGoal ?? null,
				parentSession: facts.parentSession || null,
				from: facts.from || null,
				transport: "hub",
				sessionId,
				reused: true,
				dedupe: false,
				kickoff: "delivered",
				kickoffMode: prepared.mode,
				...(prepared.briefFile ? { briefFile: prepared.briefFile } : {}),
				briefBytes: prepared.briefBytes,
				kickoffBytes: Buffer.byteLength(prepared.body, "utf8"),
				...(reusedNotify ? { notifyScheduled: false, notifyReason: "reused" } : {}),
				ms: Date.now() - startedAt,
				rc: 0,
				reason: null,
			},
			{ env: resolved.env, now: resolved.now },
		);
		return {
			ok: true,
			sessionId,
			transport: "hub",
			reused: true,
			dedupe: false,
			kickoff: "delivered",
			kickoffMode: prepared.mode,
			...(prepared.briefFile ? { briefFile: prepared.briefFile } : {}),
			pid,
			...(reusedNotify ? { notify: reusedNotify } : {}),
			depth: facts.depth,
		};
	}

	// 传输闸（PLAN §3-6）：先探活（`GET /v1/sessions?live=1`）再建会话 + 投 kickoff；
	// hub 不可达就是明确失败，不写盘。
	const probe = await resolved.transport.probe({ env: resolved.env, fetchImpl: resolved.fetchImpl });
	if (!probe || probe.available !== true) {
		const reason = typeof probe?.reason === "string" && probe.reason ? probe.reason : "no-transport";
		return {
			ok: false,
			reason,
			message: typeof probe?.message === "string" ? probe.message : "no transport is available",
			retryable: reason === "hub_unreachable",
		};
	}

	// 原始 brief 的长度下限（40 字符）：指针正文本身够长，不能拿它替原始 brief 过闸。
	if (facts.kickoff.trim().length < HUB_MIN_BRIEF_CHARS) {
		return {
			ok: false,
			reason: "invalid_input",
			message:
				`brief is shorter than the minimum length for a peer kickoff (${facts.kickoff.trim().length} < ${HUB_MIN_BRIEF_CHARS} chars); ` +
				"write the brief long enough — see PLAN §2.4",
			retryable: false,
		};
	}
	const prepared = prepareSpawnKickoff({
		brief,
		goal: facts.goal,
		cwd: facts.cwdReal,
		owner,
		source: facts.source,
		env: resolved.env,
		now: resolved.now,
		hub: true,
	});
	const outcome = await resolved.transport.spawn({
		cwd: facts.cwdReal,
		brief: prepared.body,
		...selection,
		goal: facts.goal,
		source: facts.source,
		from: facts.from || undefined,
		...(typeof input.existingSessionId === "string" && input.existingSessionId.trim()
			? { existingSessionId: input.existingSessionId.trim() }
			: {}),
		// `env` 是**服务自己**的 env（端点/token 解析用），不是子进程 env（v1 没有 env 通道）。
		env: resolved.env,
		fetchImpl: resolved.fetchImpl,
		now: resolved.now,
	});
	if (!outcome || outcome.ok !== true) {
		return {
			ok: false,
			reason: typeof outcome?.reason === "string" ? outcome.reason : "internal",
			message: typeof outcome?.message === "string" ? outcome.message : "transport failed",
			retryable: outcome?.retryable === true,
			...selection,
			// create 成功、prompt 失败必须与 create 失败可区分（W1）：带出已建会话与稳定操作键，供只重试 prompt。
			...(typeof outcome?.sessionId === "string" && outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
			...(outcome?.sessionCreated === true ? { sessionCreated: true } : {}),
			...(outcome?.promptFailed === true ? { promptFailed: true } : {}),
			...(typeof outcome?.operationKey === "string" && outcome.operationKey ? { operationKey: outcome.operationKey } : {}),
		};
	}
	const sessionId = String(outcome.sessionId ?? "");
	if (!sessionId) return { ok: false, reason: "internal", message: "transport returned no session id", retryable: false };

	// 后来者通报（`src/peer-notice.mjs`）：**已经拉起来了**才写，一条失败不影响结果。
	// 目标是这个 cwd 里已经活着的平级会话（`facts.peers` 已排除调用方自己与父会话）：
	// 它们是「先起的那个」，该被告知后来者的加入时间 + pid。dedupe 命中 = hub 重放同一个会话，
	// 没有新进程，不通报（否则每次重投都会给邻居多报一条）。
	const peersNotified = notifyPeers({
		peers: facts.peers,
		pid: outcome.pid,
		joinedAt: new Date(resolved.now).toISOString(),
		sessionId,
		cwd: facts.cwdReal,
		env: resolved.env,
		now: resolved.now,
		skip: outcome.dedupe === true,
	});

	// 编排完成通知（opt-in）：登记 + 拉起脱离 watcher（fail-soft，不改 spawn 结果）。
	const notifyResult = notifyInput.enabled
		? scheduleCompletionWatch({
				sessionId,
				pid: Number.isInteger(outcome.pid) ? outcome.pid : undefined,
				cwd: facts.cwdReal,
				goal: facts.goal ?? null,
				targetSession: notifyInput.targetSession,
				parentSession: facts.parentSession || input.callerSessionId || null,
				parentCwd: facts.parentCwd,
				spawnedAt: resolved.now,
				env: resolved.env,
			})
		: undefined;

	// 落账（PLAN §3-7）：ledger 一条 + audit 一行。写失败不掩盖成功（会话已经拉起来了），
	// 但必须**可见**：结果带 `persisted:false`，否则小时配额会静默漏账（fail-open，复核 P1-1）。
	const ledgerOk = recordSpawn(
		{
			sessionId,
			cwd: facts.cwdReal,
			...(facts.parentCwd ? { parentCwd: facts.parentCwd } : {}),
			...(input.callerSessionId ? { callerSession: input.callerSessionId } : {}),
			at: resolved.now,
			source: facts.source,
			goal: facts.goal ?? null,
			depth: facts.depth,
			parentGoal: facts.parentGoal ?? null,
			parentSession: facts.parentSession || null,
			from: facts.from || null,
			transport: "hub",
			kickoff: outcome.kickoff,
			...selection,
			reused: false,
			dedupe: outcome.dedupe === true,
			...(outcome.lineage ? { lineage: outcome.lineage } : {}),
			kickoffMode: prepared.mode,
			...(prepared.briefFile ? { briefFile: prepared.briefFile } : {}),
			briefBytes: prepared.briefBytes,
			kickoffBytes: Buffer.byteLength(prepared.body, "utf8"),
			...(outcome.pid ? { pid: outcome.pid } : {}),
			...(peersNotified > 0 ? { peerNotices: peersNotified } : {}),
			...(notifyResult ? { notify: notifyResult } : {}),
			...(outcome.url ? { url: outcome.url } : {}),
		},
		resolved.env,
	);
	const auditOk = appendAudit(
		{
			source: facts.source,
			cwd: facts.cwdReal,
			goal: facts.goal ?? null,
			depth: facts.depth,
			parentGoal: facts.parentGoal ?? null,
			parentSession: facts.parentSession || null,
			from: facts.from || null,
			transport: "hub",
			sessionId,
			...selection,
			reused: false,
			dedupe: outcome.dedupe === true,
			...(peersNotified > 0 ? { peerNotices: peersNotified } : {}),
			...(notifyResult ? { notifyScheduled: notifyResult.scheduled === true, notifyTarget: notifyResult.targetSession } : {}),
			kickoff: outcome.kickoff,
			kickoffMode: prepared.mode,
			...(prepared.briefFile ? { briefFile: prepared.briefFile } : {}),
			briefBytes: prepared.briefBytes,
			kickoffBytes: Buffer.byteLength(prepared.body, "utf8"),
			ms: Date.now() - startedAt,
			rc: 0,
			reason: null,
		},
		{ env: resolved.env, now: resolved.now },
	);

	return {
		ok: true,
		sessionId,
		transport: "hub",
		...selection,
		reused: false,
		dedupe: outcome.dedupe === true,
		...(typeof outcome.createDedupe === "boolean" ? { createDedupe: outcome.createDedupe } : {}),
		...(typeof outcome.promptDedupe === "boolean" ? { promptDedupe: outcome.promptDedupe } : {}),
		...(typeof outcome.operationKey === "string" ? { operationKey: outcome.operationKey } : {}),
		kickoff: outcome.kickoff,
		kickoffMode: prepared.mode,
		...(prepared.briefFile ? { briefFile: prepared.briefFile } : {}),
		...(outcome.pid ? { pid: outcome.pid } : {}),
		...(peersNotified > 0 ? { peersNotified } : {}),
		...(notifyResult ? { notify: notifyResult } : {}),
		...(outcome.url ? { url: outcome.url } : {}),
		...(outcome.lineage ? { lineage: outcome.lineage } : {}),
		depth: facts.depth,
		persisted: ledgerOk === true && auditOk === true,
		...(ledgerOk === true && auditOk === true
			? {}
			: { warning: "state write failed: quota/ledger may miss this spawn (the session was created)" }),
	};
}
