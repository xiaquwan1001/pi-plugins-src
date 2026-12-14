/**
 * peer-notice.mjs —— 「同一个 cwd 又有平级会话起来了」这件事的轻量通报（纯 Node，零宿主 import）。
 *
 * 需求（2026-12-14）：先起的会话要知道后来者加入了，通报只要两样事实 —— **加入时间 + 进程 pid**；
 * 走 pi 的原生**自定义消息**通道（`pi.sendMessage({customType})`），不走 `pi.sendUserMessage`
 * —— 后者等同于「用户敲了一句话」，会起一轮、会被别的插件的 input 钩子/命令派发看到，语义也变成
 * 「用户在要求我做事」。自定义消息不触发新一轮、不发 input 事件：忙时排到下一个窗口，空闲时留着，
 * 等下一次真正的用户输入一起进上下文。
 *
 * 两条发现路径（都汇到同一份 `knownPids` 去重，按 pid 认人）：
 *   1. **点名件**：本会话拉起的平级会话由写方直接往 `<stateRoot>/peer-notices/<目标 pid>/` 落一件
 *      （`spawn()` 已经有 hub 回的 pid 与时间，比等名册刷新快，也不依赖名册里有没有它）；
 *   2. **名册扫描**：`mailboxRoot()/presence/*.json`（pi-mailbox 的心跳名册，只读，口径同
 *      `state.mjs:listLivePresence()`）里同 cwd 的新条目 —— 覆盖「人手开的第二个 TUI」这种没人点名的场景。
 *
 * 基线策略：会话第一次 tick 只把当时的同 cwd 条目记成已知（**不通报**），否则每个会话一开就要
 * 把「早就存在的邻居」全报一遍；只有基线之后出现的 pid 才算「后来者」。
 *
 * 本文件不写名册（名册唯一写者是 pi-mailbox），只写自己的点名件目录。
 */
import fs from "node:fs";
import path from "node:path";

import { readJson, writeJsonAtomic } from "pi-plugin-kit";

import { listLivePresence, peersInCwd, stateRoot } from "./state.mjs";

/** 自定义消息的 `customType`（TUI 上按它分组/渲染；别的插件按它忽略）。 */
export const PEER_NOTICE_CUSTOM_TYPE = "pi-peer-agent:peer";

/** 点名件的存活窗口：超过它的件当陈旧件清掉（写方/读方时钟漂移、进程重启后 pid 复用都不该补报）。 */
export const PEER_NOTICE_MAX_AGE_MS = 10 * 60 * 1000;

/** 扫描间隔缺省值（presence 心跳是 15 s，5 s 足够快且成本可忽略：一个目录 readdir + 十几个小 JSON）。 */
export const PEER_POLL_DEFAULT_MS = 5_000;

/** 间隔下限/上限（坏 env 一律回落默认，不 fail-open 到「每秒扫一次」）。 */
export const PEER_POLL_MIN_MS = 500;
export const PEER_POLL_MAX_MS = 60_000;

/**
 * 开关：`PI_SESSION_SPAWN_PEER_NOTICE=off|0|false` 关掉（写方与读方都关，缺省开）。
 * @param {Record<string,string|undefined>} [env]
 * @returns {boolean}
 */
export function peerNoticeEnabled(env = process.env) {
	const raw = typeof env?.PI_SESSION_SPAWN_PEER_NOTICE === "string" ? env.PI_SESSION_SPAWN_PEER_NOTICE.trim().toLowerCase() : "";
	return !(raw === "off" || raw === "0" || raw === "false");
}

/**
 * 扫描间隔（`PI_SESSION_SPAWN_PEER_POLL_MS`，缺省 5 s；越界/坏值回落缺省）。
 * @param {Record<string,string|undefined>} [env]
 * @returns {number}
 */
export function peerPollMs(env = process.env) {
	const raw = typeof env?.PI_SESSION_SPAWN_PEER_POLL_MS === "string" ? env.PI_SESSION_SPAWN_PEER_POLL_MS.trim() : "";
	if (!raw) return PEER_POLL_DEFAULT_MS;
	const value = Number(raw);
	if (!Number.isFinite(value) || !Number.isInteger(value) || value < PEER_POLL_MIN_MS || value > PEER_POLL_MAX_MS) {
		return PEER_POLL_DEFAULT_MS;
	}
	return value;
}

/**
 * 点名件根：`<agentDir>/state/session-spawn/peer-notices`。
 * @param {Record<string,string|undefined>} [env]
 * @returns {string}
 */
export function peerNoticeRoot(env = process.env) {
	return path.join(stateRoot(env), "peer-notices");
}

/**
 * 某个目标的点名件目录（`<root>/<pid>`）；pid 不合法返回 `""`（调用方据此不写）。
 * @param {number} targetPid
 * @param {Record<string,string|undefined>} [env]
 * @returns {string}
 */
export function peerNoticeDir(targetPid, env = process.env) {
	const pid = Number(targetPid);
	if (!Number.isInteger(pid) || pid <= 0) return "";
	return path.join(peerNoticeRoot(env), String(pid));
}

/**
 * 通报正文 —— **只有两样事实**（用户口径：后来者的加入时间 + 进程 pid）。
 * 前缀 `【pi:peer-agent:peer】` 是本机插件的来源标签约定，别删（读侧/排障靠它）。
 * @param {{pid:number, joinedAt:string}} notice
 * @returns {string}
 */
export function peerNoticeText(notice) {
	return `【pi:peer-agent:peer】 peer joined ${notice.joinedAt} pid ${notice.pid}`;
}

/**
 * 写一件点名件（原子写；目录自动建）。`pid`/`joinedAt` 不合法 ⇒ 不写，返回 `false`。
 *
 * 只带两样事实 + 排障用的 `cwd`/`sessionId`：读侧渲染只用 `pid`/`joinedAt`，
 * 其余字段是给 `--peer-notices` 之类的排障面，不进消息正文。
 *
 * @param {{targetPid:number, pid:number, joinedAt:string, sessionId?:string, cwd?:string}} notice
 * @param {{env?:Record<string,string|undefined>, now?:number}} [opts]
 * @returns {boolean}
 */
export function writePeerNotice(notice, opts = {}) {
	const env = opts.env ?? process.env;
	if (!peerNoticeEnabled(env)) return false;
	const dir = peerNoticeDir(notice?.targetPid, env);
	if (!dir) return false;
	const pid = Number(notice?.pid);
	const joinedAt = typeof notice?.joinedAt === "string" ? notice.joinedAt : "";
	if (!Number.isInteger(pid) || pid <= 0) return false;
	if (!joinedAt || !Number.isFinite(Date.parse(joinedAt))) return false;
	const now = typeof opts.now === "number" ? opts.now : Date.now();
	const file = path.join(dir, `${now}-${pid}-${Math.random().toString(36).slice(2, 8)}.json`);
	/** @type {Record<string, unknown>} */
	const payload = { v: 1, targetPid: Number(notice.targetPid), pid, joinedAt, writtenAt: new Date(now).toISOString() };
	if (typeof notice.sessionId === "string" && notice.sessionId) payload.sessionId = notice.sessionId;
	if (typeof notice.cwd === "string" && notice.cwd) payload.cwd = notice.cwd;
	return writeJsonAtomic(file, payload, { mode: 0o644 });
}

/**
 * 读走本进程的点名件（读完即删：`*.json` 逐个 `unlink`，坏件/陈旧件也删）。
 *
 * 删而不是改后缀：点名件是「一次性通报」，留在盘上只会让下次启动补报一遍。
 * 读方一律 fail-open：目录不存在/读失败返回 `[]`，通报坏了不影响会话。
 *
 * @param {number} targetPid
 * @param {{env?:Record<string,string|undefined>, now?:number, maxAgeMs?:number}} [opts]
 * @returns {Array<{pid:number, joinedAt:string, sessionId?:string, cwd?:string}>}
 */
export function consumePeerNotices(targetPid, opts = {}) {
	const env = opts.env ?? process.env;
	const dir = peerNoticeDir(targetPid, env);
	if (!dir) return [];
	const now = typeof opts.now === "number" ? opts.now : Date.now();
	const maxAge = typeof opts.maxAgeMs === "number" ? opts.maxAgeMs : PEER_NOTICE_MAX_AGE_MS;
	let names;
	try {
		names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
	const out = [];
	for (const name of names) {
		const file = path.join(dir, name);
		const entry = readJson(file);
		const pid = Number(entry?.pid);
		const joinedAt = typeof entry?.joinedAt === "string" ? entry.joinedAt : "";
		const joinedMs = Date.parse(joinedAt);
		const fresh = Number.isInteger(pid) && pid > 0 && Number.isFinite(joinedMs) && now - joinedMs <= maxAge;
		try {
			fs.rmSync(file, { force: true });
		} catch {
			/* 删不掉就留到下次（重复通报由读侧 knownPids 去重，不会吵） */
		}
		if (!fresh) continue;
		/** @type {{pid:number, joinedAt:string, sessionId?:string, cwd?:string}} */
		const notice = { pid, joinedAt };
		if (typeof entry.sessionId === "string" && entry.sessionId) notice.sessionId = entry.sessionId;
		if (typeof entry.cwd === "string" && entry.cwd) notice.cwd = entry.cwd;
		out.push(notice);
	}
	out.sort((a, b) => Date.parse(a.joinedAt) - Date.parse(b.joinedAt));
	return out;
}

/**
 * 名册条目上的「加入时间」：`startedAt`（pi-mailbox 每次会话启动写一次）为准，
 * 老名册没有它就退回心跳时间 —— 宁可时间粗一点，也不要让读侧因为缺字段漏报。
 * @param {Record<string, any>} entry
 * @param {number} now
 * @returns {string}
 */
export function joinedAtOf(entry, now = Date.now()) {
	for (const raw of [entry?.startedAt, entry?.heartbeatAt]) {
		if (typeof raw === "string" && Number.isFinite(Date.parse(raw))) return raw;
	}
	return new Date(now).toISOString();
}

/**
 * 创建一个会话内的「后来者通报」观察器（宿主适配只做装配，逻辑全在这里，便于单测）。
 *
 * 交付面只有 `pi.sendMessage({customType, display:true})`，按对端忙闲分两档：
 *   - **空闲**：不传 `deliverAs`（默认 `steer`）⇒ 消息**当场落进会话/当场显示**，但**不带 `triggerTurn`**，
 *     所以不主动起一轮（那会替你烧 token、打断人）。下一轮 LLM 调用自然带着它。
 *   - **忙**：`deliverAs:"nextTurn"` ⇒ 排在**下一次真实用户输入**，不插进当前这轮的工具链
 *     （不许拿一条「有人来了」去改别人正在做的事）。
 *   - 两种情况都**不用** `sendUserMessage`：那是「用户说的话」，会起一轮、会被 input 钩子/命令派发看到，
 *     语义也变成「用户在要求我做事」。
 *
 * @param {{
 *   sendMessage: (message: Record<string, any>, options?: Record<string, any>) => unknown,
 *   cwd: string, env?: Record<string,string|undefined>, pid?: number,
 *   now?: () => number, presence?: (opts: {env: any, now: number}) => Array<Record<string, any>>,
 *   isIdle?: () => boolean,
 * }} host
 * @returns {{tick:()=>number, start:()=>void, stop:()=>void, known:()=>number[], baselined:()=>boolean}}
 */
export function createPeerWatcher(host) {
	const env = host.env ?? process.env;
	const selfPid = Number.isInteger(host.pid) && host.pid > 0 ? host.pid : process.pid;
	const now = typeof host.now === "function" ? host.now : () => Date.now();
	const presenceOf = typeof host.presence === "function" ? host.presence : (opts) => listLivePresence(opts);
	const cwdReal = typeof host.cwd === "string" ? host.cwd : "";
	const isIdle = typeof host.isIdle === "function" ? host.isIdle : () => true;
	const knownPids = new Set();
	let baselined = false;
	let timer;

	/** @param {{pid:number, joinedAt:string}} notice */
	function deliver(notice) {
		try {
			host.sendMessage(
				{
					customType: PEER_NOTICE_CUSTOM_TYPE,
					content: peerNoticeText(notice),
					display: true,
					details: { pid: notice.pid, joinedAt: notice.joinedAt },
				},
				// 空闲：当场落进会话（不带 triggerTurn ⇒ 不起一轮）；忙：排队等下一条真实用户输入。
				isIdle() ? {} : { deliverAs: "nextTurn" },
			);
			return true;
		} catch {
			return false; // 交付失败不记账：下一 tick 还能再看到同一件（点名件已删，名册仍在）
		}
	}

	/**
	 * 一次扫描：先建立基线（只记不报），之后「新 pid」才通报。
	 * 返回本 tick 通报了几条（单测/排障用；正常路径不看它）。
	 * @returns {number}
	 */
	function tick() {
		if (!peerNoticeEnabled(env)) return 0;
		const nowMs = now();
		let sent = 0;
		const announce = (pid, joinedAt) => {
			if (!Number.isInteger(pid) || pid <= 0 || pid === selfPid) return false;
			if (knownPids.has(pid)) return false;
			knownPids.add(pid);
			if (!deliver({ pid, joinedAt })) return false;
			sent += 1;
			return true;
		};

		// 基线：第一次 tick 只把「现在已经同 cwd 的邻居」记成已知。
		if (!baselined) {
			baselined = true;
			let peers = [];
			try {
				peers = peersInCwd(presenceOf({ env, now: nowMs }), cwdReal);
			} catch {
				peers = [];
			}
			for (const entry of peers) {
				const pid = Number(entry.pid);
				if (Number.isInteger(pid) && pid > 0) knownPids.add(pid);
			}
			return 0;
		}

		// 路径 1：点名件（写方直接给了后来者的 pid + 时间）。
		for (const notice of consumePeerNotices(selfPid, { env, now: nowMs })) {
			announce(Number(notice.pid), notice.joinedAt);
		}

		// 路径 2：名册里同 cwd 的新条目（人手开的会话走这条）。
		let peers = [];
		try {
			peers = peersInCwd(presenceOf({ env, now: nowMs }), cwdReal);
		} catch {
			peers = [];
		}
		for (const entry of peers) {
			announce(Number(entry.pid), joinedAtOf(entry, nowMs));
		}
		return sent;
	}

	return {
		tick,
		start() {
			this.stop();
			tick(); // 基线要立刻做：拖一个间隔再做，会把「这期间新起的」错算成基线
			if (!peerNoticeEnabled(env)) return;
			timer = setInterval(() => {
				try {
					tick();
				} catch {
					/* 通报坏了不影响会话 */
				}
			}, peerPollMs(env));
			timer?.unref?.();
		},
		stop() {
			if (timer) clearInterval(timer);
			timer = undefined;
		},
		known: () => [...knownPids],
		baselined: () => baselined,
	};
}
