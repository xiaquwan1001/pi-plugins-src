/**
 * 投递决策与收件箱消费：`planDelivery()`（纯函数，可断言）+ `drainInbox()`（碰盘与注入的那一半）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { mergeBatch, tagMessage } from "pi-plugin-kit";

import { atomicWriteJson, MESSAGE_ID_MAX } from "./contract.mjs";
import { collectInboxGarbage, isHandoffFromBeforeReplacement, maybeCollectPresenceGarbage } from "./gc.ts";
import { logLine } from "./log.mjs";
import { mailboxRoot } from "./paths.mjs";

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

function normalizeDeliverAs(raw: unknown): DeliverAs | undefined {
	const value = String(raw ?? "").trim().toLowerCase();
	if (value === "steer") return "steer";
	if (value === "followup" || value === "follow-up" || value === "follow_up") return "followUp";
	return undefined;
}

/**
 * 这条消息什么时候进上下文（2026-12-05 用户反馈修正）。
 *
 * 旧口径一律 `followUp`：它要等 agent「这一轮所有工具调用跑完、正式收尾」才注入，于是
 * 「后台命令结束」这种通知会排在一整轮长活后面 —— 信箱积压、失去时效性（实测一条 bg-done 通知
 * 等了整轮 40 分钟）。`steer` 是 pi 的默认口径：当前 assistant turn 的工具调用跑完、下一次 LLM
 * 调用之前就注入，即「下一个窗口」；空闲时两者都立即起一轮，没有区别。
 *
 * 优先级：消息自带 `deliverAs` > 环境变量 `PI_MAILBOX_DELIVER` > `"steer"`。
 * 写错的值一律当没写（老写方没有这个字段，不能因为读方升级就吞消息）。
 */
export function resolveDeliverAs(
	message: InboxMessage,
	env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): DeliverAs {
	return normalizeDeliverAs(message.deliverAs) ?? normalizeDeliverAs(env.PI_MAILBOX_DELIVER) ?? "steer";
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

/** 把已认领的文件放回收件箱（下一轮再试）；失败就留着，别让异常吃掉整批。 */
function requeueClaimed(inboxDir: string, claimed: string | undefined, name: string): void {
	if (!claimed) return;
	try {
		fs.renameSync(claimed, path.join(inboxDir, name));
	} catch {
		/* 已被释放/删掉 */
	}
}

/** 已投 `id` 的记忆期：24h 足够覆盖写方重试/双写，又不让台账无界长。 */
export const DELIVERED_ID_TTL_MS = 24 * 60 * 60_000;
/**
 * pi-auto `dedupeKey` 的**跨批**去重窗口：10 分钟，与「认领超时放回」同量级 ——
 * 要压的是「同一条逻辑消息落在两次 4s 轮询之间」的重复件，不是长期业务的重复语义。
 */
export const DELIVERED_KEY_TTL_MS = 10 * 60_000;
/** 台账环形上限（`id` 与 `pi-auto:<dedupeKey>:<sha12>` 各自独立计数）。 */
export const DELIVERED_LEDGER_MAX = 1000;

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
	return crypto.createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/** 投递台账：`state/delivered-ids.json`（读方自己写，写方不需要知道）。 */
type DeliveredLedger = { ids: Map<string, number>; keys: Map<string, number> };

function deliveredLedgerFile(root: string = mailboxRoot()): string {
	return path.join(root, "state", "delivered-ids.json");
}

function fillLedger(target: Map<string, number>, raw: unknown, now: number, ttlMs: number): void {
	if (!raw || typeof raw !== "object") return;
	for (const [key, ts] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof ts === "number" && Number.isFinite(ts) && now - ts < ttlMs) target.set(key, ts);
	}
}

/** 读台账（缺失/坏掉 = 空台账：fail-open，绝不因为状态文件坏了停止投递）。 */
function loadDeliveredLedger(now: number = Date.now(), root: string = mailboxRoot()): DeliveredLedger {
	const ledger: DeliveredLedger = { ids: new Map(), keys: new Map() };
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(fs.readFileSync(deliveredLedgerFile(root), "utf-8")) ?? {};
	} catch {
		return ledger;
	}
	fillLedger(ledger.ids, raw.ids, now, DELIVERED_ID_TTL_MS);
	fillLedger(ledger.keys, raw.keys, now, DELIVERED_KEY_TTL_MS);
	return ledger;
}

/** 过期剔除 + 环形截断（留最新的 `DELIVERED_LEDGER_MAX` 条）。 */
function pruneLedger(map: Map<string, number>, now: number, ttlMs: number): void {
	for (const [key, ts] of map) if (now - ts >= ttlMs) map.delete(key);
	if (map.size <= DELIVERED_LEDGER_MAX) return;
	const keep = [...map.entries()].sort((a, b) => a[1] - b[1]).slice(-DELIVERED_LEDGER_MAX);
	map.clear();
	for (const [key, ts] of keep) map.set(key, ts);
}

/** 落盘台账；**写不进去只告警**（投递已经成功，不能让状态文件坏掉回滚或阻断投递）。 */
function saveDeliveredLedger(ledger: DeliveredLedger, now: number = Date.now(), root: string = mailboxRoot()): void {
	try {
		pruneLedger(ledger.ids, now, DELIVERED_ID_TTL_MS);
		pruneLedger(ledger.keys, now, DELIVERED_KEY_TTL_MS);
		atomicWriteJson(deliveredLedgerFile(root), {
			version: 1,
			ids: Object.fromEntries(ledger.ids),
			keys: Object.fromEntries(ledger.keys),
		});
	} catch (error) {
		logLine("error", { where: "delivered-ledger", error: String(error) });
	}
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

/** 投递收件箱要的外部动作；扩展把 `pi.sendUserMessage` 与自己的状态挂在这里，本模块不 import pi。 */
export type DrainDeps = {
	/** 本进程的收件箱目录（`<mailboxRoot>/inbox/<pid>`）。 */
	inboxDir: string;
	/** 台账所在的信箱根；缺省现取 `mailboxRoot()`（台账 = `<root>/state/delivered-ids.json`）。 */
	root?: string;
	/**
	 * 注入一条用户消息（默认 `deliverAs` 见 `resolveDeliverAs()`）；`attachments` 空数组 = 纯文本。
	 *
	 * 返回 thenable 时表示「投递还没定论」（宿主可能把 `sendUserMessage` 改成返回 promise）：
	 * 本模块会等它 resolve 才删件；reject 则死信（改名 `.rejected`，不放回）。见 `drainInbox()` 的 `isThenable` 分支。
	 */
	send: (text: string, attachments: InboxAttachment[], deliverAs: DeliverAs) => void | Promise<void>;
	/**
	 * 异步投递失败（`send` 的 promise reject）后的回调：**每件一次**，`file` = 该件原名、`error` = 宿主给的拒绝原因。
	 * 扩展把它推到 UI（`ctx.ui.notify`），没有 UI 时只剩 `logs/error.log` 里 `where` 为 `sendUserMessage-async` 的那行。
	 */
	onRejected?: (file: string, error: unknown) => void;
	/** 本进程上一次「换会话实例」的时刻（ISO）；内容级扣件判据用。 */
	replacedAt?: string;
	/**
	 * 本会话实例的身份（`wrongRecipientReason()` 的判据）。缺 = 不校验（单元测试与老调用方的口子；
	 * 扩展每轮现取，`PI_MAILBOX_INSTANCE_GUARD=0` 时传 undefined 就是运行期 kill switch）。
	 */
	self?: InstanceIdentity;
	/** 成功投递一条后的回调（扩展统计 delivered）。 */
	onDelivered?: () => void;
	/** ctx 已失效（换会话/重载）后的回调：扩展据此摘掉 timer 与名册。 */
	onStaleContext?: () => void;
};

export function isStaleCtx(error: unknown): boolean {
	return /stale after session replacement or reload/i.test(String(error));
}

/**
 * `send` 的返回是不是 thenable（promise）。
 *
 * 为什么需要它（2026-12-09 审计 P1-6）：宿主的 `pi.sendUserMessage()` 返回 `void`，内部把 reject
 * 吞成 `emitError`（`agent-session.js:2909-2917`）—— 只靠同步 `try/catch` 的话，「压缩期拒绝提交」
 * 这类异步失败会照样删件 + `delivered++`，消息静默丢失且盘上无件可重试。
 */
function isThenable(value: unknown): value is PromiseLike<void> {
	return typeof (value as PromiseLike<void> | null | undefined)?.then === "function";
}

/** 台账命中判据：返回 `dropped.log` 的 reason（`duplicate-id` / `duplicate-key`）。 */
function duplicateReasonOf(message: InboxMessage, ledger: DeliveredLedger): "duplicate-id" | "duplicate-key" | undefined {
	const id = messageIdOf(message);
	if (id && ledger.ids.has(id)) return "duplicate-id";
	const key = dedupeLedgerKeyOf(message);
	if (key && ledger.keys.has(key)) return "duplicate-key";
	return undefined;
}

/** 已认领的件改名成证据文件（`x.json.dropped`）；改不动就删掉（不能让它留在盘上被重投）。 */
function dropClaimed(inboxDir: string, claimed: string, name: string): void {
	try {
		fs.renameSync(claimed, path.join(inboxDir, `${name}.dropped`));
	} catch {
		fs.rmSync(claimed, { force: true });
	}
}

/**
 * 异步投递失败的死信：认领名改名为证据文件 `<name>.rejected`（改不动就删掉，与 `dropClaimed()` 同取向）。
 *
 * 为什么不放回（2026-12-09 用户裁定）：`send` 返回的 promise reject 时，宿主**可能已经把这条入队**了
 * （压缩期拒绝提交、内部 emitError 之后仍可能留在 session 里）。放回原名 ⇒ 下一次轮询再投一遍，
 * 同一段内容进上下文两次。宁可让人看见失败（`error.log` + `onRejected` 通知），也不让盘上留一个
 * 可能已入队的件。代价：这条消息不会再自动重试 —— 要重发就由写方/人重新投一次。
 */
function deadLetterRejected(inboxDir: string, claimed: string | undefined, name: string): void {
	if (!claimed) return;
	try {
		fs.renameSync(claimed, path.join(inboxDir, `${name}.rejected`));
	} catch {
		fs.rmSync(claimed, { force: true });
	}
}

/** `.delivering` 文件名里的认领 pid（`x.json.<pid>.delivering`）；老格式无 pid 时退回本进程。 */
function claimedPidOf(claimed: string | undefined): number {
	const matched = /\.json\.(\d+)\.delivering$/.exec(String(claimed ?? ""));
	return matched ? Number(matched[1]) : process.pid;
}

/** 投递收件箱里所有消息；返回本轮投递条数。 */
export function drainInbox(deps: DrainDeps): number {
	const inboxDir = deps.inboxDir;
	const root = deps.root ?? mailboxRoot();
	try {
		collectInboxGarbage();
		// 名册卫生（死 pid 文件）：内部按 60s 节流，每 4s 的 tick 不会每次都扫目录
		maybeCollectPresenceGarbage();
	} catch {
		/* 卫生动作失败不影响投递 */
	}
	let files: string[];
	try {
		files = fs.readdirSync(inboxDir).filter((f) => f.endsWith(".json"));
	} catch {
		return 0;
	}
	// 两阶段：先整批「认领 + 解析」（认领 = 改名 .delivering，抛错不会被重复投递），
	// 再用 planDelivery 决定这一批发几条 —— 同批到达的 pi-auto 消息合成一条只起一轮。
	const claimedByFile = new Map<string, string>();
	const items: InboxItem[] = [];
	const messageByFile = new Map<string, InboxMessage>();
	// 幂等台账（2026-12-09）：跨轮询/跨进程记住「已投的 id」与「已投的 pi-auto dedupeKey」。
	const ledger = loadDeliveredLedger(Date.now(), root);
	/** 同一批里已经认领过的 id（台账此刻还不会更新，得靠这批自己的记忆拦住副本）。 */
	const batchIds = new Set<string>();
	/** 同批同 id 的第二份：先拿在手里，等第一份的投递结果落定再判（见循环末尾）。 */
	const heldDuplicates: { file: string; claimed: string; message: InboxMessage }[] = [];
	for (const name of files.sort()) {
		const full = path.join(inboxDir, name);
		let message: InboxMessage;
		try {
			message = JSON.parse(fs.readFileSync(full, "utf-8"));
		} catch (error) {
			logLine("error", { where: "parse", file: name, error: String(error) });
			try {
				fs.renameSync(full, `${full}.bad`);
			} catch {
				/* ignore */
			}
			continue;
		}
		// 认领名带认领 pid（`x.json.<pid>.delivering`）：gc 据此区分「认领者已死的残留」与「活着的慢投递」，
		// 不再把超过 10 分钟的正常投递当成死件放回（那正是「同一文件投两次」的成因之一）。
		const claimed = `${full}.${process.pid}.delivering`;
		try {
			fs.renameSync(full, claimed);
		} catch {
			continue;
		}
		claimedByFile.set(name, claimed);
		// 收件实例校验（2026-12-11 L1）：这条件是不是给本会话实例的。**比过期更早判** ——
		// 不是给我的件，谈过期没有意义（旧实例的件可能永不过期，`mailbox-send` 从不写 expiresAt）。
		// 缺 `to*` 字段 = 旧写方形 ⇒ undefined ⇒ 照投（零回归）。
		const wrongRecipient = deps.self ? wrongRecipientReason(message, deps.self) : undefined;
		if (wrongRecipient) {
			try {
				fs.renameSync(claimed, path.join(inboxDir, `${name}.wrong-recipient`));
			} catch {
				fs.rmSync(claimed, { force: true });
			}
			logLine("dropped", {
				pid: process.pid,
				file: name,
				from: message.from,
				reason: wrongRecipient,
				toPid: message.toPid ?? null,
				toSessionId: message.toSessionId ?? null,
				toLabel: message.toLabel ?? null,
				selfSessionId: deps.self?.sessionId ?? null,
				sha12: sha12(String(message.text ?? "")),
			});
			continue;
		}
		// 过期语义（2026-12-05）：发送方（微信网关 / pi-auto 计时器）写明 expiresAt。
		// 进程被杀的会话会把消息留在 `inbox/<pid>/`；pid 被新会话复用时，这条旧指令会像“刚收到”一样注入。
		// 过期就直接扣下，改名留证并记日志，不自作主张执行。
		if (isExpired(message)) {
			try {
				fs.renameSync(claimed, path.join(inboxDir, `${name}.expired`));
			} catch {
				fs.rmSync(claimed, { force: true });
			}
			logLine("expired", { pid: process.pid, from: message.from ?? "", expiresAt: message.expiresAt, text: String(message.text ?? "").slice(0, 200) });
			continue;
		}
		// 换会话之前的交接件：按内容（ts vs replacedAt）扣，与文件名/认领状态无关 —— 见
		// isHandoffFromBeforeReplacement()（`.delivering` 被 requeue 放回 `.json` 之后也照样扣）。
		if (isHandoffFromBeforeReplacement(message, deps.replacedAt)) {
			try {
				fs.renameSync(claimed, path.join(inboxDir, `${name}.stale`));
			} catch {
				fs.rmSync(claimed, { force: true });
			}
			logLine("dropped", {
				pid: process.pid,
				file: name,
				from: message.from,
				kind: message.kind,
				ts: message.ts,
				replacedAt: deps.replacedAt,
				reason: "stale-after-session-replacement",
				text: String(message.text ?? "").slice(0, 200),
			});
			continue;
		}
		if (!(typeof message.text === "string" && message.text.trim())) {
			fs.rmSync(claimed, { force: true });
			continue;
		}
		// 幂等键（2026-12-09）：台账里已有这个 `id`（或 10 分钟内投过同 `dedupeKey`）⇒ 这是写方重试/双写的副本，
		// 扣下留证。台账跨轮询、跨进程，所以「两份文件」与「超时放回后重投」两类重复都能拦住。
		const duplicate = duplicateReasonOf(message, ledger);
		if (duplicate) {
			dropClaimed(inboxDir, claimed, name);
			logLine("dropped", {
				pid: process.pid,
				file: name,
				from: message.from,
				id: messageIdOf(message),
				dedupeKey: dedupeLedgerKeyOf(message),
				sha12: sha12(String(message.text ?? "")),
				reason: duplicate,
			});
			continue;
		}
		const id = messageIdOf(message);
		if (id && batchIds.has(id)) {
			heldDuplicates.push({ file: name, claimed, message });
			continue;
		}
		if (id) batchIds.add(id);
		messageByFile.set(name, message);
		items.push({ file: name, message });
	}
	if (!items.length) return 0;

	const plan = planDelivery(items);
	let delivered = 0;
	// 已发出、但结果还没落定的件（thenable 分支）：它们仍以 `.delivering` 躺在盘上，
	// 末尾的「本轮没投出去就放回」必须跳过，否则会边等 promise 边放回 ⇒ 下一轮重复投递。
	const pendingAsync = new Set<string>();
	/** `pendingAsync` 里那些件的 `id`：同批被 hold 的副本要等它们的结果落定才能判（见 `resolveHeldDuplicate()`）。 */
	const pendingIds = new Set<string>();
	/** 已 hold、但第一份还在等宿主 promise 的副本文件名：本轮不动它，settle 时和第一份一起判。 */
	const pendingHeld = new Set<string>();
	/**
	 * 本批被宿主异步 reject 的件的 `id`：同 id 的 hold 副本必须跟着死信。
	 * 放回副本 = 下一轮把**同一段正文**再发一遍（第一份可能已入队），与「reject 不重投」的裁定自相矛盾。
	 */
	const rejectedIds = new Set<string>();
	/**
	 * 同批同 `id` 的 hold 副本怎么落地（第一份的结果落定后才判）：
	 * 台账已有这个 id ⇒ 第一份投成了，副本是重复件 ⇒ 扣下；`rejectedIds` 命中 ⇒ 第一份被拒
	 * （可能已入队）⇒ 副本也死信，绝不重投；都没命中 ⇒ 第一份没投出去 ⇒ 放回，下一轮再试。
	 */
	const resolveHeldDuplicate = (held: { file: string; claimed: string; message: InboxMessage }): void => {
		pendingHeld.delete(held.file);
		const id = messageIdOf(held.message);
		if (id && ledger.ids.has(id)) {
			dropClaimed(inboxDir, held.claimed, held.file);
			logLine("dropped", {
				pid: process.pid,
				file: held.file,
				from: held.message.from,
				id,
				sha12: sha12(String(held.message.text ?? "")),
				reason: "duplicate-id",
			});
			return;
		}
		if (id && rejectedIds.has(id)) {
			deadLetterRejected(inboxDir, held.claimed, held.file);
			logLine("error", { where: "held-duplicate-rejected", file: held.file, id });
			return;
		}
		requeueClaimed(inboxDir, held.claimed, held.file);
	};
	/** 投递成功后的账：删件 + 计数 + 回调 + 日志（同步与异步 resolve 共用，行为一字不差）。 */
	const commitDelivered = (
		text: string,
		attachments: InboxAttachment[],
		from: string,
		consumed: string[],
		deliverAs: DeliverAs,
	): void => {
		// 幂等台账：投出去才算数（放回/失败不记）；必须在删件之前取认领名（删完路径就只是字符串了）。
		const claimed = consumed.length ? claimedByFile.get(consumed[0]) : undefined;
		for (const f of consumed) {
			const ok = claimedByFile.get(f);
			if (ok) fs.rmSync(ok, { force: true });
		}
		delivered += 1;
		deps.onDelivered?.();
		// 观测（2026-12-09）：`file` 把「同一文件重投」与「两份不同文件」分开；`sha12` 给同文本判等；
		// `claimedPid` 是认领这一件的进程（取自 `.delivering` 文件名的 pid 段，合并批记第一条）。
		logLine("delivered", {
			pid: process.pid,
			file: consumed.length === 1 ? consumed[0] : consumed,
			claimedPid: claimedPidOf(claimed),
			from,
			deliverAs,
			chars: text.length,
			items: consumed.length,
			attachments: attachments.length,
			sha12: sha12(text),
			text: text.slice(0, 200),
		});
		const now = Date.now();
		for (const f of consumed) {
			const message = messageByFile.get(f);
			const id = messageIdOf(message);
			if (id) ledger.ids.set(id, now);
			const key = dedupeLedgerKeyOf(message);
			if (key) ledger.keys.set(key, now);
		}
		saveDeliveredLedger(ledger, now, root);
	};
	const send = (
		text: string,
		attachments: InboxAttachment[],
		from: string,
		consumed: string[],
		deliverAs: DeliverAs,
	): boolean => {
		try {
			// steer（默认）：忙时在下一个窗口（当前 turn 的工具调用跑完后、下次 LLM 调用前）就注入，
			// 等同用户插话；空闲时直接起一轮。followUp：等本轮收尾（发送方显式要求时才用）。
			const result = deps.send(text, attachments, deliverAs);
			if (isThenable(result)) {
				// 投递结果还没定论：**先不删件**。resolve 才算投出去（删件 + delivered++），
				// reject 则死信（`.rejected`）+ 记 error（不放回，见 `deadLetterRejected()`）。必须挂上 `.then/.catch`，不能留下
				// unhandled rejection；也不 await —— `drainInbox()` 的返回仍是同步语义，
				// 这一批**不计入**本轮返回值（delivered 只在实际 resolve 后 +1）。
				for (const f of consumed) pendingAsync.add(f);
				const consumedIds = new Set<string>();
				for (const f of consumed) {
					const id = messageIdOf(messageByFile.get(f));
					if (!id) continue;
					pendingIds.add(id);
					consumedIds.add(id);
				}
				void result.then(
					() => {
						for (const f of consumed) pendingAsync.delete(f);
						commitDelivered(text, attachments, from, consumed, deliverAs);
						// 副本跟着这一批的结论走：台账已记这个 id ⇒ 扣下（duplicate-id），不再等下一轮。
						for (const held of heldDuplicates) {
							const id = messageIdOf(held.message);
							if (id && consumedIds.has(id)) resolveHeldDuplicate(held);
						}
					},
					(error: unknown) => {
						for (const f of consumed) pendingAsync.delete(f);
						if (isStaleCtx(error)) {
							// 与同步抛错路径同口径：ctx 已换（件没进任何会话）⇒ 放回，留给新会话；**不写死信**。
							deps.onStaleContext?.();
							for (const f of consumed) requeueClaimed(inboxDir, claimedByFile.get(f), f);
						} else {
							// 死信、不重投（见 `deadLetterRejected()`）：宿主可能已入队，放回就等于再投一遍。
							// 每件一行 error（`file` 定位是哪份文件、`message` 是宿主给的文本，**不写正文**）+
							// 每件一次 `onRejected`（扩展据此弹 UI；合并批被拒时每份文件各回调一次，不是一个数组）。
							const message = String(error);
							for (const f of consumed) {
								const id = messageIdOf(messageByFile.get(f));
								if (id) rejectedIds.add(id);
								deadLetterRejected(inboxDir, claimedByFile.get(f), f);
								logLine("error", { where: "sendUserMessage-async", file: f, message });
								try {
									deps.onRejected?.(f, error);
								} catch (cbError) {
									logLine("error", { where: "onRejected", file: f, error: String(cbError) });
								}
							}
						}
						// 同 id 的 hold 副本这会儿才判它的第一份：被拒 ⇒ 一起死信；stale-ctx ⇒ 一起放回。
						for (const held of heldDuplicates) {
							const id = messageIdOf(held.message);
							if (id && consumedIds.has(id)) resolveHeldDuplicate(held);
						}
					},
				);
				return true; // 同步口径：还没有失败，后面几条照发
			}
			commitDelivered(text, attachments, from, consumed, deliverAs);
			return true;
		} catch (error) {
			if (isStaleCtx(error)) {
				deps.onStaleContext?.();
				return false;
			}
			logLine("error", { where: "sendUserMessage", error: String(error) });
			for (const f of consumed) requeueClaimed(inboxDir, claimedByFile.get(f), f); // 放回收件箱，下一轮再试
			return false;
		}
	};

	for (const it of plan.dropped) {
		const claimed = claimedByFile.get(it.file);
		if (!claimed) continue;
		dropClaimed(inboxDir, claimed, it.file);
		logLine("dropped", { pid: process.pid, file: it.file, reason: it.reason, attachments: it.attachments });
	}
	for (const it of plan.singles) {
		// 来源标签（`pi-plugin-kit` 的 notify tag）：信箱里的件都是「别的进程/插件替人递的话」，
		// 必须和用户自己敲的话机械可分。发送方自己已经打了标签（pi-auto 的唤醒文案）就原样保留。
		const raw = String(it.message.text ?? "").trim();
		const text = raw ? tagMessage(raw, "mailbox") : raw;
		const attachments = Array.isArray(it.message.attachments) ? it.message.attachments : [];
		if (!send(text, attachments, it.message.from ?? "", [it.file], resolveDeliverAs(it.message))) break;
	}
	if (plan.merged) {
		// 合并批的时机由 planDelivery() 按保守口径算好（批里有一条 followUp ⇒ 整批 followUp，全 steer 才 steer）：
		// 不能让同批晚到的一条 timer(steer) 把 handoff 的「等本轮收尾」抬成「插进当前轮」。
		send(plan.merged.text, plan.merged.attachments, "pi-auto", plan.merged.files, plan.merged.deliverAs);
	}
	// 同批同 id 的第二份：第一份投成功（台账已有这个 id）才当重复扣下；第一份失败就放回 ——
	// 反过来先扣副本的话，第一份一失败这条消息就彻底没了。第一份**还没定论**（异步在飞）时
	// 这一份也不能动：放回就等于下一轮把可能已入队的正文再发一遍（2026-12-09 review F2）。
	for (const held of heldDuplicates) {
		const id = messageIdOf(held.message);
		if (id && pendingIds.has(id)) {
			pendingHeld.add(held.file);
			continue;
		}
		resolveHeldDuplicate(held);
	}
	// 已经认领但这一轮没投出去（send 失败 break / 合并失败）的，一律放回：
	// 否则它们以 `.json.delivering` 留在磁盘上，扫描只看 `*.json` ⇒ 消息永久丢失。
	// 例外：`pendingAsync` / `pendingHeld` 里的件在等宿主的 promise，结果未定 —— 放回就成了重复投递。
	for (const [name, claimed] of claimedByFile) {
		if (pendingAsync.has(name)) continue;
		if (pendingHeld.has(name)) continue;
		if (!fs.existsSync(claimed)) continue;
		requeueClaimed(inboxDir, claimed, name);
	}
	return delivered;
}
