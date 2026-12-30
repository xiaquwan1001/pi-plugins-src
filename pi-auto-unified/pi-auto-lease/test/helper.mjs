// 测试夹具：把唯一扩展入口装到一份假 pi API 上，共用一套临时 HOME/状态根。
// 唤醒由插件消息触发；只把真正请求唤醒的消息记入 sent。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import registerAuto from "../../pi-auto/extensions/pi-auto.ts";
import registerTimer from "../../pi-auto-timer/extensions/pi-auto-timer.ts";
import registerBg from "../../pi-auto-bg/extensions/pi-auto-bg.ts";
import registerLease from "../extensions/pi-auto-lease.ts";
import { statePath } from "../../pi-auto/src/contract.ts";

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
	"PI_AUTO_AGENT_STATE",
	"PI_CODING_AGENT_DIR",
	"PI_AUTO_DEFAULT_ON",
	"PI_AUTO_NUDGE_DELAY_MS",
	"PI_AUTO_NUDGE_MAX",
	"PI_AUTO_NUDGE_ON_ABORT",
	"PI_ERROR_NUDGE",
	"PI_ERROR_NUDGE_GATEWAY_DELAY_MS",
	"PI_AUTO_BG_POLL_MS",
	"PI_AUTO_ACTIVITY_TOUCH_MS",
	"PI_AUTO_IDLE_NUDGE",
	"PI_AUTO_IDLE_NUDGE_MAX",
	"PI_AUTO_LOOP",
	"PI_AUTO_HANDOFF",
	"PI_AUTO_HANDOFF_AT",
	"PI_AUTO_HANDOFF_COOLDOWN_MS",
	"PI_AUTO_NIGHT_REMIND",
	"PI_AUTO_WAKE_MS",
	// 等待件心跳（lease）：hub 端点与令牌、心跳间隔（用例自己设，cleanup 统一删）
	"PI_HUB_URL",
	"PI_HUB_TOKEN",
	"PI_AUTO_LEASE_MS",
	// 开机会话干完播报的发送口（用例用假 CLI 脚本，不真起网关）
	"PI_AUTO_WECHAT_CLI",
	"FAKE_GW_LOG",
	"FAKE_GW_TEXT",
	// 开机简报的位（由启动方注入；用例自己设，cleanup 统一删）
	"PI_HUB",
	"PI_BOOT",
	"PI_HUB_BOOT",
	"PI_BOOT_SESSION",
	"PI_BOOT_SESSION_ID",
];

export function createHost({
	cwd = "/tmp/proj-a",
	sessionId = "sess-1",
	/** 新会话头里的血缘字段（`/fork`、交棒 `newSession({parentSession})`）；人类 `/new` 是空。 */
	parentSession = null,
	on = true,
	/** 错误轻推口径；现有用例默认按旧的 auto 行为跑，默认关的用例传 null。 */
	errorNudge = "auto",
	/** 交接线提醒模式；现有用例默认按旧的 remind 行为跑，默认关的用例传 null。 */
	handoff = "remind",
	/** 旧 idle 轻推仍是显式 opt-in：既有用例默认给 5m；但只在 loop 开着时生效（idle 用例配 loop:"on"），默认关闭用例传 null。 */
	idleNudge = "5m",
	/** 最简 loop：默认 off；idle 旧路径用例传 "on"，loop 用例传 "on"，阴性对照传 "off"（或 null 不设）。 */
	loop = "off",
	dir: reuseDir = null,
	nudgeDelayMs = "5",
	wakeMs = "0",
	commands = [],
	isIdle = () => true,
	/** `/handoff-new` 派发同步抛（真实宿主会在会话已关/拒收时抛；夹具默认不抛）。 */
	handoffThrow = false,
	/**
	 * 模拟宿主「会话已换/扩展已 reload 之后旧 ctx 变毒」：`makeStale()` 之后任何 `ctx.cwd`/`ctx.ui`/
	 * `ctx.sessionManager` 访问都抛（真实宿主抛的是致命错误、会杀进程）。用于证明定时器残留不会带崩进程。
	 */
	staleCtx = false,
	/** 宿主运行模式（`ctx.mode`）：`tui` 以外（rpc/print/json）交棒通道不可用。 */
	mode = "tui",
	/**
	 * 假 provider（交接实现注册在 `globalThis[Symbol.for("pi.handoff.provider")]`）。
	 * `null`（默认）= 没装交接插件 ⇒ capability 报 `no-provider`；
	 * 传对象时两个方法都可省，默认「tui 可用 + 提交成功」。
	 */
	provider = null,
} = {}) {
	for (const key of [...CHILD_ENVS, ...OWN_ENVS]) delete process.env[key];
	const dir = reuseDir ?? mkdtempSync(join(tmpdir(), "pi-auto-lease-"));
	mkdirSync(dir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.PI_AUTO_AGENT_STATE = join(dir, "state", "auto");
	process.env.PI_AUTO_NUDGE_DELAY_MS = nudgeDelayMs;
	// 默认不攒批：每条唤醒下一个 tick 就投，用例用 waitFor 等（攒批用例传 wakeMs）
	process.env.PI_AUTO_WAKE_MS = wakeMs;
	if (idleNudge !== null) process.env.PI_AUTO_IDLE_NUDGE = idleNudge;
	if (loop !== null) process.env.PI_AUTO_LOOP = loop;
	process.env.PI_AUTO_DEFAULT_ON = on ? "1" : "0";
	if (errorNudge !== null) process.env.PI_ERROR_NUDGE = errorNudge;
	if (handoff !== null) process.env.PI_AUTO_HANDOFF = handoff;

	const events = {};
	const tools = {};
	const registeredCommands = {};
	const status = {};
	const notifies = [];
	const sent = [];
	const usage = { percent: null };
	const commandList = [...commands];

	const providerCalls = { capability: [], submit: [] };
	const HANDOFF_KEY = Symbol.for("pi.handoff.provider");
	if (provider) {
		const capability = provider.capability ?? (() => ({ available: true, mode: "tui", provider: "fake" }));
		const submit = provider.submit ?? (() => ({ ok: true, briefBytes: 1024, briefFile: "/tmp/brief.md" }));
		globalThis[HANDOFF_KEY] = {
			version: 1,
			capability: (ctx) => {
				providerCalls.capability.push(ctx);
				return capability(ctx);
			},
			submit: (ctx, input) => {
				providerCalls.submit.push({ ctx, input });
				return submit(ctx, input);
			},
		};
	} else {
		delete globalThis[HANDOFF_KEY];
	}

	const api = {
		registerTool: (def) => (tools[def.name] = def),
		registerCommand: (name, def) => (registeredCommands[name] = def),
		on: (event, handler) => ((events[event] ??= []).push(handler), undefined),
		getCommands: () => commandList,
		sendMessage: (message, opts) => {
			if (message.customType === "pi-auto:wake" && message.display && opts?.triggerTurn && opts.deliverAs === "steer") {
				sent.push({ text: message.content, opts });
			}
		},
		sendUserMessage: (text, opts) => {
			if (!text.startsWith("/")) throw new Error("Auto wake must not use the user queue");
			if (handoffThrow && text.startsWith("/handoff-new")) throw new Error("宿主拒绝派发（夹具）");
			sent.push({ text, opts });
			return undefined;
		},
	};
	let activeSessionId = sessionId;
	const rawCtx = {
		cwd,
		mode,
		hasUI: true,
		sessionManager: {
			getSessionId: () => activeSessionId,
			getCwd: () => cwd,
			getSessionFile: () => join(dir, "s.jsonl"),
			getHeader: () => ({ type: "session", version: 3, id: activeSessionId, cwd, parentSession }),
		},
		ui: { setStatus: (k, v) => (status[k] = v), notify: (text, level) => notifies.push({ text, level }) },
		isIdle,
		getContextUsage: () =>
			usage.percent === null
				? { tokens: null, contextWindow: 200_000, percent: null }
				: { tokens: Math.round((200_000 * usage.percent) / 100), contextWindow: 200_000, percent: usage.percent },
	};
	let stale = false;
	const ctx = staleCtx
		? new Proxy(rawCtx, {
				get(target, key) {
					if (stale && ["cwd", "ui", "sessionManager", "isIdle", "getContextUsage"].includes(key)) {
						throw new Error("This extension ctx is stale after session replacement or reload.");
					}
					return Reflect.get(target, key);
				},
			})
		: rawCtx;
	const makeStale = () => {
		stale = true;
	};
	registerAuto(api);
	registerTimer(api);
	registerBg(api);
	registerLease(api);

	const emit = async (event, payload = {}) => {
		const results = [];
		for (const h of events[event] ?? []) results.push(await h(payload, ctx));
		return results;
	};

	return {
		dir,
		ctx,
		makeStale,
		/** 假 provider 收到的调用（断言「触发器确实委派了」）。 */
		providerCalls,
		tools,
		commands: registeredCommands,
		status,
		sent,
		/** 被叫醒的消息（排除 `/handoff-new` 这类控制命令）。 */
		woken: () => sent.filter((m) => !m.text.startsWith("/")),
		notifies,
		setPercent: (p) => {
			usage.percent = p;
		},
		emit,
		callTool: (name, args) => tools[name].execute("call-1", args, undefined, undefined, ctx),
		/** `session_start`：默认不带 reason（与宿主 `startup` 前的老夹具同形）；用例要判闸就传 `{reason:"startup"}`。 */
		boot: (payload = {}) => emit("session_start", payload),
		settle: (outcome = "completed") => emit("agent_before_settle", { outcome }),
		settled: (aborted = false) => emit("agent_settled", { aborted }),
		turnEnd: (outcome = "completed") => emit("turn_end", { outcome }),
		shutdown: (reason = "quit") => emit("session_shutdown", { reason }),
		state: () => JSON.parse(readFileSync(statePath(process.pid), "utf8")),
		stateExists: () => existsSync(statePath(process.pid)),
		audit: () => {
			const f = join(dir, "state", "auto", "audit.log");
			return existsSync(f) ? readFileSync(f, "utf8") : "";
		},
		/** 模拟 /new 或 fork 后宿主切换当前会话 id。 */
		setSessionId: (next) => {
			activeSessionId = next;
		},
		cleanup: ({ keepFiles = false } = {}) => {
			void emit("session_shutdown", { reason: "quit" }).catch(() => undefined);
			for (const key of [...CHILD_ENVS, ...OWN_ENVS]) delete process.env[key];
			delete globalThis[HANDOFF_KEY];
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
