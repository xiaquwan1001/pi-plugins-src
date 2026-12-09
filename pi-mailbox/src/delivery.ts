/**
 * 投递决策与收件箱消费：`planDelivery()`（纯函数，可断言）+ `drainInbox()`（碰盘与注入的那一半）。
 */
import fs from "node:fs";
import path from "node:path";

import { mergeBatch } from "pi-plugin-kit";

import { collectInboxGarbage, isHandoffFromBeforeReplacement, maybeCollectPresenceGarbage } from "./gc.ts";
import { logLine } from "./log.mjs";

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

/** 投递收件箱要的外部动作；扩展把 `pi.sendUserMessage` 与自己的状态挂在这里，本模块不 import pi。 */
export type DrainDeps = {
	/** 本进程的收件箱目录（`<mailboxRoot>/inbox/<pid>`）。 */
	inboxDir: string;
	/**
	 * 注入一条用户消息（默认 `deliverAs` 见 `resolveDeliverAs()`）；`attachments` 空数组 = 纯文本。
	 *
	 * 返回 thenable 时表示「投递还没定论」（宿主可能把 `sendUserMessage` 改成返回 promise）：
	 * 本模块会等它 resolve 才删件，reject 就放回。见 `drainInbox()` 里 `isThenable` 分支。
	 */
	send: (text: string, attachments: InboxAttachment[], deliverAs: DeliverAs) => void | Promise<void>;
	/** 本进程上一次「换会话实例」的时刻（ISO）；内容级扣件判据用。 */
	replacedAt?: string;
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

/** 投递收件箱里所有消息；返回本轮投递条数。 */
export function drainInbox(deps: DrainDeps): number {
	const inboxDir = deps.inboxDir;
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
		const claimed = `${full}.delivering`;
		try {
			fs.renameSync(full, claimed);
		} catch {
			continue;
		}
		claimedByFile.set(name, claimed);
		// 过期语义（2026-12-05）：发送方（微信网关 / pi-auto 计时器）写明 expiresAt。
		// 进程被杀的会话会把消息留在 `inbox/<pid>/`；pid 被新会话复用时，这条旧指令会像“刚收到”一样注入。
		// 过期就直接扣下，改名留证并记日志，不自作主张执行。
		if (isExpired(message)) {
			try {
				fs.renameSync(claimed, `${claimed}.expired`);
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
				fs.renameSync(claimed, `${claimed.replace(/\.delivering$/, "")}.stale`);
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
		items.push({ file: name, message });
	}
	if (!items.length) return 0;

	const plan = planDelivery(items);
	let delivered = 0;
	// 已发出、但结果还没落定的件（thenable 分支）：它们仍以 `.delivering` 躺在盘上，
	// 末尾的「本轮没投出去就放回」必须跳过，否则会边等 promise 边放回 ⇒ 下一轮重复投递。
	const pendingAsync = new Set<string>();
	/** 投递成功后的账：删件 + 计数 + 回调 + 日志（同步与异步 resolve 共用，行为一字不差）。 */
	const commitDelivered = (
		text: string,
		attachments: InboxAttachment[],
		from: string,
		consumed: string[],
		deliverAs: DeliverAs,
	): void => {
		for (const f of consumed) {
			const claimed = claimedByFile.get(f);
			if (claimed) fs.rmSync(claimed, { force: true });
		}
		delivered += 1;
		deps.onDelivered?.();
		logLine("delivered", {
			pid: process.pid,
			from,
			deliverAs,
			chars: text.length,
			items: consumed.length,
			attachments: attachments.length,
			text: text.slice(0, 200),
		});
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
				// reject 就放回原名（下一轮重试）+ 记 error。必须挂上 `.then/.catch`，不能留下
				// unhandled rejection；也不 await —— `drainInbox()` 的返回仍是同步语义，
				// 这一批**不计入**本轮返回值（delivered 只在实际 resolve 后 +1）。
				for (const f of consumed) pendingAsync.add(f);
				void result.then(
					() => {
						for (const f of consumed) pendingAsync.delete(f);
						commitDelivered(text, attachments, from, consumed, deliverAs);
					},
					(error: unknown) => {
						for (const f of consumed) pendingAsync.delete(f);
						logLine("error", { where: "sendUserMessage-async", error: String(error) });
						// 放回收件箱：`.delivering` 认领保证这一件不会被重复投递（扫描只看 `*.json`）
						for (const f of consumed) requeueClaimed(inboxDir, claimedByFile.get(f), f);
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
		try {
			fs.renameSync(claimed, `${claimed}.dropped`);
		} catch {
			fs.rmSync(claimed, { force: true });
		}
		logLine("dropped", { pid: process.pid, file: it.file, reason: it.reason, attachments: it.attachments });
	}
	for (const it of plan.singles) {
		const text = String(it.message.text ?? "").trim();
		const attachments = Array.isArray(it.message.attachments) ? it.message.attachments : [];
		if (!send(text, attachments, it.message.from ?? "", [it.file], resolveDeliverAs(it.message))) break;
	}
	if (plan.merged) {
		// 合并批的时机由 planDelivery() 按保守口径算好（批里有一条 followUp ⇒ 整批 followUp，全 steer 才 steer）：
		// 不能让同批晚到的一条 timer(steer) 把 handoff 的「等本轮收尾」抬成「插进当前轮」。
		send(plan.merged.text, plan.merged.attachments, "pi-auto", plan.merged.files, plan.merged.deliverAs);
	}
	// 已经认领但这一轮没投出去（send 失败 break / 合并失败）的，一律放回：
	// 否则它们以 `.json.delivering` 留在磁盘上，扫描只看 `*.json` ⇒ 消息永久丢失。
	// 例外：`pendingAsync` 里的件刚交给宿主的 promise，结果未定 —— 放回就成了重复投递。
	for (const [name, claimed] of claimedByFile) {
		if (pendingAsync.has(name)) continue;
		if (!fs.existsSync(claimed)) continue;
		requeueClaimed(inboxDir, claimed, name);
	}
	return delivered;
}
