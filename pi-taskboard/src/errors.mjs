// errors.mjs —— 统一错误形状：{ok:false, code, reason, message, exitCode}。
export function fail(reason, message, exitCode = 3, extra = {}) {
	return { ok: false, reason, message, exitCode, ...extra };
}

export function inputError(reason, message) {
	return fail(reason, message, 2);
}

export function stateError(reason, message, extra = {}) {
	return fail(reason, message, 3, extra);
}

export function envError(reason, message) {
	return fail(reason, message, 4);
}

// Retired selectors must never fall through to the whole task (especially with --force).
export function hasMemberInput(...sources) {
	return sources.some(s => s?.member !== undefined || s?.members !== undefined || s?.memberId !== undefined || s?.["member-id"] !== undefined);
}

export function retiredMembers() {
	return inputError("members-retired", "Member slots are read-only. Use separate tasks with dependencies; finish legacy slots with the previous writer.");
}
