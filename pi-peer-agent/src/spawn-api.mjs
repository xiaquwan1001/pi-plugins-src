/**
 * spawn-api.mjs —— 本包的纯 Node 服务面（`pi-peer-agent/api`）：判定链装配 + 传输 + 落账。
 *
 * 调用方有三类，都走这里：
 *   - 扩展的 tool `spawn_peer_session` / 命令 `/spawn`（`extensions/pi-peer-agent.ts`）；
 *   - 进程内 provider（`globalThis[Symbol.for("pi.session.spawn.provider")]`，见 `createSpawnProvider()`）；
 *   - 进程外 CLI（`bin/pi-peer-agent.mjs`，`--json` 输出的就是 `SpawnResult`）。
 *
 * 零宿主 import（PLAN §1/§6 lane A）：只 import `pi-plugin-kit` 与 node 内置模块。
 * 判定顺序严格按 PLAN §3；**副作用只在最后一步**（成功建会话/复用投递之后才写 ledger 与 audit）。
 * 这一点是阴性控制（hub 不可达 ⇒ 零写盘）的实现方式，别把审计提前到判定链里。
 *
 * v1 的传输面只有 `POST /v1/handoff`（PLAN §4）：**一次调用**建会话 + 投 brief，幂等归 hub。
 * 本包不拼 kickoff 标签、不注入子进程 env、不建第二张幂等表 —— 这三件事都是 P2（PLAN §10）。
 */
import fs from "node:fs";
import path from "node:path";

import { agentDir, expandHome, readJson } from "pi-plugin-kit";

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
	canonPath,
	countSpawnsThisHour,
	deliverViaMailboxSend,
	listLivePresence,
	peerSessionPresence,
	peersInCwd,
	pickReusablePeer,
	readLedger,
	recordSpawn,
} from "./state.mjs";
import { HUB_MIN_BRIEF_CHARS, hubProbe, hubSpawn, resolveHubEndpoint } from "./transports/hub.mjs";
import { localTransport } from "./transports/local.mjs";

/** provider 的全局注册键（与 `pi.handoff.provider` 同形，PLAN §2.1）。 */
export const SPAWN_PROVIDER_KEY = Symbol.for("pi.session.spawn.provider");

/**
 * provider 契约版本（规范名，2026-12-14 统一口径 `<面>_API_VERSION`）。
 * 改了它就要改 PLAN §2 + 用例；失配时 `resolveSpawnProvider()` 报 `version-mismatch:<got>:<want>`。
 */
export const SPAWN_API_VERSION = 1;

/** 旧名 alias（兼容窗：一个 minor）。值必须与 `SPAWN_API_VERSION` 相同（用例兜底）。 */
export const SPAWN_PROVIDER_VERSION = 1;

/**
 * @typedef {{
 *   env: Record<string,string|undefined>, fetchImpl: Function|undefined, now: number,
 *   transport: {id:string, probe:Function, spawn:Function}, allowFile: string,
 *   presence: Array<Record<string, any>>|undefined,
 * }} ResolvedDeps
 */

/**
 * allow.json（handoff-watch 的唯一真源，只读）：`PI_SPAWN_ALLOW_FILE` 差路 >
 * `PI_AUTO_AGENT_STATE/takeover/allow.json` > `<agentDir>/state/auto/takeover/allow.json`。
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function resolveAllowFile(env = process.env) {
	const explicit = env.PI_SPAWN_ALLOW_FILE?.trim();
	if (explicit) {
		const expanded = expandHome(explicit, env);
		return typeof expanded === "string" ? expanded : explicit;
	}
	const autoRoot = env.PI_AUTO_AGENT_STATE?.trim() || path.join(agentDir(env), "state", "auto");
	return path.join(autoRoot, "takeover", "allow.json");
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
 * 能力查询（PLAN §2.1）：**不产生副作用** —— 不 spawn、不写盘；只允许探 hub（`GET /v1/handoff`）。
 *
 * `envInjection:false` 是 v1 的实话：hub 拉起的子进程不接受调用方 env，我们无法给它
 * `PI_SESSION_SPAWN_*` / `PI_MAILBOX_LABELS`（PLAN §2.4/§10 P2）。别把它写成 true 骗消费方。
 *
 * @param {{cwd?:string, source?:string}} [input]
 * @param {{env?:Record<string,string|undefined>, fetchImpl?:Function, now?:number,
 *   transport?:{id:string, probe:Function}, presence?:Array<Record<string,any>>}} [deps]
 * @returns {Promise<Record<string, any>>}
 */
export async function capability(input = {}, deps = {}) {
	const env = deps.env ?? process.env;
	const now = typeof deps.now === "number" ? deps.now : Date.now();
	const limits = thresholds(env);
	const transport = deps.transport ?? transports().hub;
	const probe = await transport.probe({ env, fetchImpl: deps.fetchImpl });
	const presence = deps.presence ?? listLivePresence({ env, now });
	const explicitCwd = typeof input.cwd === "string" && input.cwd.trim() ? expandHome(input.cwd, env) : "";
	const cwdReal = typeof explicitCwd === "string" && explicitCwd ? canonPath(explicitCwd) : "";
	// hub 只起 rpc 会话（桌面也可能是 rpc），所以按 presence 的 mode 计数，不看 boot 位（复核 P2-2）。
	const hubSessions = presence.filter((entry) => entry.mode === "rpc").length;
	const localProbe = localTransport.probe();
	return {
		available: probe?.available === true,
		transport: "hub",
		envInjection: false,
		transports: [
			{
				id: "hub",
				available: probe?.available === true,
				...(probe?.reason ? { reason: probe.reason } : {}),
			},
			{ id: "local", available: localProbe.available === true, reason: localProbe.reason },
		],
		reasons: probe?.available === true ? [] : [typeof probe?.reason === "string" ? probe.reason : "no-transport"],
		limits: {
			maxDepth: limits.maxDepth,
			maxPeersPerCwd: limits.maxPeersPerCwd,
			maxPerHour: limits.maxPerHour,
			maxKickoffBytes: limits.maxKickoffBytes,
			minBriefChars: HUB_MIN_BRIEF_CHARS,
		},
		live: {
			cwdPeers: cwdReal ? peersInCwd(peerSessionPresence(presence, { selfPid: process.pid }), cwdReal).length : 0,
			hubsessions: hubSessions,
		},
	};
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

/**
 * 进程内 provider（PLAN §2.1）：挂到 `globalThis[Symbol.for("pi.session.spawn.provider")]`。
 * 与 `pi.handoff.provider` 同形：`version` + `capability` + `spawn`，调用方不需要硬依赖本包。
 *
 * @param {{env?:Record<string,string|undefined>, fetchImpl?:Function, now?:()=>number,
 *   transport?:{id:string, probe:Function, spawn:Function}, allowFile?:string,
 *   presence?:Array<Record<string,any>>}} [deps]
 * @returns {{version:1, capability:Function, spawn:Function}}
 */
export function createSpawnProvider(deps = {}) {
	const now = typeof deps.now === "function" ? deps.now : () => Date.now();
	return {
		version: SPAWN_API_VERSION,
		/**
		 * @param {{cwd?:string, source?:string}} [input]
		 */
		capability(input) {
			return capability(input ?? {}, { ...deps, now: now() });
		},
		/**
		 * @param {Record<string, any>} input
		 */
		spawn(input) {
			return spawn(input, { ...deps, now: now() });
		},
	};
}

/**
 * 注册/摘除 provider（入口调用；测试可传自定义 registry）。
 * @param {ReturnType<typeof createSpawnProvider>|undefined} provider
 * @param {Record<symbol, unknown>} [target]
 * @returns {void}
 */
export function registerSpawnProvider(provider, target = globalThis) {
	if (provider) target[SPAWN_PROVIDER_KEY] = provider;
	else delete target[SPAWN_PROVIDER_KEY];
}

/**
 * 解析 provider，把「没装」与「装了但版本不认」分开（2026-12-14）：
 * 旧实现两种都返回 `undefined`，调用方只能报「没有这个能力」——版本失配被说成没装，诊断方向是错的。
 *
 * @param {Record<symbol, unknown>} [target]
 * @returns {{ok:true, provider:ReturnType<typeof createSpawnProvider>}
 *   | {ok:false, reason:string, message:string}}
 *   `reason`: `no-provider`（没装/已注销）或 `version-mismatch:<got>:<want>`（装了但不是本包认的版本）。
 */
export function resolveSpawnProvider(target = globalThis) {
	const found = /** @type {any} */ (target[SPAWN_PROVIDER_KEY]);
	if (!found) {
		return { ok: false, reason: "no-provider", message: "没有 pi-peer-agent provider（本包没装或已注销）" };
	}
	if (found.version !== SPAWN_API_VERSION) {
		return {
			ok: false,
			reason: `version-mismatch:${String(found.version)}:${SPAWN_API_VERSION}`,
			message: `pi-peer-agent provider 版本不认识（provider v${String(found.version)}，本包只认 v${SPAWN_API_VERSION}）：升级两侧其一`,
		};
	}
	return { ok: true, provider: found };
}

/**
 * 兼容封装：只返回 provider（没装/版本不认都是 `undefined`，调用方退化成自己的路径）。
 * 需要区分原因用 `resolveSpawnProvider()`。
 * @param {Record<symbol, unknown>} [target]
 * @returns {ReturnType<typeof createSpawnProvider>|undefined}
 */
export function lookupSpawnProvider(target = globalThis) {
	const found = resolveSpawnProvider(target);
	return found.ok ? found.provider : undefined;
}

export { kickoffText, allowWorkspace, exitCodeForReason } from "./policy.mjs";
