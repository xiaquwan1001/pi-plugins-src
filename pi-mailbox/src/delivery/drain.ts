/**
 * 投递台账与收件箱消费（副作用侧）：读/写 `state/delivered-ids.json`、认领/放回/死信件、`drainInbox()`。
 * 纯决策（类型、`planDelivery()`、幂等键纯 helper）在 `plan.ts`；台账读写/幂等键记账在 `ledger.ts`。
 * `drainInbox()` 内部按步骤拆为 `claimOne()`（认领 + 过滤单件）、`deliverClaimed()`（投递一件/一批）
 * 与 `deliverPlan()`（按 planDelivery 结果编排投递/扣件/放回）。
 */
import fs from "node:fs";
import path from "node:path";

import { inspectAutoWakeAdmission } from "pi-auto-core/state";
import { tagMessage } from "pi-plugin-kit";
import { isStaleContextError } from "pi-session-inject";

import { collectInboxGarbage, isHandoffFromBeforeReplacement } from "../gc.ts";
import { collectPendingGarbage } from "./pending.ts";
import { warnDeprecated } from "../deprecations.mjs";
import { logLine } from "../log.mjs";
import { mailboxRoot } from "../paths.mjs";
import {
	DELIVERED_ID_TTL_MS,
	DELIVERED_KEY_TTL_MS,
	deliveredLedgerMax,
	loadDeliveredLedger,
	rememberDelivered,
	saveDeliveredLedger,
} from "./ledger.ts";
import type { DeliveredLedger } from "./ledger.ts";
import {
	dedupeLedgerKeyOf,
	isCompletion,
	isExpired,
	messageIdOf,
	planDelivery,
	resolveDeliverAs,
	sha12,
	wrongRecipientReason,
} from "./plan.ts";
import type { DeliverAs, DeliveryPlan, InboxAttachment, InboxItem, InboxMessage, InstanceIdentity } from "./plan.ts";

export { DELIVERED_ID_TTL_MS, DELIVERED_KEY_TTL_MS, deliveredLedgerMax };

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
	/** Actual receiving session; independent of optional instance pinning. */
	sessionId?: string | null;
	/** 成功投递一条后的回调（扩展统计 delivered）。 */
	onDelivered?: () => void;
	/** ctx 已失效（换会话/重载）后的回调：扩展据此摘掉 timer 与名册。 */
	onStaleContext?: () => void;
};

export function isStaleCtx(error: unknown): boolean {
	return isStaleContextError(error);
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

type ClaimContext = {
	deps: DrainDeps;
	inboxDir: string;
	ledger: DeliveredLedger;
	/** 同一批里已经认领过的 id（台账此刻还不会更新，得靠这批自己的记忆拦住副本）。 */
	batchIds: Set<string>;
	claimedByFile: Map<string, string>;
};

type ClaimOutcome =
	| { kind: "skip" }
	| { kind: "drop" }
	| { kind: "item"; message: InboxMessage }
	| { kind: "held"; message: InboxMessage };

/** 认领并过滤收件箱里的一个文件：成功认领的路径一律记进 `claimedByFile`（末尾统一放回/清理）。 */
function claimOne(name: string, ctx: ClaimContext): ClaimOutcome {
	const { deps, inboxDir, ledger, batchIds, claimedByFile } = ctx;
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
		return { kind: "skip" };
	}
	// 认领名带认领 pid（`x.json.<pid>.delivering`）：gc 据此区分「认领者已死的残留」与「活着的慢投递」，
	// 不再把超过 10 分钟的正常投递当成死件放回（那正是「同一文件投两次」的成因之一）。
	const claimed = `${full}.${process.pid}.delivering`;
	try {
		fs.renameSync(full, claimed);
	} catch {
		return { kind: "skip" };
	}
	claimedByFile.set(name, claimed);
	if (message.from === "pi-auto") warnDeprecated("format:legacy-auto-delivery");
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
		return { kind: "drop" };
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
		return { kind: "drop" };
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
		return { kind: "drop" };
	}
	if (!(typeof message.text === "string" && message.text.trim())) {
		fs.rmSync(claimed, { force: true });
		return { kind: "drop" };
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
		return { kind: "drop" };
	}
	// Check each copy before batch deduplication and merging. A held item is not a
	// delivery, a retry, or an excuse to block ordinary mail in this same poll.
	if (isCompletion(message)) {
		const sessionId = deps.sessionId ?? deps.self?.sessionId;
		const admission = inspectAutoWakeAdmission({ sessionId });
		if (admission.reason) {
			try {
				fs.renameSync(claimed, path.join(inboxDir, name + ".held"));
				logLine("held", { sessionId, id: messageIdOf(message), from: message.from, file: name,
					state: admission.state, reason: admission.reason });
			} catch {
				// Keep the claim for GC recovery instead of deleting or injecting it.
				claimedByFile.delete(name);
				logLine("error", { where: "hold-completion", file: name });
			}
			return { kind: "drop" };
		}
	}
	const id = messageIdOf(message);
	if (id && batchIds.has(id)) return { kind: "held", message };
	if (id) batchIds.add(id);
	return { kind: "item", message };
}

type HeldDuplicate = { file: string; claimed: string; message: InboxMessage };

type DeliverContext = {
	deps: DrainDeps;
	inboxDir: string;
	root: string;
	ledger: DeliveredLedger;
	claimedByFile: Map<string, string>;
	messageByFile: Map<string, InboxMessage>;
	heldDuplicates: HeldDuplicate[];
	delivered: number;
	/**
	 * 已发出、但结果还没落定的件（thenable 分支）：它们仍以 `.delivering` 躺在盘上，
	 * 末尾的「本轮没投出去就放回」必须跳过，否则会边等 promise 边放回 ⇒ 下一轮重复投递。
	 */
	pendingAsync: Set<string>;
	/** `pendingAsync` 里那些件的 `id`：同批被 hold 的副本要等它们的结果落定才能判（见 `resolveHeldDuplicate()`）。 */
	pendingIds: Set<string>;
	/** 已 hold、但第一份还在等宿主 promise 的副本文件名：本轮不动它，settle 时和第一份一起判。 */
	pendingHeld: Set<string>;
	/**
	 * 本批被宿主异步 reject 的件的 `id`：同 id 的 hold 副本必须跟着死信。
	 * 放回副本 = 下一轮把**同一段正文**再发一遍（第一份可能已入队），与「reject 不重投」的裁定自相矛盾。
	 */
	rejectedIds: Set<string>;
};

/**
 * 同批同 `id` 的 hold 副本怎么落地（第一份的结果落定后才判）：
 * 台账已有这个 id ⇒ 第一份投成了，副本是重复件 ⇒ 扣下；`rejectedIds` 命中 ⇒ 第一份被拒
 * （可能已入队）⇒ 副本也死信，绝不重投；都没命中 ⇒ 第一份没投出去 ⇒ 放回，下一轮再试。
 */
function resolveHeldDuplicate(ctx: DeliverContext, held: HeldDuplicate): void {
	const { inboxDir, ledger, rejectedIds, pendingHeld } = ctx;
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
}

/** 投递成功后的账：删件 + 计数 + 回调 + 日志（同步与异步 resolve 共用，行为一字不差）。 */
function commitDelivered(
	ctx: DeliverContext,
	text: string,
	attachments: InboxAttachment[],
	from: string,
	consumed: string[],
	deliverAs: DeliverAs,
): void {
	const { deps, claimedByFile, ledger, messageByFile, root } = ctx;
	// 幂等台账：投出去才算数（放回/失败不记）；必须在删件之前取认领名（删完路径就只是字符串了）。
	const claimed = consumed.length ? claimedByFile.get(consumed[0]) : undefined;
	for (const f of consumed) {
		const ok = claimedByFile.get(f);
		if (ok) fs.rmSync(ok, { force: true });
	}
	ctx.delivered += 1;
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
		rememberDelivered(ledger, now, messageIdOf(message), dedupeLedgerKeyOf(message));
	}
	saveDeliveredLedger(ledger, now, root);
}

/** 投递一件/一批已认领的消息；返回 `false` 表示同步失败要停掉后续单发。 */
function deliverClaimed(
	ctx: DeliverContext,
	text: string,
	attachments: InboxAttachment[],
	from: string,
	consumed: string[],
	deliverAs: DeliverAs,
): boolean {
	const { deps, inboxDir, claimedByFile, messageByFile, heldDuplicates } = ctx;
	try {
		// steer（默认）：忙时在下一个窗口（当前 turn 的工具调用跑完后、下次 LLM 调用前）就注入，
		// 等同用户插话；空闲时直接起一轮。followUp：等本轮收尾（发送方显式要求时才用）。
		const result = deps.send(text, attachments, deliverAs);
		if (isThenable(result)) {
			// 投递结果还没定论：**先不删件**。resolve 才算投出去（删件 + delivered++），
			// reject 则死信（`.rejected`）+ 记 error（不放回，见 `deadLetterRejected()`）。必须挂上 `.then/.catch`，不能留下
			// unhandled rejection；也不 await —— `drainInbox()` 的返回仍是同步语义，
			// 这一批**不计入**本轮返回值（delivered 只在实际 resolve 后 +1）。
			for (const f of consumed) ctx.pendingAsync.add(f);
			const consumedIds = new Set<string>();
			for (const f of consumed) {
				const id = messageIdOf(messageByFile.get(f));
				if (!id) continue;
				ctx.pendingIds.add(id);
				consumedIds.add(id);
			}
			void result.then(
				() => {
					for (const f of consumed) ctx.pendingAsync.delete(f);
					commitDelivered(ctx, text, attachments, from, consumed, deliverAs);
					// 副本跟着这一批的结论走：台账已记这个 id ⇒ 扣下（duplicate-id），不再等下一轮。
					for (const held of heldDuplicates) {
						const id = messageIdOf(held.message);
						if (id && consumedIds.has(id)) resolveHeldDuplicate(ctx, held);
					}
				},
				(error: unknown) => {
					for (const f of consumed) ctx.pendingAsync.delete(f);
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
							if (id) ctx.rejectedIds.add(id);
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
						if (id && consumedIds.has(id)) resolveHeldDuplicate(ctx, held);
					}
				},
			);
			return true; // 同步口径：还没有失败，后面几条照发
		}
		commitDelivered(ctx, text, attachments, from, consumed, deliverAs);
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
}

/** 按 `planDelivery()` 的结果投递 / 扣件 / 处理同批重复 / 放回本轮没投出去的认领件。 */
function deliverPlan(ctx: DeliverContext, plan: DeliveryPlan): number {
	const { deps, inboxDir, claimedByFile, heldDuplicates } = ctx;
	for (const it of plan.dropped) {
		const claimed = claimedByFile.get(it.file);
		if (!claimed) continue;
		dropClaimed(inboxDir, claimed, it.file);
		logLine("dropped", { pid: process.pid, file: it.file, reason: it.reason, attachments: it.attachments });
	}
	for (let i = 0; i < plan.singles.length; i++) {
		const it = plan.singles[i];
		const raw = String(it.message.text ?? "").trim();
		const lines = [raw ? tagMessage(raw, "mailbox") : raw];
		const files = [it.file];
		const deliverAs = resolveDeliverAs(it.message);
		// 只合并相邻的纯文本回调；每件已过实例、有效期和幂等检查，成功后逐 ID 记账。
		if (isCompletion(it.message)) {
			while (i + 1 < plan.singles.length) {
				const next = plan.singles[i + 1];
				if (!isCompletion(next.message)) break;
				lines.push(tagMessage(String(next.message.text ?? "").trim(), "mailbox"));
				files.push(next.file);
				i++;
			}
		}
		const attachments = Array.isArray(it.message.attachments) ? it.message.attachments : [];
		const from = files.length > 1 ? "completion" : it.message.from ?? "";
		if (!deliverClaimed(ctx, lines.join("\n"), attachments, from, files, deliverAs)) break;
	}
	if (plan.merged) {
		// 合并批的时机由 planDelivery() 按保守口径算好（批里有一条 followUp ⇒ 整批 followUp，全 steer 才 steer）：
		// 不能让同批晚到的一条 timer(steer) 把 handoff 的「等本轮收尾」抬成「插进当前轮」。
		deliverClaimed(ctx, plan.merged.text, plan.merged.attachments, "pi-auto", plan.merged.files, plan.merged.deliverAs);
	}
	// 同批同 id 的第二份：第一份投成功（台账已有这个 id）才当重复扣下；第一份失败就放回 ——
	// 反过来先扣副本的话，第一份一失败这条消息就彻底没了。第一份**还没定论**（异步在飞）时
	// 这一份也不能动：放回就等于下一轮把可能已入队的正文再发一遍（2026-12-09 review F2）。
	for (const held of heldDuplicates) {
		const id = messageIdOf(held.message);
		if (id && ctx.pendingIds.has(id)) {
			ctx.pendingHeld.add(held.file);
			continue;
		}
		resolveHeldDuplicate(ctx, held);
	}
	// 已经认领但这一轮没投出去（send 失败 break / 合并失败）的，一律放回：
	// 否则它们以 `.json.delivering` 留在磁盘上，扫描只看 `*.json` ⇒ 消息永久丢失。
	// 例外：`pendingAsync` / `pendingHeld` 里的件在等宿主的 promise，结果未定 —— 放回就成了重复投递。
	for (const [name, claimed] of claimedByFile) {
		if (ctx.pendingAsync.has(name)) continue;
		if (ctx.pendingHeld.has(name)) continue;
		if (!fs.existsSync(claimed)) continue;
		requeueClaimed(inboxDir, claimed, name);
	}
	return ctx.delivered;
}

/** 投递收件箱里所有消息；返回本轮投递条数。 */
export function drainInbox(deps: DrainDeps): number {
	const inboxDir = deps.inboxDir;
	const root = deps.root ?? mailboxRoot();
	try {
		collectInboxGarbage();
		collectPendingGarbage(root);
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
	const heldDuplicates: HeldDuplicate[] = [];
	const claimCtx: ClaimContext = { deps, inboxDir, ledger, batchIds, claimedByFile };
	for (const name of files.sort()) {
		const outcome = claimOne(name, claimCtx);
		if (outcome.kind === "item") {
			messageByFile.set(name, outcome.message);
			items.push({ file: name, message: outcome.message });
		} else if (outcome.kind === "held") {
			heldDuplicates.push({ file: name, claimed: claimedByFile.get(name) as string, message: outcome.message });
		}
	}
	if (!items.length) return 0;

	const plan = planDelivery(items);
	return deliverPlan(
		{
			deps,
			inboxDir,
			root,
			ledger,
			claimedByFile,
			messageByFile,
			heldDuplicates,
			delivered: 0,
			pendingAsync: new Set<string>(),
			pendingIds: new Set<string>(),
			pendingHeld: new Set<string>(),
			rejectedIds: new Set<string>(),
		},
		plan,
	);
}
