// 测试夹具：把 pi-auto-boot 扩展入口装到一份假 pi API 上，共用临时 HOME/状态根。
// 唤醒由插件消息触发；只把真正请求唤醒的消息记入 sent。
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import registerBoot from "../extensions/pi-auto-boot.ts";

/** 子代理宿主注入的 env 一律清掉（本仓扩展在子进程里故意不参与）。 */
const CHILD_ENVS = [
	"PI_SUBAGENT_CHILD",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_SUBAGENT_DEPTH",
	"PI_FABRIC_DEPTH",
	"PI_FABRIC_AGENT_NAME",
	"PI_ASYNC_NATIVE_RUNNER",
];

/** 每个用例自己负责的 env（cleanup 里统一删）。 */
const OWN_ENVS = [
	"PI_AUTO_AGENT_STATE",
	"PI_CODING_AGENT_DIR",
	"PI_AUTO_WAKE_MS",
	"PI_HUB",
	"PI_BOOT",
	"PI_HUB_BOOT",
	"PI_BOOT_SESSION",
	"PI_BOOT_SESSION_ID",
];

export function createBootHost({
	cwd = "/tmp/proj-boot",
	sessionId = "sess-1",
	confirm = async () => true,
	input = async () => undefined,
} = {}) {
	for (const key of [...CHILD_ENVS, ...OWN_ENVS]) delete process.env[key];
	const dir = mkdtempSync(join(tmpdir(), "pi-auto-boot-host-"));
	mkdirSync(dir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.PI_AUTO_AGENT_STATE = join(dir, "state", "auto");
	// 默认不攒批：每条唤醒下一个 tick 就投，用例用 waitFor 等。
	process.env.PI_AUTO_WAKE_MS = "0";

	const events = {};
	const commands = {};
	const notifies = [];
	const confirms = [];
	const inputs = [];
	const sent = [];
	const api = {
		on: (event, handler) => ((events[event] ??= []).push(handler), undefined),
		registerCommand: (name, def) => (commands[name] = def),
		sendMessage: (message, opts) => {
			if (message.customType === "pi-auto:wake" && message.display && opts?.triggerTurn && opts.deliverAs === "steer") {
				sent.push({ text: message.content, opts });
			}
		},
		sendUserMessage: (text, opts) => {
			if (!text.startsWith("/")) throw new Error("Auto wake must not use the user queue");
			sent.push({ text, opts });
			return undefined;
		},
	};
	const ctx = {
		cwd,
		sessionManager: {
			getSessionId: () => sessionId,
			getCwd: () => cwd,
			getSessionFile: () => join(dir, "s.jsonl"),
			getHeader: () => ({ type: "session", version: 3, id: sessionId, cwd, parentSession: null }),
		},
		ui: {
			setStatus: () => undefined,
			notify: (message, level) => notifies.push({ message, level }),
			confirm: async (title, message) => {
				confirms.push({ title, message });
				return await confirm(title, message);
			},
			input: async (title, placeholder) => {
				inputs.push({ title, placeholder });
				return await input(title, placeholder);
			},
		},
		isIdle: () => true,
	};
	registerBoot(api);

	const emit = async (event, payload = {}) => {
		const results = [];
		for (const h of events[event] ?? []) results.push(await h(payload, ctx));
		return results;
	};

	return {
		dir,
		ctx,
		commands,
		notifies,
		confirms,
		inputs,
		sent,
		/** 被叫醒的消息（排除 `/handoff-new` 这类控制命令）。 */
		woken: () => sent.filter((m) => !m.text.startsWith("/")),
		emit,
		/** `session_start`：默认不带 reason；用例要判闸就传 `{reason:"startup"}`。 */
		boot: (payload = {}) => emit("session_start", payload),
		shutdown: (reason = "quit") => emit("session_shutdown", { reason }),
		cleanup: ({ keepFiles = false } = {}) => {
			void emit("session_shutdown", { reason: "quit" }).catch(() => undefined);
			for (const key of [...CHILD_ENVS, ...OWN_ENVS]) delete process.env[key];
			if (!keepFiles) rmSync(dir, { recursive: true, force: true });
		},
	};
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 等一个条件成立（最多 timeoutMs），避免用长 sleep 猜时序。 */
export async function waitFor(fn, { timeoutMs = 2_000, stepMs = 5 } = {}) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await fn()) return true;
		await sleep(stepMs);
	}
	return false;
}
