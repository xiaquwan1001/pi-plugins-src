// next/*.json 的数据契约。文件归属、读写、错误消息和展示策略都由调用方决定。
export const CHECKPOINT_STATUSES = Object.freeze(["pending", "doing", "done", "failed", "unverified"]);
export const CHECKPOINT_OPTIONAL_FIELDS = Object.freeze(["evidence", "commit", "verifiedBy", "at"]);

/** 单项解析：只报告首个坏字段。严格模式保留可选字符串原值，trim 模式仅收非空字符串。 */
export function parseCheckpoint(item, { optionalStrings = "strict" } = {}) {
	if (!item || typeof item !== "object" || Array.isArray(item)) return { invalid: "object" };
	if (typeof item.id !== "string" || !item.id.trim()) return { invalid: "id" };
	if (typeof item.title !== "string" || !item.title.trim()) return { invalid: "title" };
	if (!CHECKPOINT_STATUSES.includes(item.status)) return { invalid: "status" };
	const checkpoint = { id: item.id.trim(), title: item.title.trim(), status: item.status };
	for (const field of CHECKPOINT_OPTIONAL_FIELDS) {
		const value = item[field];
		if (value === undefined) continue;
		if (optionalStrings === "trim") {
			if (typeof value === "string" && value.trim()) checkpoint[field] = value.trim();
		} else {
			if (typeof value !== "string") return { invalid: field };
			checkpoint[field] = value;
		}
	}
	return { checkpoint };
}

/** 增量字段白名单：只保留合法检查点，缺省数组与显式 [] 不等价。 */
export function parseMarkerExtras(record, options) {
	const extras = {};
	if (typeof record.taskId === "string" && record.taskId.trim()) extras.taskId = record.taskId.trim();
	if (Number.isFinite(record.attempt)) extras.attempt = record.attempt;
	if (typeof record.stage === "string" && record.stage.trim()) extras.stage = record.stage.trim();
	if (Array.isArray(record.checkpoints)) {
		extras.checkpoints = [];
		for (const item of record.checkpoints) {
			const { checkpoint } = parseCheckpoint(item, options);
			if (checkpoint) extras.checkpoints.push(checkpoint);
		}
	}
	return extras;
}

/** 匹配 cwd 后的简报白名单；不转发进程身份、路径或未知字段。 */
export function projectNextMarker(record) {
	return {
		next: String(record.next ?? ""),
		todo: String(record.todo ?? ""),
		human: String(record.human ?? ""),
		at: String(record.at ?? ""),
		sessionId: String(record.sessionId ?? ""),
		...parseMarkerExtras(record),
	};
}
