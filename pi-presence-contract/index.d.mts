/**
 * `index.mjs` 的类型声明（手写；改签名时与实现一起改）。
 * 本包是零依赖的在线名册（presence）契约库，可被纯 Node 与插件同时 import。
 */

/** 名册契约库接口版本。 */
export const PRESENCE_API_VERSION: number;

/** 名册条目必填字段集。 */
export const PRESENCE_REQUIRED: readonly ["pid", "cwd", "heartbeatAt"];

/** presence 字段契约版本。 */
export const PRESENCE_CONTRACT_VERSION: number;

/** 心跳间隔（毫秒）。 */
export const DEFAULT_HEARTBEAT_MS: number;

/** 心跳过期默认窗口（毫秒）。 */
export const DEFAULT_STALE_MS: number;

/** 死 pid 名册文件宽限期（毫秒）。 */
export const DEAD_PRESENCE_AGE_MS: number;

/** 名册清扫节流间隔（毫秒）。 */
export const PRESENCE_GC_INTERVAL_MS: number;

/** 名册条目（契约字段 + 写方自定义字段；未知字段一律忽略）。 */
export type PresenceEntry = {
	pid?: number;
	cwd?: string;
	heartbeatAt?: string;
	sessionId?: string | null;
	sessionFile?: string | null;
	name?: string | null;
	mode?: "tui" | "rpc";
	boot?: boolean;
	bootSession?: string | null;
	tmux?: boolean;
	busy?: boolean;
	startedAt?: string;
	contractVersion?: number;
	labels?: string[] | null;
	labelSource?: "env" | "file" | "none";
	procStart?: string;
	token?: string;
	[key: string]: unknown;
};

/** `resolveLabels()` 的结果：来源、保留标签、被丢弃条目、是否截断。 */
export type ResolvedLabels = {
	labels: string[];
	source: "env" | "file" | "none";
	dropped: string[];
	truncated: boolean;
};

/** `~` / `~/x` 展开成 `<home>/x`；其余原样返回。 */
export function expandHome(
	p: unknown,
	env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): unknown;

/** 名册根：`PI_MAILBOX_DIR` > `~/.pi/agent/mailbox`。 */
export function registryRoot(env?: NodeJS.ProcessEnv | Record<string, string | undefined>): string;

/** `<root>/presence`。 */
export function presenceDir(root?: string): string;

/** `<root>/presence/<pid>.json` 的完整路径。 */
export function presenceFile(pid: number, root?: string): string;

/** pid 是否活着（EPERM 也算活）；给了 `start` 时还要求 `/proc/<pid>/stat` starttime 一致。 */
export function pidAlive(pid: number, start?: string): boolean;

/** `/proc/<pid>/stat` 第 22 字段（进程 starttime）；非 Linux / 读不到返回 undefined。 */
export function readProcStart(pid?: number): string | undefined;

/** 读 `<root>/presence/<pid>.json`；没有/坏件返回 null（fail-open）。 */
export function readPresence(pid: number, root?: string): PresenceEntry | null;

/** 列在线名册：pid+cwd 齐、心跳未过期（默认 90s）；坏件跳过。 */
export function listPresence(
	dir: string,
	opts?: { staleMs?: number; now?: number },
): PresenceEntry[];

/** 列活着的在线名册：必填字段齐 + 心跳未过期 + pidAlive + 有 procStart 时与现读一致。 */
export function listLivePresence(opts?: {
	env?: Record<string, string | undefined>;
	root?: string;
	now?: number;
	staleMs?: number;
}): PresenceEntry[];

/** 原子写名册条目（mode 0644）；返回落盘路径。 */
export function writePresenceFile(pid: number, payload: Record<string, unknown>, root?: string): string;

/** 解析可寻址标签：env 覆盖 `<cwd>/.pi/mailbox-target`；非法逐条丢弃；返回来源/丢弃/截断。 */
export function resolveLabels(
	cwd: string,
	env?: Record<string, string | undefined>,
): ResolvedLabels;

/** 名册卫生：清理死 pid 且过宽限期的文件，返回删除的 pid 与检查数。 */
export function collectPresenceGarbage(
	dir?: string,
	now?: number,
	isAlive?: (pid: number) => boolean,
	ownPid?: number,
): { removed: number[]; inspected: number };
