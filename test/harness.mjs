// Fake Pi host: enough of ExtensionAPI/ExtensionContext to exercise pi-nightly end-to-end.
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function createHost(extension, opts = {}) {
	const { cwd, sessionId = "sess-1", mode = "tui", immediate = false } = opts;
	const dir = mkdtempSync(join(tmpdir(), "pi-nightly-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.PI_AUTO_STATE_DIR = join(dir, "state", "auto");

	const registrations = { tools: {}, commands: {}, events: {} };
	const sent = [];
	const notes = [];
	const status = {};

	const api = {
		registerTool: (def) => {
			registrations.tools[def.name] = def;
		},
		registerCommand: (name, def) => {
			registrations.commands[name] = def;
		},
		on: (event, handler) => {
			(registrations.events[event] ??= []).push(handler);
		},
		sendUserMessage: (text, options) => {
			sent.push({ text, options });
			return Promise.resolve();
		},
	};

	const ctx = {
		cwd: cwd ?? join(dir, "work"),
		mode,
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionName: () => "test-session",
			getSessionFile: () => join(dir, "session.jsonl"),
			getCwd: () => ctx.cwd,
		},
		ui: {
			setStatus: (key, value) => {
				status[key] = value;
			},
			notify: (message, kind) => {
				notes.push({ message: String(message), kind });
			},
		},
		isIdle: () => true,
	};

	extension(api, { immediate });

	const call = async (event, payload = {}) => {
		const handlers = registrations.events[event] ?? [];
		const results = await Promise.all(handlers.map((h) => h(payload, ctx)));
		return results[0];
	};

	const readJson = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);

	return {
		dir,
		ctx,
		sent,
		notes,
		status,
		registrations,
		call,
		readJson,
		tool: (name, args = {}) => registrations.tools[name].execute("call-1", args, undefined, undefined, ctx),
		command: (name, args = "") => registrations.commands[name].handler(args, ctx),
		cleanup: () => {
			delete process.env.PI_CODING_AGENT_DIR;
			delete process.env.PI_NIGHTLY_STATE_DIR;
		delete process.env.PI_AUTO_STATE_DIR;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}
