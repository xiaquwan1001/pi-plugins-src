/**
 * 进程内投递（pi-auto 唯一的「叫醒本会话」出口）。
 *
 * 为什么不用文件信箱：1.0 把每条唤醒写进 `inbox/<pid>/*.json`，等 pi-mailbox 4s 轮询注入 ——
 * 没装 pi-mailbox 就一条也到不了（而 package.json 从没声明它）。本进程自己就有
 * `pi.sendUserMessage`，同一个会话不需要绕一圈磁盘。
 *
 * 跨进程投递（外部脚本/微信网关/只读跟随）仍然是 pi-mailbox 的职责，本文件不碰信箱。
 *
 * 合并：50ms 窗口内到达的多条合成一次注入（`PI_AUTO_WAKE_MS` 可调，0 = 每个 tick 立即）。
 * `dedupeKey` 相同的队列内只留最新一条；`deliverAs` 取保守口径（任一条 followUp ⇒ 整批 followUp）。
 */
import { mergeBatch } from "pi-plugin-kit";

import { audit } from "./paths.ts";
import { once } from "./schedule.ts";

export type WakeKind = "timer" | "bg" | "idle" | "nudge" | "handoff" | "night" | "boot";
export type DeliverAs = "steer" | "followUp";

export interface WakeMessage {
	text: string;
	kind?: WakeKind;
	/** 这条唤醒属于哪个工作目录（`auto_switch off` 按它清场）。 */
	cwd?: string;
	/** 同一 key 的待投递消息就地替换：一次工作只叫一次。 */
	dedupeKey?: string;
	/** 投递时机：一律 steer（插入当前循环）。followUp 会排在长活儿后面，持续工作的会话会一直收不到。 */
	deliverAs?: DeliverAs;
}

export type SendUserMessage = (text: string, options: { deliverAs: DeliverAs }) => void;

export interface Waker {
	/** 排一条唤醒（合并窗口到点统一投递）。 */
	wake(message: WakeMessage): void;
	/** 立即投递队列里的全部消息，返回投递条数。 */
	flush(): number;
	/** 扣下未投递的消息（`off` 清场）：给 cwd 就只清这个目录的。 */
	clear(cwd?: string): number;
	/** 队列快照（测试/状态用）。 */
	pending(): WakeMessage[];
	dispose(): void;
}

const DEFAULT_COALESCE_MS = 50;

export function coalesceMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = (env.PI_AUTO_WAKE_MS ?? "").trim();
	if (!raw) return DEFAULT_COALESCE_MS;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? n : DEFAULT_COALESCE_MS;
}

/** 同批消息的注入正文；单条原样，多条加一行「汇总」抬头（文案与 pi-mailbox 的合并口径同名）。
 * 合并/去重的规则本身在 `pi-plugin-kit` 的 `mergeBatch()`（S1 单点化：pi-mailbox 的 `planDelivery()`
 * 走同一个函数）；本函数只负责把队列条目喂进去、把结果翻译成一次注入。
 */
export function mergeWakes(list: WakeMessage[]): { text: string; deliverAs: DeliverAs } {
	// 单条也**必须**带 deliverAs：pi 在 agent 正在 streaming 时要求 streamingBehavior，
	// 缺了会抛 "Agent is already processing..."（定时器/后台命令恰好在长回合里到点，正好踩这一条）。
	const { merged, batch } = mergeBatch(list, {
		isSource: () => true,
		keyOf: (m) => m.dedupeKey,
		textOf: (m) => m.text,
		deliverAsOf: (m) => m.deliverAs,
	});
	if (merged) return { text: merged.text, deliverAs: merged.deliverAs };
	// 只剩一条（或空批）：原样投，不加抬头（兼容老断言/老日志）
	return { text: batch[0]?.text ?? "", deliverAs: batch[0]?.deliverAs ?? "steer" };
}

export function createWaker(
	send: SendUserMessage,
	opts: { coalesceMs?: number; onError?: (error: unknown) => void } = {},
): Waker {
	const windowMs = opts.coalesceMs ?? coalesceMs();
	const queue = new Map<string, WakeMessage>();
	let handle: ReturnType<typeof setTimeout> | undefined;
	let seq = 0;

	const keyOf = (m: WakeMessage): string => (m.dedupeKey ? `k:${m.dedupeKey}` : `s:${++seq}`);

	const flush = (): number => {
		if (handle) {
			clearTimeout(handle);
			handle = undefined;
		}
		if (!queue.size) return 0;
		const list = [...queue.values()];
		queue.clear();
		const { text, deliverAs } = mergeWakes(list);
		try {
			send(text, { deliverAs });
		} catch (error) {
			// 会话已经关掉/宿主拒绝：记一笔，不让定时器回调抛出去
			(opts.onError ?? ((e: unknown) => audit({ kind: "wake-failed", error: String(e) })))(error);
			return 0;
		}
		audit({
			kind: "wake-delivered",
			n: list.length,
			kinds: list.map((m) => m.kind ?? "null"),
			deliverAs: deliverAs ?? "steer",
			cwd: list[0]?.cwd ?? null,
		});
		return list.length;
	};

	const schedule = (): void => {
		if (handle) return;
		handle = once(windowMs, () => {
			handle = undefined;
			flush();
		});
	};

	return {
		wake(message) {
			if (!message.text?.trim()) return;
			queue.set(keyOf(message), message);
			schedule();
		},
		flush,
		clear(cwd) {
			let removed = 0;
			for (const [key, m] of [...queue]) {
				if (cwd !== undefined && m.cwd !== undefined && m.cwd !== cwd) continue;
				queue.delete(key);
				removed += 1;
			}
			if (!queue.size && handle) {
				clearTimeout(handle);
				handle = undefined;
			}
			return removed;
		},
		pending() {
			return [...queue.values()];
		},
		dispose() {
			if (handle) {
				clearTimeout(handle);
				handle = undefined;
			}
			queue.clear();
		},
	};
}
