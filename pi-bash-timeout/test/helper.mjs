// 测试夹具：临时 HOME / agentDir / 审计根 + 假 pi API + 假 ctx。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TIMEOUT_ENV_KEYS = [
	"PI_BASH_TIMEOUT_DEFAULT_SEC",
	"PI_BASH_TIMEOUT_MAX_SEC",
	"PI_BASH_TIMEOUT_LONG_SEC",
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

export function createFakePi({ settings = {} } = {}) {
	const handlers = new Map();
	return {
		getSettings() {
			return settings;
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
}

export function createCtx({ sessionId = "sess-1", cwd = process.cwd(), notifications = [] } = {}) {
	return {
		cwd,
		mode: "print",
		hasUI: false,
		sessionManager: {
			getSessionId: () => sessionId,
			getCwd: () => cwd,
		},
		ui: {
			notify(message, level) {
				notifications.push({ message, level });
			},
		},
		notifications,
	};
}
