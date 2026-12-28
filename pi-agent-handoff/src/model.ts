import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Session-local marker passed by newSession.setup to the replacement extension instance. */
export const HANDOFF_MODEL_ENTRY = "pi-agent-handoff:model";

/** Split only the provider prefix: an ID may itself contain slashes (e.g. on OpenRouter). */
export function parseHandoffModel(value: unknown): { provider: string; id: string } | undefined {
	const match = typeof value === "string" ? /^([\w][\w.-]*)\/([^\s\x00-\x1f\x7f]+)$/u.exec(value.trim()) : null;
	return match ? { provider: match[1], id: match[2] } : undefined;
}

export function findHandoffModel(registry: Pick<ExtensionContext["modelRegistry"], "find"> | undefined, value: string) {
	const target = parseHandoffModel(value);
	return target && registry?.find(target.provider, target.id);
}

/** Hub can echo a qualified string or Pi's { provider, id } object. */
export function matchesHandoffModel(actual: unknown, requested: string): boolean {
	if (typeof actual === "string") return actual === requested;
	const target = parseHandoffModel(requested);
	return target !== undefined && actual !== null && typeof actual === "object" && "provider" in actual && "id" in actual &&
		actual.provider === target.provider && actual.id === target.id;
}
