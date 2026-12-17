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
