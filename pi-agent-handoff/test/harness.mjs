// Minimal fake Pi host: just enough of ExtensionAPI/Context to exercise every path of the extension.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { THINKING_LEVELS } from "../src/target-config.ts";

/**
 * Environment the *host* injects when this suite itself runs inside a subagent (or under the async
 * runner). The extension deliberately refuses to register the tool there (`inChildProcess()`), which is
 * correct product behaviour — so the suite must run in a controlled "not a child" environment, otherwise
 * the same tests pass in a terminal and fail in an orchestrator.
 */
const HOST_ENV = [
	"PI_SUBAGENT_CHILD",
	"PI_SUBAGENT_DEPTH",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_SUBAGENT_RUN_ID",
	"PI_SUBAGENT_INDEX",
	"PI_ASYNC_NATIVE_RUNNER",
	"PI_FABRIC_DEPTH",
	"PI_FABRIC_AGENT_NAME",
];

/**
 * Ambient hub-session env. When this suite itself runs inside a hub-spawned session, hub injects
 * `PI_HUB=1` + `PI_HUB_URL`/`PI_HUB_TOKEN`/`PI_HUB_HOST`/... — and `src/providers/hub.ts` then flips
 * capability/submit onto the hub channel (rpc 会话不再报 not-tui), i.e. the same tests pass in a plain
 * terminal and fail under hub. Strip them at load; hub 接线用例自己显式设值（`hub-provider.test.mjs`），
 * 联调用例的开关 `PI_HUB_LIVE*` 不在此列。
 */
function isAmbientHubEnv(name) {
	return name.startsWith("PI_HUB") && !name.startsWith("PI_HUB_LIVE");
}

const AMBIENT_HUB_ENV = Object.keys(process.env).filter(isAmbientHubEnv);
const savedAmbientHubEnv = new Map(AMBIENT_HUB_ENV.map((name) => [name, process.env[name]]));

/** Delete hub-session env so the extension loads as it does in a human terminal session. */
export function stripAmbientHubEnv() {
	for (const name of Object.keys(process.env)) if (isAmbientHubEnv(name)) delete process.env[name];
}

const savedHostEnv = new Map(HOST_ENV.map((name) => [name, process.env[name]]));

/** Delete the host's subagent markers so the extension loads as it does in a human session. */
export function stripHostEnv() {
	for (const name of HOST_ENV) delete process.env[name];
}

/** Both at once (module load only): subagent markers + ambient hub-session env. */
function stripAmbientEnv() {
	stripHostEnv();
	stripAmbientHubEnv();
}

/** Put the host's original values back (called on process exit; tests must not leak state). */
export function restoreHostEnv() {
	for (const [name, value] of savedHostEnv) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	for (const [name, value] of savedAmbientHubEnv) process.env[name] = value;
}

// Strip as soon as the harness loads, i.e. before any test imports the extension.
stripAmbientEnv();
process.on("exit", restoreHostEnv);

/**
 * Loads the extension with a fresh agent dir so module-level paths point into the temp dir.
 * `PI_CODING_AGENT_DIR` must be set before the module is evaluated, hence the cache-busting query.
 *
 * `asChild: true` keeps the host's child markers so a test can assert the extension registers nothing
 * in a subagent (then set `PI_SUBAGENT_CHILD=1` itself).
 */
export async function loadExtension(agentDir, { asChild = false } = {}) {
	if (!asChild) stripHostEnv();
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.PI_AGENT_HANDOFF_CONFIG;
	const mod = await import(`../extensions/pi-agent-handoff.ts?agentDir=${encodeURIComponent(agentDir)}`);
	return mod;
}

export function createHost(extension, options = {}) {
	const notes = [];
	const sent = [];
	const registrations = { tools: {}, commands: {}, events: {} };
	const calls = { newSession: [], sendUserMessage: [] };

	// ticket 02 —— 宿主的实时 model + thinking 面。submit 捕获读 `ctx.model` + `pi.getThinkingLevel()`；
	// 替换侧经 `pi.setModel`/`pi.setThinkingLevel` 应用并回读验证。开关：`noModel`/`noThinking` 复现
	// 「捕获不全 ⇒ config-unavailable」；`setModelOk:false` 复现「auth 没配 ⇒ 应用失败」；
	// `replacementModel`/`replacementThinkingLevel` 复现「替换侧回读漂移 ⇒ 旧侧扣下 kickoff」。
	// ticket 03 —— 竞态/超时钩子：`setModel` 是函数钩子（替换侧 apply 里 await 它；race 用例用它造
	// 「上界到点后才 resolve」）；`hangKickoff` 让替换侧 `sendUserMessage` 永不返回（kickoff 那一轮
	// 一直跑）；`hangAfterWithSession` 让 `newSession` 在 withSession 跑完后才挂住（迟到确认形状）；
	// `replacementSessionId` 覆盖替换会话的 sessionId（默认在宿主 sessionId 后加 `-replaced`）。
	// `faithfulSessionStart`（默认 OFF = 今日行为）：ON 时 `newSession` 在 withSession **之前**发出替换侧
	// `session_start`（真宿主 `finishSessionReplacement` → `rebindSession` → `await emit(session_start)` →
	// `await withSession` 的顺序保真）。替换侧 handler 消费 last-handoff.json、应用继承目标、落 verdict——
	// 只有 race 用例需要这个保真顺序（spec §10：handoff/last-handoff 测试不得改动，故默认必须不变）。
	// ticket 04 —— 显式 model/thinking 覆盖的事实面：`registryModels` 扩大可解析宇宙（`find` 命中
	// hostModel 与这些条目；替换侧同款）；`getAll()` 返全目录（裸 id 唯一性判定）；`hasConfiguredAuth`
	// 由 `authOk` 控制（boolean 或函数，默认 true —— 函数形允许用例中途吊销，验命令道复验）；
	// `scopedModels` 为会话 scoped 快照（默认空 = 无 scoped 限制）；`clampThinkingTo` 模拟 Pi 换
	// 模型时的静默下钳（`setThinkingLevel` 向下钳到该级；默认 OFF）。全部默认值保持今日行为。
	const DEFAULT_MODEL = { provider: "anthropic", id: "claude-sonnet-4-5-20250929" };
	const hostModel = options.noModel ? undefined : (options.model ?? DEFAULT_MODEL);
	const extraModels = options.registryModels ?? [];
	let appliedModel = hostModel;
	let appliedThinking = options.noThinking ? undefined : (options.thinkingLevel ?? "medium");
	const hostSessionId = options.sessionId ?? "01234567-89ab-cdef-0123-456789abcdef";
	const replacementSessionId = options.replacementSessionId ?? `${hostSessionId}-replaced`;
	// 替换侧 apply 的调用顺序记录（ticket 02 硬性要求：必须先 setModel、再 setThinkingLevel，
	// 否则 Pi 在换模型时会重新解析 thinking、把刚设的电平冲掉）。
	const configCalls = [];

	const api = {
		registerTool: (def) => {
			registrations.tools[def.name] = def;
		},
		registerCommand: (name, def) => {
			registrations.commands[name] = def;
		},
		on: (event, handler) => {
			(registrations.events[event] ??= []).push(handler);
			return () => {};
		},
		sendUserMessage: (text, opts) => {
			sent.push({ text, opts });
		},
		getThinkingLevel: () => appliedThinking,
		setModel: async (model) => {
			configCalls.push("setModel");
			// 函数钩子优先（race 用例）：替换侧 apply 里 await 它 —— 钩子可以挂住上界内/外的任意时长，
			// 返回 false ⇒ model 未应用（与 `setModelOk:false` 同口径，但时序可控）。
			if (typeof options.setModel === "function") {
				const ok = await options.setModel(model);
				if (ok) appliedModel = model;
				return ok;
			}
			appliedModel = model;
			return options.setModelOk ?? true;
		},
		setThinkingLevel: (level) => {
			configCalls.push("setThinkingLevel");
			// 钳模拟（默认 OFF）：Pi 换模型时会把超出新模型能力的电平静默钳低 —— `clampThinkingTo`
			// 把高于它的电平钳到它（替换侧回读于是反映钳后状态）。
			// 钳模拟的词表从纯层唯一出处派生（不得再重拼一份）。
			const ORDER = THINKING_LEVELS;
			const idx = ORDER.indexOf(level);
			const clampIdx = options.clampThinkingTo ? ORDER.indexOf(options.clampThinkingTo) : -1;
			appliedThinking = clampIdx >= 0 && idx > clampIdx ? options.clampThinkingTo : level;
		},
	};

	const sessionManager = {
		getSessionId: () => options.sessionId ?? "01234567-89ab-cdef-0123-456789abcdef",
		getSessionFile: () => options.sessionFile ?? "/tmp/parent-session.jsonl",
	};

	// `staleCtx: true` makes the context die like the real host does after a session replacement
	// (`ExtensionRunner.assertActive`): reading `cwd`/`mode`/`sessionManager`/`ui` throws. The flag flips
	// the moment `newSession` really swapped, i.e. every read that the extension does *after* the swap
	// is a reproduction of `Extension "command:handoff-new" error: This extension ctx is stale...`.
	let stale = false;
	const makeStale = () => {
		stale = true;
	};
	const STALE_KEYS = ["cwd", "mode", "sessionManager", "ui"];
	const guard = (ctx) =>
		options.staleCtx
			? new Proxy(ctx, {
					get(target, key) {
						if (stale && typeof key === "string" && STALE_KEYS.includes(key)) {
							throw new Error("This extension ctx is stale after session replacement or reload.");
						}
						return Reflect.get(target, key);
					},
				})
			: ctx;

	// 替换侧的 ctx（emission 与 withSession 都用它）：`model`/`thinkingLevel` 是**活 getter**（真
	// ReplacedSessionContext 的 runner.js lazy getter 同款）—— 替换侧 apply 之后，旧侧 withSession 的
	// 验证读回的就是 apply 后状态；`replacementModel`/`replacementThinkingLevel` 覆盖成漂移 ⇒ 旧侧扣下。
	const makeReplacementCtx = (sessionId) => ({
		mode: options.mode ?? "tui",
		cwd: options.cwd ?? "/tmp/work",
		get model() {
			return options.replacementModel ?? appliedModel;
		},
		get thinkingLevel() {
			return options.replacementThinkingLevel ?? appliedThinking;
		},
		modelRegistry: {
			find(provider, id) {
				const known =
					hostModel && provider === hostModel.provider && id === hostModel.id
						? hostModel
						: extraModels.find((m) => m.provider === provider && m.id === id);
				return known ?? undefined;
			},
			getAll() {
				return [{ provider: hostModel?.provider ?? "", id: hostModel?.id ?? "" }, ...extraModels].filter((m) => m.id !== "");
			},
			hasConfiguredAuth(model) {
				return typeof options.authOk === "function" ? options.authOk(model) : (options.authOk ?? true);
			},
		},
		scopedModels: options.scopedModels ?? [],
		sessionManager: { getSessionId: () => sessionId, getSessionFile: () => `${sessionId}.jsonl` },
		ui: {
			notify: (message, kind) => notes.push({ message: `[new] ${message}`, kind }),
		},
	});

	const makeCtx = () => {
		const ctx = {
			mode: options.mode ?? "tui",
			cwd: options.cwd ?? "/tmp/work",
			model: hostModel,
			modelRegistry: {
				find(provider, id) {
					const known =
						hostModel && provider === hostModel.provider && id === hostModel.id
							? hostModel
							: extraModels.find((m) => m.provider === provider && m.id === id);
					return known ?? undefined;
				},
				getAll() {
					return [{ provider: hostModel?.provider ?? "", id: hostModel?.id ?? "" }, ...extraModels].filter((m) => m.id !== "");
				},
				hasConfiguredAuth(model) {
					return typeof options.authOk === "function" ? options.authOk(model) : (options.authOk ?? true);
				},
			},
			scopedModels: options.scopedModels ?? [],
			// 实时 thinking（与真 SDK 的 `ctx.thinkingLevel` 一致：活 getter）。provider 通道直接
			// `provider.submit(host.ctx)` 时由 provider-submit 读它做捕获。
			get thinkingLevel() {
				return appliedThinking;
			},
			sessionManager,
			ui: {
				notify: (message, kind) => notes.push({ message: String(message), kind }),
			},
			waitForIdle: async () => options.idle ?? true,
		};
		if (options.withNewSession !== false) {
			ctx.newSession = async (opts) => {
				calls.newSession.push({ parentSession: opts.parentSession });
				// `cancelled: true` vetoes every swap; `cancelled: N` vetoes the first N and lets the rest through.
				const vetoed = options.cancelled === true || (typeof options.cancelled === "number" && calls.newSession.length <= options.cancelled);
				// Pi contract: a `session_before_switch` handler that vetoes the swap means `withSession` never runs.
				if (vetoed) return { cancelled: true };
				// 宿主的顺序保证（ticket 02/03 整条链路的前提）：替换会话的全部 `session_start` handler
				// 跑完后才进旧侧 `withSession`。替换侧在这里消费 last-handoff.json、应用继承目标、落配置
				// verdict —— 旧侧的 kickoff 门读的就是这个 verdict。挂住的 setModel 会挂住 newSession
				// （withSession 还没跑 ⇒ 旧侧走 apply-timeout 竞态形状）。默认 OFF（今日行为：不发
				// session_start，继承测试自己手动 emit）；race 用例开 `faithfulSessionStart` 复现真顺序。
				if (options.faithfulSessionStart) await emit("session_start", { reason: "new" }, makeReplacementCtx(replacementSessionId));
				const replacement = {
					ui: { notify: (message, kind) => notes.push({ message: `[new] ${message}`, kind }) },
					sendUserMessage: async (text, sendOpts) => {
						calls.sendUserMessage.push({ text, opts: sendOpts });
						// `hangKickoff`：kickoff 那一轮一直在跑（y700-elden 的原始成因形状）——
						// 旧侧不 await 它 ⇒ 换手不被拖住。
						if (options.hangKickoff) await new Promise(() => {});
					},
					// 旧侧 withSession 的二次实况检查读这两个（实时回读）：默认 = 捕获目标（继承 happy
					// 路径 ⇒ 验证通过、kickoff 注入）；测试经 options 覆盖成漂移 ⇒ 扣下 kickoff。
					get model() {
						return options.replacementModel ?? appliedModel;
					},
					get thinkingLevel() {
						return options.replacementThinkingLevel ?? appliedThinking;
					},
				};
				await opts.withSession(replacement);
				// Pi contract: once the swap landed, the context the handler was called with is gone.
				makeStale();
				// `hangAfterWithSession`：换手已落地、但宿主那条 promise 永不 settle（迟到确认形状：
				// 旧侧上界到点 ⇒ withSessionRan ⇒ 记 swapped(lateConfirm)，不回滚）。
				if (options.hangAfterWithSession) return await new Promise(() => {});
				return { cancelled: false };
			};
		}
		return guard(ctx);
	};

	const ctx = makeCtx();
	extension(api);

	const emit = async (event, payload = {}, context = ctx) => {
		const handlers = registrations.events[event] ?? [];
		const results = [];
		for (const handler of handlers) results.push(await handler(payload, context));
		return results;
	};

	return {
		ctx,
		notes,
		sent,
		calls,
		configCalls,
		registrations,
		emit,
		makeStale,
		newCtx: makeCtx,
		// 替换会话的 sessionId（emission 与 withSession 的 ctx 同源）：审计里 `swapped`/verdict 行的
		// `sessionId` 字段就是它，测试拿它断言「新会话自己也要在审计里」。
		replacementSessionId,
		tool: (args, context = ctx) => registrations.tools.session_handoff.execute("call-1", args, undefined, undefined, context),
		command: (args, context = ctx) => registrations.commands["handoff-new"].handler(args, context),
	};
}

export function makeAgentDir() {
	const dir = mkdtempSync(join(tmpdir(), "pi-agent-handoff-"));
	return {
		dir,
		writeConfig(config) {
			writeFileSync(join(dir, "agent-handoff.json"), JSON.stringify(config));
		},
		/**
		 * 预写「上一次交接真正开始的时刻」（路径与扩展的 `<agentDir>/state/agent-handoff/` 同源）。
		 * `cwd` 不传 = 旧记录（文件里没有 cwd ⇒ 扩展当全局约束）；`fromSessionId` 不传 = 另一个会话的记录；
		 * `fromPid` 默认 1（另一个进程）—— 传 `process.pid` 才能造出「本进程派的、换手后回读」的形状。
		 */
		writeLastHandoff(at, { cwd, fromSessionId = "previous-session", fromPid = 1, target } = {}) {
			const stateDir = join(dir, "state", "agent-handoff");
			mkdirSync(stateDir, { recursive: true });
			const file = join(stateDir, "last-handoff.json");
			const record = { at: new Date(at).toISOString(), fromPid, fromSessionId };
			if (cwd) record.cwd = cwd;
			// ticket 02：交棒记录可带「目标配置」（附加可选键）——替换侧 session_start 读出来应用+验证。
			if (target) record.target = target;
			writeFileSync(file, JSON.stringify(record));
			return file;
		},
		writeBundle(name, body) {
			const bundleDir = join(dir, "npm", "node_modules", "pi-subagents", "bundle");
			mkdirSync(bundleDir, { recursive: true });
			writeFileSync(join(bundleDir, name), body);
			return bundleDir;
		},
		/**
		 * Fake installed `pi-subagents`: `<agentDir>/npm/node_modules/pi-subagents` with a manifest and the
		 * config source the probe reads. `sessionSwitch: true` writes the shape upstream 7db673d4 ships — the
		 * section validated key by key, so `policy` is rejected; `policyKey: true` writes a fork that still
		 * dereferences `sessionSwitch.policy` (the key #3383 carried in its first revision). `false` for both
		 * writes today's guard symbols only (the key must not be confused with `sessionSwitchGuard`).
		 */
		writeSubagentsPackage({ version = "0.90.0", sessionSwitch = false, policyKey = false } = {}) {
			const root = join(dir, "npm", "node_modules", "pi-subagents");
			mkdirSync(join(root, "src", "extension"), { recursive: true });
			writeFileSync(join(root, "package.json"), JSON.stringify({ name: "pi-subagents", version }));
			const guard = 'export function createSessionSwitchGuard(deps) { return deps; }\n';
			const option = !sessionSwitch
				? ""
				: policyKey
					? 'export function resolveSessionSwitch(config) { return config.sessionSwitch?.policy ?? "ask"; }\n'
					: 'export function validateSessionSwitchConfig(value) {\n' +
						'\tfor (const key of Object.keys(value)) {\n' +
						'\t\tif (key !== "promptTimeoutMs" && key !== "timeoutAnswer") throw new Error("config.sessionSwitch." + key + " is not supported");\n' +
						'\t}\n' +
						'}\n';
			writeFileSync(join(root, "src", "extension", "config.ts"), guard + option);
			return root;
		},
		/** pi-subagents' own config file (`<agentDir>/extensions/subagent/config.json`). */
		writeSubagentsConfig(config) {
			const target = join(dir, "extensions", "subagent");
			mkdirSync(target, { recursive: true });
			const file = join(target, "config.json");
			writeFileSync(file, JSON.stringify(config));
			return file;
		},
		cleanup() {
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** 无人值守会话的 boot 标记（与 `src/config.ts` 的 `BOOT_ENV` 同名单：`PI_HUB_BOOT` 是唯一有生产者的一个）。 */
export const BOOT_ENV = ["PI_HUB_BOOT", "PI_AUTO_SESSION_ID", "PI_BOOT_SESSION_ID", "PI_RUN_DIR", "PI_GUARD_DIR"];

/** Clears the switch env vars these tests must never see set, so state cannot leak between cases. */
export function clearSwitchEnv() {
	for (const name of [
		"PI_SUBAGENTS_SWITCH_ANSWER",
		"PI_SUBAGENTS_SWITCH_POLICY",
		"PI_SUBAGENTS_SWITCH_PROMPT_TIMEOUT_MS",
		"PI_SUBAGENTS_SWITCH_TIMEOUT_ANSWER",
		"PI_AGENT_HANDOFF_CONFIG",
		"PI_AGENT_HANDOFF_WAIT_MS",
		"PI_CODING_AGENT_DIR",
		"PI_AUTO_HANDOFF",
		...BOOT_ENV,
	]) {
		delete process.env[name];
	}
}
