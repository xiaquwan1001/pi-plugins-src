export const CHECKPOINT_STATUSES: readonly ["pending", "doing", "done", "failed", "unverified"];
export const CHECKPOINT_OPTIONAL_FIELDS: readonly ["evidence", "commit", "verifiedBy", "at"];
export type CheckpointStatus = (typeof CHECKPOINT_STATUSES)[number];

export type NextMarkerCheckpoint = {
	id: string;
	title: string;
	status: CheckpointStatus;
} & Partial<Record<(typeof CHECKPOINT_OPTIONAL_FIELDS)[number], string>>;

export interface NextMarkerExtras {
	taskId?: string;
	/** 有限数，不限于正整数。 */
	attempt?: number;
	stage?: string;
	/** 只在传入数组时出现，包括显式空数组。 */
	checkpoints?: NextMarkerCheckpoint[];
}

/** 磁盘 v1 九键冻结；增量字段不升版本。 */
export interface NextMarker extends NextMarkerExtras {
	version: 1;
	/** 写入时刻（ISO）；watcher 据此判断 24 h TTL。 */
	at: string;
	pid: number;
	/** /proc/<pid>/stat starttime，读不到写空串，供 watcher 排除 pid 复用。 */
	procStart: string;
	sessionId: string;
	cwd: string;
	/** 下一批要做的事，非空。 */
	next: string;
	todo: string;
	human: string;
}

export type NextMarkerBrief = Pick<NextMarker, "next" | "todo" | "human" | "at" | "sessionId"> & NextMarkerExtras;

type CheckpointOptions = { optionalStrings?: "strict" | "trim" };
export function parseCheckpoint(item: unknown, options?: CheckpointOptions):
	| { checkpoint: NextMarkerCheckpoint }
	| { invalid: "object" | keyof NextMarkerCheckpoint };
export function parseMarkerExtras(record: object, options?: CheckpointOptions): NextMarkerExtras;
export function projectNextMarker(record: object): NextMarkerBrief;
