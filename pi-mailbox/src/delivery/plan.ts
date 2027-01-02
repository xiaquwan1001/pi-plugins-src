/**
 * 投递决策（纯函数，无盘/进程副作用）：类型、常量与 `planDelivery()` / `resolveDeliverAs()` / `isExpired()` /
 * 收件实例判据 / 幂等键纯 helper。副作用侧（台账与 `drainInbox()`）在 `drain.ts`。
 */
import { deliverAsOf, sha256Hex } from "pi-plugin-kit";

import { isCompletion, messageIdOf } from "./completion.mjs";
export { isCompletion, messageIdOf };

/** 一条附件路径引用（契约 §2）：读方校验后把图片变成 `ImageContent`，其余降级为正文里的路径。 */
export type InboxAttachment = {
	/** 绝对路径引用；必须落在允许根内，否则只追加到正文（不读、不报错，记日志）。 */
	path?: string;
	/** 可选；缺省按扩展名猜（.png/.jpg/.jpeg/.gif/.webp/.bmp/.heic）。 */
	mimeType?: string | null;
	/** 可选：给日志/展示用的原文件名，不参与读取。 */
	name?: string | null;
};

export type InboxMessage = {
	text?: string;
	from?: string;
	ts?: string;
	/** 发送方的幂等键（契约 §2，可选，≤128）：同 id 的件读方只投一次（见 `drainInbox()` 的台账）。 */
	id?: string | null;
	expiresAt?: string;
	/** 历史写方的元数据，不参与分组。 */
	cwd?: string | null;
	/** 仅与 from 联合识别旧版 Auto 交接件。 */
	kind?: string | null;
	/** @deprecated 仅兼容历史文件；幂等请用 id。 */
	dedupeKey?: string | null;
	/** 发送方指定的投递时机：`"steer"`（下一个窗口，默认）/ `"followUp"`（等本轮收尾）。 */
	deliverAs?: string | null;
	/** 附件路径引用；缺字段 = 老行为（纯文本，零回归）。 */
	attachments?: InboxAttachment[] | null;
	/** 写方解析出的目标 pid（契约 §2，2026-12-11 L1）：文件落错目录时读方也能看出来。 */
	toPid?: number | null;
	/** 实例钉：写方发件时刻目标名册里的 `sessionId`；`/new` 换实例后旧件不再投给新实例。 */
	toSessionId?: string | null;
	/** 写方用的寻址标签（仅 `--to` / `--to-role` 时写）。 */
	toLabel?: string | null;
};

export type DeliverAs = "steer" | "followUp";

export type InboxItem = { file: string; message: InboxMessage };

export type DeliveryPlan = {
	/** 逐条投递（与你来信时的顺序、原文一致）。 */
	singles: InboxItem[];
	/** 兼容旧返回形状，现恒为 null。 */
	merged: { text: string; files: string[]; deliverAs: DeliverAs; attachments: InboxAttachment[] } | null;
	/** 旧交接件单独留证，不转投其附件。 */
	dropped: { file: string; reason: string; attachments: number }[];
};

/**
 * 这条消息什么时候进上下文（2026-12-05 用户反馈修正）。
 *
 * 旧口径一律 `followUp`：它要等 agent「这一轮所有工具调用跑完、正式收尾」才注入，于是
 * 「后台命令结束」这种通知会排在一整轮长活后面 —— 信箱积压、失去时效性（实测一条 bg-done 通知
 * 等了整轮 40 分钟）。`steer` 是 pi 的默认口径：当前 assistant turn 的工具调用跑完、下一次 LLM
 * 调用之前就注入，即「下一个窗口」；空闲时两者都立即起一轮，没有区别。
 *
 * 完成回调固定插队；普通件优先级：消息自带 `deliverAs` > 环境变量 `PI_MAILBOX_DELIVER` > `"steer"`。
 * 写错的值一律当没写（老写方没有这个字段，不能因为读方升级就吞消息）。
 */
export function resolveDeliverAs(
	message: InboxMessage,
	env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): DeliverAs {
	// 旧 watcher 显式写 followUp，旧任务板可能没写时机；inbox 和离线补投走同一判据。
	return isCompletion(message) ? "steer" : deliverAsOf(message, env);
}

/**
 * 过期判据（纯函数，跨包用例直接断言）：发送方写明 `expiresAt` 且已过就扣下，不自作主张执行。
 * 缺字段/解析不出 = 不过期（老写方没有这个字段，不能因为升级读方就吞消息）；
 * 无时区的历史写法按**本地时间**解释（契约「时间戳」节）。
 */
export function isExpired(message: InboxMessage, now: number = Date.now()): boolean {
	const expiresAt = Date.parse(String(message.expiresAt ?? ""));
	return Number.isFinite(expiresAt) && now > expiresAt;
}

/** --from 可由调用者任意指定；现役 CLI 和 writeMessage 都不写 kind。 */
export function legacyHandoffReason(message: { from?: string | null; kind?: string | null }) {
	return message?.from === "pi-auto" && message.kind === "handoff" ? "legacy-auto-handoff" : undefined;
}

/** 兼容公开计划接口。实际收件时在占用同批 id 前逐件执行同一判据。 */
export function planDelivery(
	items: InboxItem[],
	_env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): DeliveryPlan {
	const singles: InboxItem[] = [];
	const dropped: DeliveryPlan["dropped"] = [];
	for (const item of items) {
		const reason = legacyHandoffReason(item.message);
		if (reason) {
			const { attachments } = item.message;
			dropped.push({ file: item.file, reason, attachments: Array.isArray(attachments) ? attachments.length : 0 });
		} else singles.push(item);
	}
	return { singles, merged: null, dropped };
}

/** 日志里的内容指纹（`delivered.log` / `dropped.log`）。`text` 只存前 200 字符，同文本判等只能靠它。 */
export function sha12(text: string): string {
	return sha256Hex(text).slice(0, 12);
}

/**
 * 收件实例身份（读侧校验用）：本进程 pid + 当前会话实例的 sessionId + 名册里的 labels。
 *
 * 每轮现取，**不许缓存**：`/new` / `fork` / `resume` 之后 ctx 会换实例，缓存的 sessionId 会让旧实例的
 * 身份一直生效（访「同 pid 换实例后旧件照投」那条路）。
 */
export type InstanceIdentity = {
	pid: number;
	sessionId?: string | null;
	labels?: string[] | null;
};

/** `wrongRecipientReason()` 的可能返回值：写进 `logs/dropped.log` 的 `reason`。 */
export const WRONG_RECIPIENT_REASONS = ["wrong-pid", "wrong-instance", "not-for-me"] as const;
export type WrongRecipientReason = (typeof WRONG_RECIPIENT_REASONS)[number];

/**
 * 这条件到底是不是给**本会话实例**的（契约 §2 读方语义 10）。
 *
 * `undefined` = 投（缺字段按旧行为，fail-open）；否则返回扣件原因。判序固定
 * `toPid` → `toSessionId` → `toLabel`（第一个不匹配即返回，后面的字段不再看）：
 * 实例身份比标签更窄，先判窄的才能给出准确的扣件原因。
 *
 * fail-open 的两条（旧写方 / 滚动升级期不许丢件）：`toSessionId` 有值但本进程名册没有 `sessionId`、
 * `toLabel` 有值但本会话没有 labels —— 判不了就不猜，照投。
 */
export function wrongRecipientReason(
	message: InboxMessage,
	self: InstanceIdentity,
): WrongRecipientReason | undefined {
	if (Number.isInteger(message.toPid) && message.toPid !== self.pid) return "wrong-pid";
	const toSessionId = typeof message.toSessionId === "string" ? message.toSessionId.trim() : "";
	if (toSessionId) {
		const own = typeof self.sessionId === "string" ? self.sessionId.trim() : "";
		if (own && own !== toSessionId) return "wrong-instance";
	}
	const toLabel = typeof message.toLabel === "string" ? message.toLabel.trim().toLowerCase() : "";
	if (toLabel) {
		const own = (self.labels ?? []).map((label) => String(label).trim().toLowerCase()).filter(Boolean);
		if (own.length && !own.includes(toLabel)) return "not-for-me";
	}
	return undefined;
}
