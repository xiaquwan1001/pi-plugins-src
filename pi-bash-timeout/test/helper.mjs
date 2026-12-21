// 测试夹具：临时 HOME / agentDir / 审计根 + 假 pi API + 假 ctx。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TIMEOUT_ENV_KEYS = [
	"PI_BASH_TIMEOUT_DEFAULT_SEC",
	"PI_BASH_TIMEOUT_MAX_SEC",
	"PI_BASH_TIMEOUT_LONG_SEC",
	"PI_BASH_IDLE_TIMEOUT_SEC",
	"PI_BASH_WARN_BEFORE_SEC",
	"PI_BASH_TIMEOUT_OFF",
	"PI_BASH_LONG",
];

export function makeSandbox() {
	const root = mkdtempSync(join(tmpdir(), "pi-bash-timeout-test-"));
	const home = join(root, "home");
	const agentDir = join(root, "agent");
	const state = join(root, "state-auto");
	const cwd = join(root, "proj");
	mkdirSync(home, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });

	const saved = new Map();
	const setEnv = (patch) => {
		for (const [key, value] of Object.entries(patch)) {
			if (!saved.has(key)) saved.set(key, process.env[key]);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
	const cleared = Object.fromEntries(TIMEOUT_ENV_KEYS.map((key) => [key, undefined]));
	setEnv({ HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_AUTO_AGENT_STATE: state, ...cleared });

	const auditFile = join(state, "audit.log");
	return {
		root,
		home,
		agentDir,
		state,
		cwd,
		auditFile,
		setEnv,
		readAudit() {
			if (!existsSync(auditFile)) return [];
			return readFileSync(auditFile, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line));
		},
		cleanup() {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(root, { recursive: true, force: true });
		},
	};
}

export function createFakePi({
	settings = {},
	bashSource = { path: "builtin:bash", source: "builtin", scope: "user", origin: "package" },
	omitBash = false,
	omitGetAllTools = false,
	registerToolThrows = false,
	registerToolNoop = false,
	registerToolSourcePath = "test:pi-bash-timeout",
} = {}) {
	const handlers = new Map();
	const tools = omitBash
		? []
		: [
				{
					name: "bash",
					description: "builtin bash",
					parameters: { type: "object", properties: {} },
					sourceInfo: bashSource,
				},
			];
	const registeredTools = [];
	const pi = {
		settings,
		tools,
		registeredTools,
		getSettings() {
			return settings;
		},
		getAllTools() {
			return tools.map((tool) => ({ ...tool }));
		},
		getActiveTools() {
			return tools.map((tool) => tool.name);
		},
		registerTool(definition) {
			registeredTools.push(definition);
			if (registerToolThrows) throw new Error("registerTool failed");
			if (registerToolNoop) return;
			const entry = {
				name: definition.name,
				description: definition.description,
				parameters: definition.parameters,
				promptGuidelines: definition.promptGuidelines,
				sourceInfo: {
					path: registerToolSourcePath,
					source: "local",
					scope: "user",
					origin: "package",
				},
			};
			const index = tools.findIndex((tool) => tool.name === definition.name);
			if (index >= 0) tools[index] = entry;
			else tools.push(entry);
		},
		on(event, handler) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(handler);
			return () => {};
		},
		async emit(event, payload, ctx) {
			let last;
			for (const handler of handlers.get(event) ?? []) {
				const result = await handler(payload, ctx);
				if (result !== undefined) last = result;
			}
			return last;
		},
	};
	if (omitGetAllTools) delete pi.getAllTools;
	return pi;
}

export function createCtx({
	sessionId = "sess-1",
	cwd = process.cwd(),
	notifications = [],
	statuses = [],
} = {}) {
	return {
		cwd,
		mode: "print",
		hasUI: false,
		sessionManager: {
			getSessionId: () => sessionId,
			getCwd: () => cwd,
			getSessionFile: () => undefined,
		},
		ui: {
			notify(message, level) {
				notifications.push({ message, level });
			},
			setStatus(key, text) {
				statuses.push({ key, text });
			},
		},
		notifications,
		statuses,
	};
}
