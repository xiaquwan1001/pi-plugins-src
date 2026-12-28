/**
 * pi-session-registry —— `pi-session-registry/lib` 出口：名册契约转出 + pi 会话语义的 peer 判据。
 *
 * 纯名册契约（根/路径、字段与版本、心跳、pid/procStart 判活、labels、GC 判据、原子写、读面）已抽到
 * 零 runtime 依赖的 `pi-presence-contract`（2026-12-27 公共层边界裁定第 1 项）；本文件只保留
 * pi 会话语义的 peer 判据（子代理 run 归档、后代进程、同 cwd、可复用会话），并把契约面按既有导出名
 * 原样转出，保持 `pi-session-registry/lib` 的兼容导入路径。仅依赖零 runtime 依赖的 pi-plugin-kit（`canonPath`）。
 */
import fs from "node:fs";
import path from "node:path";

import { canonPath as kitCanonPath } from "pi-plugin-kit";

export {
	collectPresenceGarbage,
	DEAD_PRESENCE_AGE_MS,
	DEFAULT_HEARTBEAT_MS,
	DEFAULT_STALE_MS,
	listLivePresence,
	listPresence,
	pidAlive,
	PRESENCE_CONTRACT_VERSION,
	PRESENCE_GC_INTERVAL_MS,
	PRESENCE_REQUIRED,
	presenceDir,
	readPresence,
	readProcStart,
	registryRoot,
	resolveLabels,
	writePresenceFile,
} from "pi-presence-contract";

/** 名册库对外接口版本（规范名 `<面>_API_VERSION`）。破坏性变更必须抬这个常量。 */
export const REGISTRY_API_VERSION = 1;

/**
 * 把一个 cwd 归一成 realpath（薄委托 kit `canonPath`，保留既有导出名；不存在/读不到则 `path.resolve`）。
 * @param {string} p
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function canonPath(p, env = process.env) {
	return kitCanonPath(p, env);
}

/**
 * 这份 presence 的 sessionFile 是不是子代理 run 归档（不是平级会话）。
 * 形如 `…/subagent-artifacts/<runId>/run-0/session.jsonl` 或 `…/<runId>/run-<n>/session.jsonl`。
 * @param {unknown} file
 * @returns {boolean}
 */
export function isSubagentRunSessionFile(file) {
	const text = typeof file === "string" ? file : "";
	if (!text) return false;
	return text.split(path.sep).some((part) => part === "subagent-artifacts" || /^run-\d+$/.test(part));
}

/**
 * `pid` 是不是 `ancestorPid` 的后代（Linux `/proc/<pid>/stat` 的 ppid 链，最多爬 `depth` 层）。
 * 读不到 `/proc` / 非 Linux / 爬不到顶一律 false（不猜）。
 * @param {number} pid
 * @param {number} ancestorPid
 * @param {number} [depth]
 * @returns {boolean}
 */
export function isDescendantProcess(pid, ancestorPid, depth = 16) {
	let current = Number(pid);
	const target = Number(ancestorPid);
	if (!Number.isInteger(current) || current <= 0) return false;
	if (!Number.isInteger(target) || target <= 0) return false;
	if (current === target) return false;
	for (let hop = 0; hop < depth; hop += 1) {
		let stat;
		try {
			stat = fs.readFileSync(`/proc/${current}/stat`, "utf8");
		} catch {
			return false;
		}
		// comm 可能带空格/括号：ppid 是最后一个 `)` 之后的第 2 个字段。
		const close = stat.lastIndexOf(")");
		if (close < 0) return false;
		const fields = stat.slice(close + 1).trim().split(/\s+/);
		const ppid = Number(fields[1]);
		if (!Number.isInteger(ppid) || ppid <= 0) return false;
		if (ppid === target) return true;
		if (ppid === current || ppid === 1) return false;
		current = ppid;
	}
	return false;
}

/**
 * 只留真·平级会话的 presence 条目：排除自己、自己拉起的后代进程、子代理 run 归档。
 * @param {Array<Record<string, any>>} entries
 * @param {{ selfPid?: number, excludeDescendants?: boolean }} [opts]
 * @returns {Array<Record<string, any>>}
 */
export function peerSessionPresence(entries, opts = {}) {
	const selfPid = Number(opts.selfPid ?? process.pid);
	const excludeDescendants = opts.excludeDescendants !== false;
	return (Array.isArray(entries) ? entries : []).filter((entry) => {
		const pid = Number(entry?.pid);
		if (!Number.isInteger(pid) || pid <= 0) return false;
		if (pid === selfPid) return false;
		if (isSubagentRunSessionFile(entry?.sessionFile)) return false;
		if (excludeDescendants && isDescendantProcess(pid, selfPid)) return false;
		return true;
	});
}

/**
 * 同一 cwd 里活着的 presence 条目（按 realpath 精确匹配，不做前缀匹配）。
 * @param {Array<Record<string, any>>} entries
 * @param {string} cwdReal
 * @returns {Array<Record<string, any>>}
 */
export function peersInCwd(entries, cwdReal) {
	if (!cwdReal) return [];
	return entries.filter((entry) => canonPath(entry.cwd) === cwdReal);
}

/**
 * 选第一个可复用的空闲平级会话（唯一判据面；pi-peer-agent / pi-taskboard 只薄包装调用）。
 *
 * 逐条判据（两消费方合并后的一致口径，弱化/删除任何一条都算行为变更）：
 *   - `self === true`（本会话自己）、`busy !== false`（严格空闲才复用）、`boot === true` / `bootSession` 非空
 *     （自动化托管会话不是 worker）、非法 pid（非正整数）；
 *   - `sessionId` trim 后为空（投递用 `--session-id` 钉实例）、`excludeSessionIds` 命中；
 *   - `sessionFile` 是子代理 run 归档（`isSubagentRunSessionFile`）；
 *   - 给了 `opts.cwd` 时按 realpath 精确匹配（不给则不按 cwd 过滤，由调用方先筛好）。
 *
 * 返回统一形状 `{ pid, sessionId, cwd, labels }`（`labels` 总是数组）；没有命中返回 `null`。
 *
 * @param {Array<Record<string, any>>} peers
 * @param {{ cwd?: string, excludeSessionIds?: Iterable<string>, env?: Record<string, string | undefined> }} [opts]
 * @returns {{ pid: number, sessionId: string, cwd: string, labels: string[] } | null}
 */
export function pickReusablePeer(peers, opts = {}) {
	const env = opts.env ?? process.env;
	const cwdReal = typeof opts.cwd === "string" && opts.cwd.trim() ? canonPath(opts.cwd, env) : "";
	const exclude =
		opts.excludeSessionIds instanceof Set
			? opts.excludeSessionIds
			: new Set(Array.isArray(opts.excludeSessionIds) ? opts.excludeSessionIds : []);
	for (const peer of Array.isArray(peers) ? peers : []) {
		if (!peer || typeof peer !== "object" || Array.isArray(peer)) continue;
		if (peer.self === true) continue;
		if (peer.busy !== false) continue;
		if (peer.boot === true) continue;
		if (typeof peer.bootSession === "string" && peer.bootSession.trim() !== "") continue;
		const pid = Number(peer.pid);
		if (!Number.isInteger(pid) || pid <= 0) continue;
		if (isSubagentRunSessionFile(peer.sessionFile)) continue;
		const sessionId = typeof peer.sessionId === "string" ? peer.sessionId.trim() : "";
		if (!sessionId) continue;
		if (exclude.has(sessionId)) continue;
		if (cwdReal && canonPath(peer.cwd, env) !== cwdReal) continue;
		return {
			pid,
			sessionId,
			cwd: String(peer.cwd ?? ""),
			labels: Array.isArray(peer.labels) ? peer.labels.map((label) => String(label)) : [],
		};
	}
	return null;
}

