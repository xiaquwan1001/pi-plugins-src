// Local shim for `openclaw/plugin-sdk/account-id` (OpenClaw 2026.12.3 / upstream 2.4.10).
// Mirrors normalizeAgentIdStrict + normalizeAccountId + isBlockedObjectKey:
// trim -> lowercase; valid id `[a-z0-9][a-z0-9_-]{0,63}` kept as-is; otherwise invalid runs
// collapse to "-", leading/trailing "-" stripped, capped at 64 chars. Unrepresentable or
// prototype-blocked ids fall back to "default".
const VALID_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const INVALID_CHARS_RE = /[^a-z0-9_-]+/g;
const LEADING_DASH_RE = /^-+/;
const TRAILING_DASH_RE = /-+$/;
const BLOCKED_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const DEFAULT_ACCOUNT_ID = "default";

export function normalizeOptionalAccountId(value) {
	const trimmed = (value ?? "").trim();
	const lower = trimmed.toLowerCase();
	let normalized;
	if (VALID_ID_RE.test(trimmed)) {
		normalized = lower;
	} else {
		normalized = lower.replace(INVALID_CHARS_RE, "-").replace(LEADING_DASH_RE, "").replace(TRAILING_DASH_RE, "").slice(0, 64);
	}
	if (!normalized || BLOCKED_OBJECT_KEYS.has(normalized)) return undefined;
	return normalized;
}

export function normalizeAccountId(value) {
	return normalizeOptionalAccountId(value) ?? DEFAULT_ACCOUNT_ID;
}
