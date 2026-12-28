import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { parseModelPolicy, type ModelPolicy } from "pi-auto-core/model-policy";

// No project-local discovery: only consult an absolute path explicitly set by the operator.
const resource = new URL("../../../resources/model-policy.json", import.meta.url);
const legacy = {
	enabled: "ENABLE", models: "MODELS", minUserTurns: "MIN_USER_TURNS", minAssistantTurns: "MIN_ASSISTANT_TURNS",
	minToolCalls: "MIN_TOOL_CALLS", handoffAssistantTurns: "HANDOFF_ROUNDS", handoffToolCalls: "HANDOFF_TOOL_CALLS",
	handoffContextTokens: "HANDOFF_TOKENS", maxAssistantTurns: "MAX_ROUNDS", maxToolCalls: "MAX_TOOL_CALLS",
	maxAutoContinue: "MAX_CONTINUE", blockCompaction: "BLOCK_COMPACT", redactSecrets: "REDACT",
	blockDuplicateDispatch: "DEDUPE_DISPATCH", autoHandoff: "AUTO_HANDOFF", steerOnUserInput: "STEER_ON_USER",
} as const;

/** Factory-time snapshot; reload to re-read. Invalid overrides never partially disable protection. */
export function resolveConfig(env = process.env, invalid = () => {}): ModelPolicy {
	let policy = parseModelPolicy(JSON.parse(readFileSync(resource, "utf8")));
	const file = env.PI_AUTO_MODEL_POLICY?.trim();
	if (file) {
		try {
			if (!isAbsolute(file)) throw new Error();
			const patch = JSON.parse(readFileSync(file, "utf8"));
			if (patch?.schemaVersion !== 1) throw new Error();
			policy = parseModelPolicy({ ...policy, ...patch });
		} catch { invalid(); }
	}
	for (const [key, suffix] of Object.entries(legacy)) {
		const raw = env["PI_ASTRA_GUARD_" + suffix]?.trim();
		if (!raw) continue;
		let value: boolean | string | string[] | number;
		if (key === "models") value = raw.split(",").map(s => s.trim()).filter(Boolean);
		else if (typeof policy[key as keyof ModelPolicy] === "string") value = /^(off|none|-)$/i.test(raw) ? "" : raw;
		else if (typeof policy[key as keyof ModelPolicy] === "boolean") {
			if (!/^(1|0|true|false|yes|no|on|off)$/i.test(raw)) continue;
			value = /^(1|true|yes|on)$/i.test(raw);
		} else value = Number(raw);
		try { policy = parseModelPolicy({ ...policy, [key]: value }); }
		catch { /* retain the last validated value, as in the legacy extension */ }
	}
	return policy;
}
