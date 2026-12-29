// pi-last-report service —— extension 与 taskboard 共用的只读读取面。
// 只读会话 JSONL；不启动 pi、不写盘、不发通知。
import { readSessionEntries, resolveSession, selectLastReport, truncateUtf8 } from "./last-report.mjs";

function failure(reason, message, details = {}) {
	return { ok: false, reason, message, ...details };
}

function validate(input) {
	const pick = input.pick ?? 1;
	const maxBytes = input.maxBytes ?? 65536;
	const truncate = input.truncate ?? "head";
	if (!Number.isInteger(pick) || pick < 1) return failure("invalid_params", "pick 需要正整数");
	if (!Number.isInteger(maxBytes) || maxBytes < 0) return failure("invalid_params", "maxBytes 需要非负整数");
	if (truncate !== "head" && truncate !== "tail") return failure("invalid_params", "truncate 只支持 head|tail");
	if (input.session !== undefined && typeof input.session !== "string") return failure("invalid_params", "session 需要字符串（id 前缀或路径）");
	if (input.cwd !== undefined && typeof input.cwd !== "string") return failure("invalid_params", "cwd 需要字符串");
	return { ok: true, pick, maxBytes, truncate };
}

/**
 * 读取最后一条正式汇报。返回的 `text` 是适合直接展示的正文（含 warning/hint），
 * `reportText` 是截断后的纯正文；结构化字段与 pi-last-report 工具 details 同形。
 */
export function readLastReport(input = {}) {
	const check = validate(input);
	if (!check.ok) return check;
	const env = input.env ?? process.env;
	const ownId = typeof input.ownSessionId === "string" && input.ownSessionId ? input.ownSessionId : null;
	const ownFile = typeof input.ownSessionFile === "string" && input.ownSessionFile ? input.ownSessionFile : null;
	const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : process.cwd();
	const resolved = resolveSession({
		session: typeof input.session === "string" && input.session.trim() ? input.session.trim() : undefined,
		cwd,
		env,
		excludeSessionIds: [...(Array.isArray(input.excludeSessionIds) ? input.excludeSessionIds : []), ...(ownId ? [ownId] : [])],
		excludeFiles: [...(Array.isArray(input.excludeFiles) ? input.excludeFiles : []), ...(ownFile ? [ownFile] : [])],
	});
	if (!resolved.ok) {
		// 保留 resolveSession 的原始 reason（self_session / session_ambiguous / session_not_found）：
		// 调用方（extension/CLI）按 reason 分支处理歧义候选，不能压成 session_not_found。
		const reason = resolved.reason;
		const message =
			reason === "self_session"
				? "拒绝读取当前会话自身；只读别的会话（请给其他 session 或 cwd）"
				: reason === "session_ambiguous"
					? `会话前缀命中 ${Array.isArray(resolved.candidates) ? resolved.candidates.length : 0} 个`
					: "找不到会话（给定 session 或 cwd）";
		return failure(reason, message, {
			...(Array.isArray(resolved.candidates) ? { candidates: resolved.candidates } : {}),
		});
	}
	let parsed;
	try {
		parsed = readSessionEntries(resolved.file);
	} catch (error) {
		return failure("io_error", `读取/解析会话失败：${error instanceof Error ? error.message : String(error)}`, {
			sessionId: resolved.sessionId,
			sessionFile: resolved.file,
		});
	}
	if (ownId && parsed.entries[0]?.id === ownId) {
		return failure("self_session", "会话头 id 等于当前会话；拒绝读取自身", { sessionId: resolved.sessionId, sessionFile: resolved.file });
	}
	const result = selectLastReport(parsed.entries, {
		pick: check.pick,
		strict: input.strict === true,
		allowDegraded: input.allowDegraded === true,
	});
	const warnings = [...(result.warnings ?? [])];
	if (parsed.badLines > 0) warnings.push(`badLines=${parsed.badLines}`);
	const tailSignals = [...(result.tailSignals ?? [])];
	if (parsed.incompleteTail && !tailSignals.includes("incompleteTail")) tailSignals.push("incompleteTail");
	const tailMayBeIncomplete = tailSignals.length > 0;
	const baseDetails = {
		sessionId: resolved.sessionId,
		sessionFile: resolved.file,
		badLines: parsed.badLines,
		tailMayBeIncomplete,
		tailSignals,
		warnings,
	};
	if (!result.ok) {
		return failure(result.reason, `无合格汇报${warnings.length ? `（warnings: ${warnings.join(", ")})` : ""}`, {
			...baseDetails,
			...(typeof result.candidates === "number" ? { candidates: result.candidates } : {}),
			...(result.compactionAt !== undefined ? { compactionAt: result.compactionAt } : {}),
			...(result.staleAfterCompaction !== undefined ? { staleAfterCompaction: result.staleAfterCompaction } : {}),
			...(result.skippedTail !== undefined ? { skippedTail: result.skippedTail } : {}),
		});
	}
	const cut = truncateUtf8(result.text, check.maxBytes, check.truncate);
	if (cut.truncated) warnings.push(`truncatedBytes=${cut.dropped}`);
	let text = cut.text;
	if (warnings.length > 0) text += `\n\n(pi-last-report warnings: ${warnings.join(", ")})`;
	if (tailMayBeIncomplete) {
		text += `\n\n(pi-last-report hint: 目标会话末尾可能被截断/不完整（${tailSignals.join(", ")}）；最新信息可能不在这条汇报里，可尝试 pick 更早的汇报或直接查看会话。)`;
	}
	return {
		...result,
		...baseDetails,
		ok: true,
		text,
		reportText: cut.text,
		// textBytes 保持原汇报正文（截断前）的 UTF-8 字节数（与 selectLastReport 同口径）；
		// 截断后的字节变化由 truncatedBytes 表示，展示正文的字符长度不复用该字段。
		truncated: cut.truncated,
		truncatedBytes: cut.dropped,
	};
}

