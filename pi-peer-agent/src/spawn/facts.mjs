/**
 * spawn/facts.mjs —— 输入归一 + 事实采集（全是只读）；`evaluateSpawn()` 只做纯判定。
 */
import fs from "node:fs";

import { canonPath, expandHome, readJson } from "pi-plugin-kit";

import { clampGoal, nextDepth, thresholds } from "../env.mjs";
import { UNATTENDED_SOURCES, parseAllowDocument, sourceAllowed } from "../policy.mjs";
import {
	countSpawnsThisHour,
	listLivePresence,
	peerSessionPresence,
	peersInCwd,
	pickReusablePeer,
	readLedger,
} from "../state.mjs";

/**
 * 输入归一 + 事实采集（全是只读）。判定链要的事实都在这里算好，`evaluateSpawn()` 只做纯判定。
 * @param {Record<string, any>} input
 * @param {Record<string, any>} deps
 * @returns {Record<string, any>}
 */
export function gatherFacts(input, deps) {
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
		parentCwd: canonPath(input.parentCwd, env),
		parentGoal,
		from,
		allowed,
		records,
		peers,
		livePeer,
		spawnsThisHour,
	};
}
