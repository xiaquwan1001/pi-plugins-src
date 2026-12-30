/**
 * `index.mjs` 的类型声明（手写；改签名时与实现一起改）。
 * 出口 `pi-notify-core` 是纯 Node 面（仅依赖 pi-plugin-kit），从 `node_modules` 里可被直接 import。
 */

/** 本库对外接口版本。 */
export const NOTIFY_CORE_API_VERSION: number;

/** 策略动作词表。 */
export const NOTIFY_ACTIONS: readonly string[];

/**
 * 出口结果状态词表。当前 dispatch 实际产生 sent/queued/failed/rejected/dropped；
 * spawned/woken 为 plan 动作（spawn/wake）预留的语义词（API v1 保留）。
 */
export const NOTIFY_STATUSES: readonly string[];

/** 原因词表。 */
export const NOTIFY_REASONS: readonly string[];

export type NotifyTarget =
	| { sessionId: string }
	| { label: string }
	| { pid: number }
	| { cwd: string };

export type NotifyDeliverAs = "steer" | "followUp";

export type NotifyPolicy = {
	queueIfOffline: boolean;
	spawnIfMissing: boolean;
	wake: boolean;
	includeSelf: boolean;
	pin: boolean;
	includeBoot: boolean;
};

export type NotificationEvent = {
	id?: string;
	source: string;
	kind: string;
	text: string;
	from?: string;
	target: NotifyTarget;
	deliverAs: NotifyDeliverAs;
	expiresAt?: string;
	policy: NotifyPolicy;
	spawn?: { goal?: string; allow?: boolean; bin?: string };
	attachments?: string[];
	meta?: Record<string, unknown>;
};

export type NormalizeNotificationResult =
	| { ok: true; event: NotificationEvent }
	| { ok: false; reason: "invalid"; error: string };

export type PresenceEntry = {
	pid: number;
	sessionId?: string;
	labels?: string[];
	cwd?: string;
	boot?: boolean;
};

export type PlanContext = {
	presence?: PresenceEntry[];
	self?: { pid?: number; sessionId?: string } | null;
	deliveredIds?: Set<string> | string[];
	now?: number;
};

export type ResolvedTarget = {
	pid: number | null;
	sessionId: string | null;
	cwd: string | null;
	labels: string[];
};

export type NotifyAudit = {
	source: string | null;
	kind: string;
	eventId: string | null;
	action: string | null;
	status?: string | null;
	reason: string | null;
	targetKind: string | null;
	targetValue: string | number | null;
};

export type NotificationPlan = {
	action: string;
	reason: string;
	target?: ResolvedTarget | { sessionId: string } | { cwd: string };
	policy: NotifyPolicy;
	event: NotificationEvent;
	audit: NotifyAudit;
};

export function normalizeNotificationEvent(input: unknown): NormalizeNotificationResult;

export function notificationTag(source: string, kind?: string): string;

export function tagNotificationText(text: string, source: string, kind?: string): string;

export function planNotification(event: NotificationEvent, ctx?: PlanContext): NotificationPlan;

export function buildMailboxSendArgs(
	event: NotificationEvent,
	planOrContext?: { action?: string; policy?: Partial<NotifyPolicy> } | NotificationPlan,
): string[];

export type QueuedReceipt = {
	queued: true;
	offline: true;
	queuedId?: string;
	queuedSessionId?: string;
	queuedFile?: string;
};

export function buildReuseDeliveryEvent(
	input: Record<string, unknown>,
): { ok: true; event: NotificationEvent } | { ok: false; reason: "mailbox_failed"; error: string };

export function planReuseDelivery(event: NotificationEvent): NotificationPlan;

export function buildReuseDeliveryArgs(
	event: NotificationEvent,
	planOrContext?: { action?: string; policy?: Partial<NotifyPolicy> } | NotificationPlan,
): string[];

export function parseMailboxQueuedReceipt(stdout: unknown): QueuedReceipt | null;

export type RunMailboxResult = {
	ok: boolean;
	stdout: string;
	stderr: string;
	exitCode?: number | null;
	reason?: string;
	message?: string;
};

export type RunMailboxDeps = {
	env?: Record<string, string | undefined>;
	bin?: string;
	timeoutMs?: number;
	killSignal?: string;
	runFn?: (bin: string, args: string[]) => {
		status?: number | null;
		stdout?: string;
		stderr?: string;
		error?: { code?: string };
		signal?: string | null;
	} | undefined;
};

export function runMailboxSend(args: string[], deps?: RunMailboxDeps): RunMailboxResult;

export type DispatchTarget = {
	kind: "session" | "label" | "pid" | "cwd";
	value: string | number;
};

export type DispatchResult =
	| {
			ok: true;
			status: "sent" | "queued";
			id: string | null;
			target?: DispatchTarget;
			text: string;
			args: string[];
			queued?: boolean;
			offline?: boolean;
			queuedId?: string;
			queuedSessionId?: string;
			queuedFile?: string;
			stdout: string;
			stderr: string;
	  }
	| {
			ok: false;
			status: "failed";
			id: string | null;
			target?: DispatchTarget;
			text: string;
			args: string[];
			reason?: string;
			exitCode?: number | null;
			message?: string;
			stdout: string;
			stderr: string;
	  }
	| {
			ok: false;
			status: "rejected" | "dropped";
			reason: string;
			/** normalize 失败时仅在输入带合法 id 字符串才返回；其余可缺省。 */
			id?: string | null;
			target?: DispatchTarget;
			error?: string;
	  };

export type DispatchDeps = RunMailboxDeps & {
	plan?: NotificationPlan;
	ctx?: PlanContext;
	allowQueueReceipt?: boolean;
};

export function dispatchMailboxNotification(input: unknown, deps?: DispatchDeps): DispatchResult;

export function dispatchCompletionNotification(input: {
	source: "pi-peer-agent" | "taskboard";
	id: string;
	target: { sessionId: string } | { label: string };
	goal?: string | null;
	status: "done" | "failed" | "blocking" | "cancelled";
	sessionId?: string | null;
	taskId?: string;
}, deps?: RunMailboxDeps): DispatchResult;

export function buildNotificationAudit(event: NotificationEvent, result: NotificationPlan | DispatchResult): NotifyAudit;
