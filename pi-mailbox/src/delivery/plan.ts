/**
 * 投递决策（纯函数，无盘/进程副作用）：类型、常量与 `planDelivery()` / `resolveDeliverAs()` / `isExpired()` /
 * 收件实例判据 / 幂等键纯 helper。副作用侧（台账与 `drainInbox()`）在 `drain.ts`。
 */
import { deliverAsOf, mergeBatch, sha256Hex } from "pi-plugin-kit";

import { MESSAGE_ID_MAX } from "../contract.mjs";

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
	/** pi-auto 写的：这条属于哪个工作目录（同 cwd 的一次工作 → 只叫一轮）。 */
	cwd?: string | null;
	/** pi-auto 写的：timer / nudge / idle / handoff。 */
	kind?: string | null;
	/** pi-auto 写的：同 key 的未投递件只留一条。 */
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
	/**
	 * 同一批到达的 pi-auto 消息合成一条：只起一轮，不把会话叫 N 次。
	 * `deliverAs` 是**整批**的投递时机（保守口径，见 `planDelivery()`）。
	 */
	merged: { text: string; files: string[]; deliverAs: DeliverAs; attachments: InboxAttachment[] } | null;
	/**
	 * 同 dedupeKey 的重复件 / 空件：扣下并留痕。
	 * `attachments` = 该件带的附件数（附件本身已并入 `merged.attachments` 或无处投递，见 `planDelivery()`）。
	 */
	dropped: { file: string; reason: string; attachments: number }[];
};

/** 仅按来源和稳定投递 ID 识别纯文本完成回调，不从正文猜测，也不匹配复用 kickoff。 */
export function isCompletion(message: InboxMessage): boolean {
	const id = messageIdOf(message);
	if (!id || message.attachments?.length) return false;
	return (message.from === "pi-peer-agent" && id.startsWith("peer-agent:done:")) ||
		(message.from === "taskboard" && /^taskboard:.+:\d+:(done|failed|blocked|cancelled):v\d+$/.test(id));
}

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

/**
 * 决定这一批信箱文件怎么投。
 *
 * 2026-12-05 事故：一轮忙完后信箱里躺着 6 条 pi-auto 计时器消息（dueAt 挤在 15 分钟内），
 * 于是同一件事被叫 4 次、每次都从头核一遍状态。消息本身没写错，错在一次投递拆成 N 轮。
 * 这里把「同一来源（pi-auto）同批到达」的合成一条；其他来源（微信网关等）一律原样单发。
 *
 * 合并/去重/整批时机三条规则本身在 `pi-plugin-kit` 的 `mergeBatch()`（S1 单点化：pi-auto 的
 * `mergeWakes()` 走同一个函数）；本函数只负责把信箱的字段口径喂进去、把结果翻译成投递计划。
 */
export function planDelivery(
	items: InboxItem[],
	env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): DeliveryPlan {
	// dedupeKey：同 key 只留最新（ts 越大越新；ts 相同按文件名前缀的**数值** —— pi-auto 用毫秒时间戳命名）。
	// 整批时机取**保守**口径（2026-12-07）：只要有一条解析为 followUp，整批 followUp；全 steer 才 steer。
	// 为什么保守：pi-auto 里写 followUp 的只有 handoff——「等这一轮干完再交接」；同批晚到的 timer/bg/idle
	// 是 steer（下一个窗口就插）。若按「最后一条」定时机，一条晚到的 timer 就会把「等本轮收尾」抬成
	// 「插进当前轮」，让 agent 半途扔下手上的活去写 brief。反过来把 steer 抬成 followUp 只是晚一个窗口，不误事。
	const plan = mergeBatch(items, {
		isSource: (it) => it.message.from === "pi-auto",
		keyOf: (it) => it.message.dedupeKey,
		tsOf: (it) => it.message.ts,
		textOf: (it) => it.message.text,
		// orderOf 必须给数值：kit 的 isNewer() 用 `>` 比，给文件名会退化成字典序（"10-…" < "2-…"），
		// ts 相同反而留成旧件。文件名前缀是毫秒时间戳，parseInt 取数字（`2.json` 与 `10-….json` 都吃）。
		orderOf: (it) => Number.parseInt(it.file, 10) || 0,
		deliverAsOf: (it) => resolveDeliverAs(it.message, env),
	});
	const merged: DeliveryPlan["merged"] = plan.merged
		? {
				text: plan.merged.text,
				files: plan.merged.items.map((it) => it.file),
				deliverAs: plan.merged.deliverAs,
				// 合并不会丢附件：逐条按原顺序拼接，各自仍走同一道白名单校验（见 src/attachments.ts）
				attachments: plan.merged.items.flatMap((it) =>
					Array.isArray(it.message.attachments) ? it.message.attachments : [],
				),
		  }
		: null;
	// 落选件（同 dedupeKey 被扣下的旧件）带的 attachments 不能跟着文字一起丢：扣的是重复文字，不是附件。
	// 有合并条就并进去（按 path 去重，逐条仍走 attachments.ts 的同一道白名单校验）；没有合并条时只在
	// dropped 里留附件数，drainInbox() 的 `dropped` 日志把它记下来（无处投递，但不再静默）。
	const dropped = plan.dropped.map((drop) => {
		const attachments = Array.isArray(drop.item.message.attachments) ? drop.item.message.attachments : [];
		if (merged) {
			const known = new Set(merged.attachments.map((att) => att.path).filter((p): p is string => typeof p === "string"));
			for (const att of attachments) {
				if (att.path && known.has(att.path)) continue;
				if (att.path) known.add(att.path);
				merged.attachments.push(att);
			}
		}
		return { file: drop.item.file, reason: drop.reason, attachments: attachments.length };
	});
	return {
		// 非 pi-auto 的（微信网关/手工 nudge）顺序不变；被合并的 pi-auto 件不再单发
		singles: plan.singles,
		merged,
		dropped,
	};
}

/** 一条消息的幂等键；缺失/写错（非字符串、空、超过 `MESSAGE_ID_MAX`）一律当没写 —— 不去重，但也不丢件。 */
export function messageIdOf(message: InboxMessage | undefined): string | undefined {
	if (typeof message?.id !== "string") return undefined;
	const id = message.id.trim();
	return id && id.length <= MESSAGE_ID_MAX ? id : undefined;
}

/**
 * pi-auto 的 `dedupeKey` 在台账里的键：`pi-auto:<key>:<sha12(text)>`（带来源前缀，免得与业务 id 撞车）。
 *
 * 为什么键里要带正文指纹：`dedupeKey` 是**稳定**的（`timer:<cwd>`、`night:<cwd>:<date>`），只按 key 记 10 分钟
 * 就会扣掉同 cwd 的**第二个**合法唤醒（正文不同也算）—— 那是两条独立的消息。带指纹后只压「逐字重复」
 * （写方重试/双写、同一条消息落在两次 4s 轮询之间），正是这个窗口要压的东西。单批内的同 key 去重仍按
 * 原始 `dedupeKey`（见 `planDelivery()` 的语义 3：同批只留最新）。
 */
export function dedupeLedgerKeyOf(message: InboxMessage | undefined): string | undefined {
	if (message?.from !== "pi-auto") return undefined;
	const key = typeof message.dedupeKey === "string" ? message.dedupeKey.trim() : "";
	if (!key) return undefined;
	return `pi-auto:${key}:${sha12(String(message.text ?? ""))}`;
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
