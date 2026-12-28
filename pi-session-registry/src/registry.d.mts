/**
 * `src/registry.mjs` 的类型声明（手写；改签名时与实现一起改）。
 * 出口 `pi-session-registry/lib` 是纯 Node 面；名册契约的类型/值转出自 `pi-presence-contract`，这里补 peer 判据类型。
 */

/** 名册库接口版本。 */
export const REGISTRY_API_VERSION: number;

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

export type { PresenceEntry, ResolvedLabels } from "pi-presence-contract";

/** `~`/相对路径归一成 realpath；失败退回 `path.resolve`（薄委托 kit `canonPath`）。 */
export function canonPath(p: string, env?: Record<string, string | undefined>): string;

/** 只留同 cwd（realpath 精确匹配）的条目。 */
export function peersInCwd(entries: Array<Record<string, any>>, cwdReal: string): Array<Record<string, any>>;

/** `pickReusablePeer()` 的返回形状。 */
export type ReusablePeer = {
	pid: number;
	sessionId: string;
	cwd: string;
	labels: string[];
};

/** 选第一个可复用的空闲平级会话（唯一判据面）；没有命中返回 `null`。 */
export function pickReusablePeer(
	peers: Array<Record<string, any>>,
	opts?: {
		cwd?: string;
		excludeSessionIds?: Set<string> | string[];
		env?: Record<string, string | undefined>;
	},
): ReusablePeer | null;

/** 这份 sessionFile 是否是子代理 run 归档（不是平级会话）。 */
export function isSubagentRunSessionFile(file: unknown): boolean;

/** `pid` 是否是 `ancestorPid` 的后代（/proc ppid 链）。 */
export function isDescendantProcess(pid: number, ancestorPid: number, depth?: number): boolean;

/** 只留真·平级会话的 presence 条目（排除自己/后代进程/子代理归档）。 */
export function peerSessionPresence(
	entries: Array<Record<string, any>>,
	opts?: { selfPid?: number; excludeDescendants?: boolean },
): Array<Record<string, any>>;
