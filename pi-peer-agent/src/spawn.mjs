/**
 * spawn.mjs —— spawn 调用编排、输入事实采集与落账（内部实现；对外由 spawn-api.mjs barrel 导出）。
 *
 * 判定顺序严格按 PLAN §3；**副作用只在最后一步**（成功建会话/复用投递之后才写 ledger 与 audit）。
 * 这一点是阴性控制（hub 不可达 ⇒ 零写盘）的实现方式，别把审计提前到判定链里。
 *
 * v1 的传输面只有 `POST /v1/handoff`（PLAN §4）：**一次调用**建会话 + 投 brief，幂等归 hub。
 * 本包不拼 kickoff 标签、不注入子进程 env、不建第二张幂等表 —— 这三件事都是 P2（PLAN §10）。
 */
import fs from "node:fs";

import { expandHome, readJson } from "pi-plugin-kit";
import { resolveAllowFile as resolveAllowFileCore } from "pi-source-gate";

import { clampGoal, nextDepth, thresholds } from "./env.mjs";
import { peerNoticeEnabled, writePeerNotice } from "./peer-notice.mjs";
import {
	UNATTENDED_SOURCES,
	V1_UNSUPPORTED_MESSAGE,
	evaluateSpawn,
	kickoffText,
	parseAllowDocument,
	sourceAllowed,
	unsupportedInput,
} from "./policy.mjs";
import {
	appendAudit,
	countSpawnsThisHour,
	deliverViaMailboxSend,
	listLivePresence,
	peerSessionPresence,
	peersInCwd,
	pickReusablePeer,
	readLedger,
	recordSpawn,
} from "./state.mjs";
import { hubProbe, hubSpawn, resolveHubEndpoint } from "./transports/hub.mjs";
import { localTransport } from "./transports/local.mjs";
/**
 * @typedef {{
 *   env: Record<string,string|undefined>, fetchImpl: Function|undefined, now: number,
 *   transport: {id:string, probe:Function, spawn:Function}, allowFile: string,
 *   presence: Array<Record<string, any>>|undefined,
 * }} ResolvedDeps
 */

/**
 * allow.json（handoff-watch 的唯一真源，只读）：委托 L1 `pi-source-gate`，按 peer 旧口径关掉
 * `PI_TASKBOARD_ALLOW_FILE` 覆盖层（`PI_SPAWN_ALLOW_FILE` > `PI_AUTO_AGENT_STATE` > 默认路径）。
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function resolveAllowFile(env = process.env) {
	return resolveAllowFileCore(env, { taskboardEnv: false });
}

/**
 * 传输面（v1 只有 hub；local 是 P2 占位）。
 * @returns {{hub: {id:string, probe:Function, spawn:Function}, local: {id:string, probe:Function, spawn:Function}}}
 */
export function transports() {
	return {
		hub: {
			id: "hub",
			/**
			 * @param {{env?:Record<string,string|undefined>, fetchImpl?:Function}} [opts]
			 */
			probe(opts = {}) {
				const env = opts.env ?? process.env;
				const endpoint = resolveHubEndpoint(env);
				if (!endpoint) {
					return { available: false, reason: "no-transport", message: "hub endpoint is not configured" };
				}
				return hubProbe(endpoint, /** @type {any} */ (opts.fetchImpl));
			},
			/**
			 * @param {Record<string, any>} input
			 */
			async spawn(input) {
				const env = input.env ?? process.env;
				const endpoint = resolveHubEndpoint(env);
				if (!endpoint) {
					return { ok: false, reason: "no-transport", message: "hub endpoint is not configured" };
				}
				return hubSpawn(endpoint, input);
			},
		},
		local: localTransport,
	};
}

/**
 * 输入归一 + 事实采集（全是只读）。判定链要的事实都在这里算好，`evaluateSpawn()` 只做纯判定。
 * @param {Record<string, any>} input
 * @param {Record<string, any>} deps
 * @returns {Record<string, any>}
 */
function gatherFacts(input, deps) {
	const env = deps.env;
	const now = deps.now;
	const limits = thresholds(env);
	const rawCwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
	const expandedRaw = rawCwd ? expandHome(rawCwd, env) : "";
	const cwd = typeof expandedRaw === "string" ? expandedRaw : rawCwd;
	let cwdReal = "";
	let cwdExists = false;
	if (cwd) {
		try {
			cwdReal = fs.realpathSync(cwd);
			cwdExists = fs.statSync(cwdReal).isDirectory();
		} catch {
			cwdExists = false;
		}
	}
	const kickoff = typeof input.kickoff === "string" ? input.kickoff : "";
	const kickoffBytes = Buffer.byteLength(kickoff, "utf8");
	const source = typeof input.source === "string" && input.source.trim() ? input.source.trim() : "tool";
	// provenance（source/depth/parent*）只进审计与 ledger，v1 不写进 brief、也不注入子进程 env。
	const depth = nextDepth(env, input.depth);
	const goal = clampGoal(input.goal, limits.maxGoalChars);
	const parentSession = typeof input.parentSessionId === "string" ? input.parentSessionId.trim() : "";
	const parentGoal = clampGoal(input.parentGoal, limits.maxGoalChars);
	// `from` 只在调用方显式给时带（hub 用它当幂等键的一部分，见 PLAN §4）。
	const from = typeof input.from === "string" ? input.from.trim() : "";

	// 来源闸：无值守来源才读 allow.json（只读；坏文件 fail-closed）。
	let allow = { defaultEnabled: false, workspaces: /** @type {Record<string,boolean>} */ ({}) };
	if (UNATTENDED_SOURCES.includes(source) && input.allow !== true) {
		allow = parseAllowDocument(readJson(deps.allowFile));
	}
	const allowed = sourceAllowed({ source, explicitAllow: input.allow === true, allow, cwdReal });

	const records = readLedger(env);
	const presence = deps.presence ?? listLivePresence({ env, now });
	const selfPid = Number.isInteger(input.parentPid) && input.parentPid > 0 ? input.parentPid : process.pid;
	// 只认真·平级会话（`peerSessionPresence`）：自己拉起的子代理 runner / 临时 pi 探针（同 cwd、独立 pid、
	// 后代进程）与子代理 run 归档会话既不该收「有人来了」通报，也不该当复用目标。
	const peers = peersInCwd(peerSessionPresence(presence, { selfPid }), cwdReal).filter((entry) => {
		if (Number(entry.pid) === selfPid) return false;
		if (parentSession && entry.sessionId === parentSession) return false;
		return true;
	});
	const livePeer = pickReusablePeer(peers, {
		cwd: cwdReal,
		excludeSessionIds: new Set(parentSession ? [parentSession] : []),
	});
	const spawnsThisHour = countSpawnsThisHour(records, now);

	return {
		env,
		now,
		limits,
		cwd,
		cwdReal,
		cwdExists,
		kickoff,
		kickoffBytes,
		source,
		depth,
		goal,
		parentSession,
		parentGoal,
		from,
		allowed,
		records,
		peers,
		livePeer,
		spawnsThisHour,
	};
}
/**
 * 拉起一个平级会话（PLAN §2.1 的 `spawn(input)`）。
 *
 * 入参只有这些字段；`name`/`model`/`boot`/`role`/`labels`/`workScope` 在 v1 一律 `invalid_input`
 * （hub handoff 没有这些通道，见 PLAN §10 P2）——不做静默忽略，免得调用方以为生效了。
 *
 * @param {{
 *   cwd: string, kickoff: string, source?: string, goal?: string, reuseLive?: boolean, allow?: boolean,
 *   dryRun?: boolean, depth?: number, parentGoal?: string, parentSessionId?: string, from?: string,
 *   parentPid?: number,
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
	// v1 的 brief = 调用方原文（头由 hub 拼，PLAN §2.4）。
	const brief = kickoffText({ kickoff: facts.kickoff });

	// dry-run：只回决策，不探测传输、不建会话、不写盘。
	if (input.dryRun === true) {
		return {
			ok: true,
			dryRun: true,
			plan: verdict.plan,
			transport: "hub",
			...(verdict.plan === "reuse" ? { sessionId: String(verdict.peer?.sessionId ?? "") } : {}),
			depth: facts.depth,
		};
	}

	// 复用闸：不建会话，把 brief 投给该 cwd 已有的活会话（PLAN §3-4）。
	if (verdict.plan === "reuse") {
		const peer = verdict.peer ?? {};
		const pid = Number(peer.pid);
		// 只经 mailbox-send（mailbox 根的唯一写者是 pi-mailbox，PLAN §3-4 / docs/ownership.md §2）。
		const delivered = deliverViaMailboxSend({
			text: brief,
			pid,
			sessionId: typeof peer.sessionId === "string" ? peer.sessionId : undefined,
			env: resolved.env,
		});
		if (delivered.ok !== true) {
			return { ok: false, reason: delivered.reason, message: delivered.message, retryable: false };
		}
		const sessionId = typeof peer.sessionId === "string" ? peer.sessionId : "";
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
			pid,
			depth: facts.depth,
		};
	}

	// 传输闸（PLAN §3-6）：先探活（`GET /v1/handoff`）再发一次 `POST /v1/handoff`；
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

	const outcome = await resolved.transport.spawn({
		cwd: facts.cwdReal,
		brief,
		goal: facts.goal,
		source: facts.source,
		from: facts.from || undefined,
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

	// 落账（PLAN §3-7）：ledger 一条 + audit 一行。写失败不掩盖成功（会话已经拉起来了），
	// 但必须**可见**：结果带 `persisted:false`，否则小时配额会静默漏账（fail-open，复核 P1-1）。
	const ledgerOk = recordSpawn(
		{
			sessionId,
			cwd: facts.cwdReal,
			at: resolved.now,
			source: facts.source,
			goal: facts.goal ?? null,
			depth: facts.depth,
			parentGoal: facts.parentGoal ?? null,
			parentSession: facts.parentSession || null,
			from: facts.from || null,
			transport: "hub",
			kickoff: outcome.kickoff,
			reused: false,
			dedupe: outcome.dedupe === true,
			...(outcome.lineage ? { lineage: outcome.lineage } : {}),
			kickoffBytes: facts.kickoffBytes,
			...(outcome.pid ? { pid: outcome.pid } : {}),
			...(peersNotified > 0 ? { peerNotices: peersNotified } : {}),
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
			reused: false,
			dedupe: outcome.dedupe === true,
			...(peersNotified > 0 ? { peerNotices: peersNotified } : {}),
			kickoff: outcome.kickoff,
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
		reused: false,
		dedupe: outcome.dedupe === true,
		kickoff: outcome.kickoff,
		...(outcome.pid ? { pid: outcome.pid } : {}),
		...(peersNotified > 0 ? { peersNotified } : {}),
		...(outcome.url ? { url: outcome.url } : {}),
		...(outcome.lineage ? { lineage: outcome.lineage } : {}),
		depth: facts.depth,
		persisted: ledgerOk === true && auditOk === true,
		...(ledgerOk === true && auditOk === true
			? {}
			: { warning: "state write failed: quota/ledger may miss this spawn (the session was created)" }),
	};
}

/**
 * 往同 cwd 的每个「先起的」平级会话落一件点名件（`<stateRoot>/peer-notices/<pid>/`）。
 *
 * 为什么由写方点名而不是只靠名册扫描：hub 拉起的会话在名册里出现有延迟，`pi -p`/`json` 模式的
 * 会话根本不留名册；而 spawn 的返回值里已经有**确切的 pid 与时间**（用户口径：只要这两样）。
 * 失败一律 fail-soft：返回写成功的条数，通报坏了不改 spawn 的结果。
 *
 * @param {{peers:Array<Record<string, any>>, pid?:number, joinedAt:string, sessionId?:string,
 *   cwd?:string, env:Record<string,string|undefined>, now?:number, skip?:boolean}} input
 * @returns {number}
 */
export function notifyPeers(input) {
	if (input.skip === true) return 0;
	if (!peerNoticeEnabled(input.env)) return 0;
	const pid = Number(input.pid);
	if (!Number.isInteger(pid) || pid <= 0) return 0;
	let written = 0;
	for (const peer of input.peers ?? []) {
		const targetPid = Number(peer?.pid);
		if (!Number.isInteger(targetPid) || targetPid <= 0 || targetPid === pid) continue;
		const ok = writePeerNotice(
			{
				targetPid,
				pid,
				joinedAt: input.joinedAt,
				...(input.sessionId ? { sessionId: input.sessionId } : {}),
				...(input.cwd ? { cwd: input.cwd } : {}),
			},
			{ env: input.env, now: input.now },
		);
		if (ok) written += 1;
	}
	return written;
}
/**
 * `--list`：本服务拉起过且记录在 ledger 的会话（含 ledger 里 hub id 是否还活）。
 * 存活判据是 presence（`sessionId` 命中且心跳未过期），不额外发请求。
 *
 * @param {{env?:Record<string,string|undefined>, now?:number, presence?:Array<Record<string,any>>}} [deps]
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function listSpawned(deps = {}) {
	const env = deps.env ?? process.env;
	const now = typeof deps.now === "number" ? deps.now : Date.now();
	const presence = deps.presence ?? listLivePresence({ env, now });
	const liveIds = new Set(presence.map((entry) => String(entry.sessionId ?? "")));
	return readLedger(env)
		.slice()
		.sort((a, b) => Number(b.at ?? 0) - Number(a.at ?? 0))
		.map((record) => ({
			sessionId: String(record.sessionId),
			cwd: record.cwd,
			at: new Date(Number(record.at ?? 0)).toISOString(),
			source: record.source,
			goal: record.goal ?? null,
			depth: record.depth,
			transport: record.transport,
			kickoff: record.kickoff,
			reused: record.reused === true,
			live: liveIds.has(String(record.sessionId)),
		}));
}
