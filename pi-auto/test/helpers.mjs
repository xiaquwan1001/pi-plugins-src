// 测试夹具：把两个扩展入口装到同一份假 pi API 上，共用一套临时 HOME/状态根/信箱。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import registerJobs from "../extensions/pi-auto-jobs.ts";
import registerSession from "../extensions/pi-auto-session.ts";
import { mailboxRoot, statePath } from "../src/state.ts";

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
	"PI_MAILBOX_DIR",
	"PI_AUTO_MAILBOX_DIR",
	"PI_WECHAT_MAILBOX",
	"PI_AUTO_AGENT_STATE",
	"PI_CODING_AGENT_DIR",
	"PI_AUTO_SESSION_ID",
	"PI_AUTO_DEFAULT_ON",
	"PI_AUTO_NUDGE_DELAY_MS",
	"PI_AUTO_NUDGE_MAX",
	"PI_AUTO_NUDGE_ON_ABORT",
	"PI_AUTO_BG_POLL_MS",
	"PI_AUTO_ACTIVITY_TOUCH_MS",
	"PI_AUTO_IDLE_NUDGE",
	"PI_AUTO_IDLE_NUDGE_MAX",
	"PI_AUTO_HANDOFF",
	"PI_AUTO_HANDOFF_AT",
	"PI_AUTO_HANDOFF_COOLDOWN_MS",
	"PI_AUTO_NIGHT_REMIND",
];

export function createHost({
	boot = false,
	cwd = "/tmp/proj-a",
	sessionId = "sess-1",
	firstRun = false,
	defaultOn = false,
	dir: reuseDir = null,
	nudgeDelayMs = "5",
} = {}) {
	for (const key of [...CHILD_ENVS, ...OWN_ENVS]) delete process.env[key];
	const dir = reuseDir ?? mkdtempSync(join(tmpdir(), "pi-auto-"));
	mkdirSync(dir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.PI_AUTO_AGENT_STATE = join(dir, "state", "auto");
	process.env.PI_MAILBOX_DIR = join(dir, "mailbox");
	process.env.PI_AUTO_NUDGE_DELAY_MS = nudgeDelayMs;
	if (!firstRun) {
		mkdirSync(process.env.PI_AUTO_AGENT_STATE, { recursive: true });
		writeFileSync(
			join(process.env.PI_AUTO_AGENT_STATE, "config.json"),
			`${JSON.stringify({ version: 1, installedAt: new Date(0).toISOString(), defaultOn })}`,
		);
	}
	if (boot) process.env.PI_AUTO_SESSION_ID = "pi-auto-proj-a-1";

	const events = {};
	const tools = {};
	const commands = {};
	const status = {};
	const notifies = [];
	const sent = [];
	const usage = { percent: null };
	const api = {
		registerTool: (def) => (tools[def.name] = def),
		registerCommand: (name, def) => (commands[name] = def),
		on: (event, handler) => ((events[event] ??= []).push(handler), undefined),
		sendUserMessage: (text, opts) => {
			sent.push({ text, opts });
			return Promise.resolve();
		},
	};
	const ctx = {
		cwd,
		mode: "tui",
		sessionManager: { getSessionId: () => sessionId, getCwd: () => cwd },
		ui: { setStatus: (k, v) => (status[k] = v), notify: (text, level) => notifies.push({ text, level }) },
		isIdle: () => true,
		getContextUsage: () =>
			usage.percent === null
				? { tokens: null, contextWindow: 200_000, percent: null }
				: { tokens: Math.round((200_000 * usage.percent) / 100), contextWindow: 200_000, percent: usage.percent },
	};
	registerSession(api);
	registerJobs(api);

	const emit = async (event, payload = {}) => {
		const results = [];
		for (const h of events[event] ?? []) results.push(await h(payload, ctx));
		return results;
	};

	return {
		dir,
		ctx,
		tools,
		commands,
		status,
		sent,
		notifies,
		setPercent: (p) => {
			usage.percent = p;
		},
		emit,
		callTool: (name, args) => tools[name].execute("call-1", args, undefined, undefined, ctx),
		boot: () => emit("session_start", {}),
		settle: (outcome = "completed") => emit("agent_before_settle", { outcome }),
		settled: (aborted = false) => emit("agent_settled", { aborted }),
		turnEnd: (outcome = "completed") => emit("turn_end", { outcome }),
		shutdown: (reason = "quit") => emit("session_shutdown", { reason }),
		state: () => JSON.parse(readFileSync(statePath(process.pid), "utf8")),
		audit: () => {
			const f = join(dir, "state", "auto", "audit.log");
			return existsSync(f) ? readFileSync(f, "utf8") : "";
		},
		inbox: () => {
			const real = join(mailboxRoot(), "inbox", String(process.pid));
			return existsSync(real)
				? readdirSync(real)
						.filter((f) => f.endsWith(".json"))
						.map((f) => JSON.parse(readFileSync(join(real, f), "utf8")))
				: [];
		},
		cleanup: ({ keepFiles = false } = {}) => {
			void emit("session_shutdown", { reason: "quit" }).catch(() => undefined);
			for (const key of [...CHILD_ENVS, ...OWN_ENVS]) delete process.env[key];
			if (!keepFiles) rmSync(dir, { recursive: true, force: true });
		},
	};
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 等一个条件成立（最多 timeoutMs），避免用长 sleep 猜时序。 */
export async function waitFor(fn, { timeoutMs = 2_000, stepMs = 10 } = {}) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await fn()) return true;
		await sleep(stepMs);
	}
	return false;
}
