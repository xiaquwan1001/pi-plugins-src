// Shared by the pure Node CLI (offline resume) and the receiver (live and pending).
import { MESSAGE_ID_MAX } from "../contract.mjs";

/** 一条消息的幂等键；缺失/写错（非字符串、空、超过 `MESSAGE_ID_MAX`）一律当没写 —— 不去重，但也不丢件。 */
export function messageIdOf(message) {
	if (typeof message?.id !== "string") return undefined;
	const id = message.id.trim();
	return id && id.length <= MESSAGE_ID_MAX ? id : undefined;
}

/** 仅按来源和稳定投递 ID 识别纯文本完成回调，不从正文猜测，也不匹配复用 kickoff。 */
export function isCompletion(message) {
	const id = messageIdOf(message);
	if (!id || message.attachments?.length) return false;
	return (message.from === "pi-peer-agent" && id.startsWith("peer-agent:done:")) ||
		(message.from === "taskboard" && /^taskboard:.+:\d+:(done|failed|blocked|cancelled|review-required|follow-up|todo):v\d+$/.test(id));
}
