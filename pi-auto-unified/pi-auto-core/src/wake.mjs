/**
 * 进程内投递（pi-auto 家族唯一的「叫醒本会话」出口）。
 *
 * 合并：50ms 窗口内到达的多条合成一次注入（`PI_AUTO_WAKE_MS` 可调，0 = 每个 tick 立即）。
 * `dedupeKey` 相同的队列内只留一条，但**正文合并保留**（按到达顺序拼接，不丢前一条的 note）；
 * `deliverAs` 取保守口径（任一条 followUp ⇒ 整批 followUp）。
 */
import { mergeBatch } from "pi-plugin-kit";

import { audit } from "./paths.mjs";
import { once } from "./schedule.mjs";

const DEFAULT_COALESCE_MS = 50;

export function coalesceMs(env = process.env) {
	const raw = (env.PI_AUTO_WAKE_MS ?? "").trim();
	if (!raw) return DEFAULT_COALESCE_MS;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? n : DEFAULT_COALESCE_MS;
}

/** 同批消息的注入正文；单条原样，多条加一行「汇总」抬头；合并/去重由 kit `mergeBatch()` 唯一实现。 */
export function mergeWakes(list) {
	const { merged, batch } = mergeBatch(list, {
		isSource: () => true,
		keyOf: (m) => m.dedupeKey,
		textOf: (m) => m.text,
		deliverAsOf: (m) => m.deliverAs,
	});
	if (merged) return { text: merged.text, deliverAs: merged.deliverAs };
	return { text: batch[0]?.text ?? "", deliverAs: batch[0]?.deliverAs ?? "steer" };
}

/** 同 key 多次入队：保留前一条并追加后一条正文（顺序 = 到达顺序）。 */
function mergeSameKey(prev, next) {
	const text = `${prev.text}\n\n${next.text}`;
	const followUp = prev.deliverAs === "followUp" || next.deliverAs === "followUp";
	return {
		...prev,
		text,
		deliverAs: followUp ? "followUp" : (prev.deliverAs ?? next.deliverAs),
		kind: prev.kind ?? next.kind,
		cwd: prev.cwd ?? next.cwd,
	};
}

export function createWaker(send, opts = {}) {
	const windowMs = opts.coalesceMs ?? coalesceMs();
	const queue = new Map();
	let handle;
	let seq = 0;

	const keyOf = (m) => (m.dedupeKey ? `k:${m.dedupeKey}` : `s:${++seq}`);
	const reportError = (error) => {
		(opts.onError ?? ((e) => audit({ kind: "wake-failed", error: String(e) })))(error);
	};

	const flush = () => {
		if (handle) {
			clearTimeout(handle);
			handle = undefined;
		}
		if (!queue.size) return 0;
		const list = [...queue.values()];
		queue.clear();
		const { text, deliverAs } = mergeWakes(list);
		const delivered = () =>
			audit({
				kind: "wake-delivered",
				n: list.length,
				kinds: list.map((m) => m.kind ?? "null"),
				deliverAs: deliverAs ?? "steer",
				cwd: list[0]?.cwd ?? null,
			});
		let result;
		try {
			result = send(text, { deliverAs });
		} catch (error) {
			reportError(error);
			return 0;
		}
		// 宿主返回 thenable（异步投递）：不改变 flush() 的同步签名；结果未知时不计成功，
		// 只有 resolve 后才写 wake-delivered，rejection 走 onError 且不记成功审计。
		if (result && typeof result.then === "function") {
			Promise.resolve(result).then(
				() => delivered(),
				(error) => {
					try {
						reportError(error);
					} catch {
						/* 兜底回调自己抛错也不许变成未处理拒绝 */
					}
				},
			);
			return 0;
		}
		delivered();
		return list.length;
	};

	const schedule = () => {
		if (handle) return;
		handle = once(windowMs, () => {
			handle = undefined;
			flush();
		});
	};

	return {
		wake(message) {
			if (!message.text?.trim()) return;
			const key = keyOf(message);
			const prev = queue.get(key);
			queue.set(key, prev ? mergeSameKey(prev, message) : message);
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
