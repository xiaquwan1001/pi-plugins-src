#!/usr/bin/env node
/**
 * residency-probe.mjs —— 真实常驻成本探针（由 bench-plugins.mjs 为每个入口单独 spawn 一次）。
 *
 * 与静态探针 probe.mjs 的分工：静态探针把 setTimeout/setInterval 拦成虚拟句柄，只测 import + register；
 * 本探针**不虚拟计时器**，在隔离 temp HOME/PI_CODING_AGENT_DIR/TMPDIR/cwd 里：
 *   1. 记录真实 timer 句柄的创建阶段、延迟、触发次数、clear/ref/unref；
 *   2. 调扩展 default(pi) 注册到假宿主，随后触发一次 session_start（假 ctx，不建真实会话/模型）；
 *   3. 短窗口观察真实触发（firedTotal / firedTimers），并快照活跃 timer 与 process.getActiveResourcesInfo()；
 *   4. 触发 session_shutdown，观察清理/取消，检查是否还有未清理或未 unref 的 handle；
 *   5. 不调用 process.exit：让事件循环自然退出；若残留 ref 句柄阻止退出，unref 看门狗以退出码 86 强制收尾，
 *      父进程据此区分 naturalExit / forcedExit。任何情况下父进程还有 spawnSync 超时兜底，不会挂死。
 *
 * 网络禁用：fetch 与 net.Socket.connect 均被拦截并计数；pi.exec 返回失败且不启动进程。
 * 输入：env `PI_BENCH_RESIDENCY_ARG` = JSON `{ entryPath, repoRoot, windowMs, exitGraceMs }`。
 * 输出：stdout 末行 `__PI_BENCH_RESIDENCY__<json>`。
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { prepareEntry } from "./prepare-entry.mjs";

const MARKER = "__PI_BENCH_RESIDENCY__";
export const BLOCKED_EXIT_CODE = 86;

const native = {
	setTimeout: globalThis.setTimeout,
	clearTimeout: globalThis.clearTimeout,
	setInterval: globalThis.setInterval,
	clearInterval: globalThis.clearInterval,
	setImmediate: globalThis.setImmediate,
	clearImmediate: globalThis.clearImmediate,
	fetch: globalThis.fetch,
	socketConnect: net.Socket.prototype.connect,
};

function writeResult(result) {
	fs.writeSync(1, `\n${MARKER}${JSON.stringify(result)}\n`);
}

function sanitizeError(error) {
	const name = typeof error?.name === "string" ? error.name : "Error";
	const message = String(error?.message ?? error ?? "unknown error");
	return { errorName: name, errorMessage: message.replace(/\s+/g, " ").slice(0, 400) };
}

/** 探针自己的等待用原生 timer（不被追踪）；它正常触发后句柄自消。 */
function sleep(ms) {
	return new Promise((resolve) => {
		native.setTimeout(resolve, Math.max(0, ms));
	});
}

function normalizeDelay(value) {
	const n = Number(value);
	return Number.isFinite(n) ? Math.round(Math.max(0, n)) : null;
}

function createTimerTracker(records) {
	let phase = "import";
	const tracked = [];
	const metaByHandle = new Map();
	let seq = 0;

	const metaFor = (handle) => (handle && metaByHandle.has(handle) ? metaByHandle.get(handle) : null);

	const attachRefTracking = (handle, meta) => {
		if (!handle || typeof handle !== "object") return;
		try {
			const origUnref = handle.unref;
			if (typeof origUnref === "function") {
				handle.unref = function trackedUnref() {
					meta.unrefCalls += 1;
					return origUnref.call(this);
				};
			}
		} catch {
			/* 某些句柄方法不可写：不影响已记录的创建/清理事实 */
		}
	};

	const add = (kind, delay, fn, args, invoke) => {
		seq += 1;
		const meta = {
			id: seq,
			kind,
			delayMs: kind === "setImmediate" ? 0 : normalizeDelay(delay),
			phase,
			fired: 0,
			cleared: false,
			clearedPhase: null,
			unrefCalls: 0,
			handle: null,
		};
		const wrapped =
			typeof fn === "function"
				? function trackedTimerCallback(...callArgs) {
						meta.fired += 1;
						try {
							return fn.call(this, ...callArgs);
						} catch (error) {
							records.asyncErrors.push(sanitizeError(error).errorMessage);
							return undefined;
						}
					}
				: fn;
		const handle = invoke(wrapped, args);
		meta.handle = handle;
		tracked.push(meta);
		metaByHandle.set(handle, meta);
		attachRefTracking(handle, meta);
		return handle;
	};

	globalThis.setTimeout = (fn, delay, ...args) =>
		add("setTimeout", delay, fn, args, (wrapped, rest) => native.setTimeout(wrapped, delay, ...rest));
	globalThis.setInterval = (fn, delay, ...args) =>
		add("setInterval", delay, fn, args, (wrapped, rest) => native.setInterval(wrapped, delay, ...rest));
	globalThis.setImmediate = (fn, ...args) =>
		add("setImmediate", 0, fn, args, (wrapped, rest) => native.setImmediate(wrapped, ...rest));

	const markCleared = (handle) => {
		const meta = metaFor(handle);
		if (meta && !meta.cleared) {
			meta.cleared = true;
			meta.clearedPhase = phase;
		}
	};
	globalThis.clearTimeout = (handle) => {
		markCleared(handle);
		return native.clearTimeout(handle);
	};
	globalThis.clearInterval = (handle) => {
		markCleared(handle);
		return native.clearInterval(handle);
	};
	globalThis.clearImmediate = (handle) => {
		markCleared(handle);
		return native.clearImmediate(handle);
	};

	const isLive = (meta) => {
		if (meta.cleared) return false;
		if (meta.kind === "setInterval") return true;
		return meta.fired === 0;
	};
	const isRefd = (meta) => {
		try {
			return typeof meta.handle?.hasRef === "function" ? meta.handle.hasRef() : true;
		} catch {
			return true;
		}
	};

	const liveMeta = () => tracked.filter(isLive);
	const kindsOf = (list) => {
		const out = { setTimeout: 0, setInterval: 0, setImmediate: 0 };
		for (const meta of list) out[meta.kind] += 1;
		return out;
	};
	const delaysOf = (list) =>
		[...new Set(list.map((meta) => meta.delayMs).filter((v) => v !== null))].sort((a, b) => a - b);

	return {
		setPhase(next) {
			phase = next;
		},
		createdIn(phaseName) {
			return tracked.filter((meta) => meta.phase === phaseName).length;
		},
		createdByPhase() {
			const out = { import: 0, register: 0, session_start: 0, observe: 0, shutdown: 0 };
			for (const meta of tracked) out[meta.phase] = (out[meta.phase] ?? 0) + 1;
			out.total = tracked.length;
			return out;
		},
		createdInPhases(phaseNames) {
			const list = tracked.filter((meta) => phaseNames.includes(meta.phase));
			return { ...kindsOf(list), total: list.length };
		},
		snapshot() {
			const live = liveMeta();
			const refd = live.filter(isRefd).length;
			return {
				active: live.length,
				refd,
				unrefed: live.length - refd,
				byKind: kindsOf(live),
				delaysMs: delaysOf(live),
			};
		},
		clearedIn(phaseName) {
			return tracked.filter((meta) => meta.cleared && meta.clearedPhase === phaseName).length;
		},
		leaked() {
			return liveMeta()
				.map((meta) => ({
					kind: meta.kind,
					delayMs: meta.delayMs,
					phase: meta.phase,
					refed: isRefd(meta),
				}))
				.sort((a, b) => `${a.kind}:${a.delayMs}:${a.phase}`.localeCompare(`${b.kind}:${b.delayMs}:${b.phase}`));
		},
		firedMarks() {
			return new Map(tracked.map((meta) => [meta, meta.fired]));
		},
		firedDelta(before, after) {
			let total = 0;
			const byKind = { setTimeout: 0, setInterval: 0, setImmediate: 0 };
			const detail = [];
			for (const meta of tracked) {
				const delta = (after.get(meta) ?? 0) - (before.get(meta) ?? 0);
				if (delta <= 0) continue;
				total += delta;
				byKind[meta.kind] += delta;
				detail.push({ kind: meta.kind, delayMs: meta.delayMs, phase: meta.phase, fired: delta });
			}
			detail.sort((a, b) => `${a.kind}:${a.delayMs}:${a.phase}`.localeCompare(`${b.kind}:${b.delayMs}:${b.phase}`));
			return { firedTotal: total, firedTimers: detail.length, firedByKind: byKind, firedTimersDetail: detail };
		},
		unrefCalledCount() {
			return tracked.filter((meta) => meta.unrefCalls > 0).length;
		},
	};
}

const STDIO_RESOURCES = new Set(["PipeWrap", "TTYWrap"]);
function resourceSnapshot() {
	let list = [];
	let available = false;
	if (typeof process.getActiveResourcesInfo === "function") {
		try {
			list = process.getActiveResourcesInfo();
			available = true;
		} catch {
			list = [];
		}
	}
	const counts = {};
	for (const name of list) counts[name] = (counts[name] ?? 0) + 1;
	const sorted = {};
	for (const key of Object.keys(counts).sort()) sorted[key] = counts[key];
	const timerLike = (counts.Timeout ?? 0) + (counts.Immediate ?? 0);
	const blocking = Object.entries(counts)
		.filter(([name]) => !STDIO_RESOURCES.has(name))
		.reduce((sum, [, value]) => sum + value, 0);
	return { available, counts: sorted, timerLike, blocking };
}

function createHost(records) {
	const handlers = new Map();
	const eventBus = new Map();
	const host = {
		on(event, handler) {
			const name = String(event);
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
			return () => {
				const current = handlers.get(name) ?? [];
				const at = current.indexOf(handler);
				if (at >= 0) current.splice(at, 1);
			};
		},
		registerTool(definition) {
			records.tools.push({
				name: typeof definition?.name === "string" ? definition.name : null,
			});
		},
		registerCommand(name, _definition) {
			records.commands.push(String(name));
		},
		registerShortcut(key, _definition) {
			records.shortcuts.push(String(key));
		},
		events: {
			on(type, fn) {
				const name = String(type);
				const list = eventBus.get(name) ?? [];
				list.push(fn);
				eventBus.set(name, list);
				return () => {
					const current = eventBus.get(name) ?? [];
					const at = current.indexOf(fn);
					if (at >= 0) current.splice(at, 1);
				};
			},
			off(type, fn) {
				const current = eventBus.get(String(type)) ?? [];
				const at = current.indexOf(fn);
				if (at >= 0) current.splice(at, 1);
			},
			emit(type, payload) {
				for (const fn of [...(eventBus.get(String(type)) ?? [])]) {
					try {
						fn(payload);
					} catch (error) {
						records.asyncErrors.push(sanitizeError(error).errorMessage);
					}
				}
			},
		},
		getAllTools() {
			return [];
		},
		getActiveTools() {
			return [];
		},
		getCommands() {
			return [];
		},
		getSettings() {
			return {};
		},
		getSessionName() {
			return null;
		},
		sendMessage() {
			records.hostMessageCalls += 1;
		},
		sendUserMessage() {
			records.hostMessageCalls += 1;
		},
		appendEntry() {},
		exec: async () => {
			records.execCalls += 1;
			return { code: 1, stdout: "", stderr: "disabled by pi-plugin-bench residency" };
		},
	};
	const proxy = new Proxy(host, {
		get(target, prop) {
			if (prop in target) return target[prop];
			if (typeof prop === "string") {
				records.unknownHostCalls.push(prop);
				return () => undefined;
			}
			return undefined;
		},
	});
	const countByEvent = () => {
		const out = {};
		for (const key of [...handlers.keys()].sort()) {
			const n = handlers.get(key)?.length ?? 0;
			if (n > 0) out[key] = n;
		}
		return out;
	};
	const totalHandlers = () => [...handlers.values()].reduce((sum, list) => sum + list.length, 0);
	return {
		proxy,
		handlersFor: (event) => [...(handlers.get(event) ?? [])],
		countByEvent,
		totalHandlers,
	};
}

function createContext(cwd, sessionFile) {
	const controller = new AbortController();
	return {
		hasUI: true,
		mode: "tui",
		cwd,
		sessionId: "bench-residency-session",
		sessionFile,
		model: { provider: "bench", id: "bench-model", contextWindow: 100000 },
		signal: controller.signal,
		sessionManager: {
			getSessionId: () => "bench-residency-session",
			getSessionFile: () => sessionFile,
			getCwd: () => cwd,
			getBranch: () => [],
			getEntries: () => [],
			getHeader: () => null,
			getLeafId: () => null,
			buildSessionProjection: () => ({ messages: [] }),
			buildContextEntries: () => [],
		},
		ui: {
			notify() {},
			setStatus() {},
			confirm: async () => false,
			input: async () => null,
			setEditorText() {},
			getEditorText: () => "",
		},
		getContextUsage: () => ({ tokens: 0, contextWindow: 100000, percent: 0 }),
		isIdle: () => true,
		hasPendingMessages: () => false,
		waitForIdle: async () => {},
		isProjectTrusted: () => false,
		reload: async () => {},
		abort() {},
		newSession: async () => {},
		fork: async () => {},
		navigateTree: async () => {},
		env: {},
	};
}

async function main() {
	const rawArg = process.env.PI_BENCH_RESIDENCY_ARG;
	if (!rawArg) {
		writeResult({ ok: false, phase: "setup", errorName: "Error", errorMessage: "PI_BENCH_RESIDENCY_ARG missing" });
		return;
	}
	let arg;
	try {
		arg = JSON.parse(rawArg);
		await prepareEntry(arg);
	} catch (error) {
		writeResult({ ok: false, phase: "setup", ...sanitizeError(error) });
		return;
	}
	const windowMs = Number.isFinite(Number(arg.windowMs)) ? Math.max(0, Math.round(Number(arg.windowMs))) : 250;
	const exitGraceMs = Number.isFinite(Number(arg.exitGraceMs)) ? Math.max(0, Math.round(Number(arg.exitGraceMs))) : 500;
	const cwd = process.cwd();
	const sessionFile = path.join(cwd, "session-bench.jsonl");
	try {
		fs.writeFileSync(sessionFile, "");
	} catch {
		/* 无写权限时守卫类扩展会自行降级 */
	}

	const records = {
		tools: [],
		commands: [],
		shortcuts: [],
		unknownHostCalls: [],
		execCalls: 0,
		networkAttempts: 0,
		hostMessageCalls: 0,
		asyncErrors: [],
	};
	const tracker = createTimerTracker(records);
	globalThis.fetch = async () => {
		records.networkAttempts += 1;
		throw new Error("network disabled by pi-plugin-bench residency");
	};
	net.Socket.prototype.connect = function blockedConnect() {
		records.networkAttempts += 1;
		throw new Error("network disabled by pi-plugin-bench residency");
	};

	const host = createHost(records);
	const ctx = createContext(cwd, sessionFile);

	let importMs = 0;
	let registerMs = 0;
	let phase = "import";
	let mod;
	try {
		tracker.setPhase("import");
		const t0 = performance.now();
		mod = await import(pathToFileURL(arg.entryPath).href);
		importMs = performance.now() - t0;
		tracker.setPhase("register");
		const register = mod?.default;
		if (typeof register !== "function") {
			throw new Error(`extension default export is not a function (got ${typeof register})`);
		}
		const t1 = performance.now();
		await register(host.proxy);
		registerMs = performance.now() - t1;
	} catch (error) {
		writeResult({
			ok: false,
			phase,
			importMs: Number(importMs.toFixed(3)),
			registerMs: Number(registerMs.toFixed(3)),
			...sanitizeError(error),
			networkAttempts: records.networkAttempts,
			execCalls: records.execCalls,
		});
		return;
	}

	const timersAtRegister = tracker.snapshot();
	const resourcesAtRegister = resourceSnapshot();
	const timersCreatedAtLoad = tracker.createdInPhases(["import", "register"]);
	const listenersAtRegister = host.countByEvent();
	const eventListenerCount = host.totalHandlers();

	const startHandlers = host.handlersFor("session_start");
	const shutdownHandlers = host.handlersFor("session_shutdown");
	const sessionStartErrors = [];
	const sessionShutdownErrors = [];
	tracker.setPhase("session_start");
	if (startHandlers.length > 0) {
		for (const handler of startHandlers) {
			try {
				await handler({ type: "session_start", reason: "startup" }, ctx);
			} catch (error) {
				sessionStartErrors.push(sanitizeError(error));
			}
		}
	}
	const timersAfterStart = tracker.snapshot();
	const resourcesAfterStart = resourceSnapshot();
	const eventListenerCountAfterStart = host.totalHandlers();

	tracker.setPhase("observe");
	const firedBefore = tracker.firedMarks();
	await sleep(windowMs);
	const firedAfter = tracker.firedMarks();
	const observation = { windowMs, ...tracker.firedDelta(firedBefore, firedAfter) };
	const timersAfterWindow = tracker.snapshot();
	const resourcesAfterWindow = resourceSnapshot();

	tracker.setPhase("shutdown");
	if (shutdownHandlers.length > 0) {
		for (const handler of shutdownHandlers) {
			try {
				await handler({ type: "session_shutdown", reason: "quit" }, ctx);
			} catch (error) {
				sessionShutdownErrors.push(sanitizeError(error));
			}
		}
	}
	const timersAfterShutdown = tracker.snapshot();
	const resourcesAfterShutdown = resourceSnapshot();
	const leakedTimers = tracker.leaked();
	const clearedByShutdown = tracker.clearedIn("shutdown");
	const blocksExit =
		timersAfterShutdown.refd > 0 ||
		resourcesAfterShutdown.timerLike > 0 ||
		resourcesAfterShutdown.blocking > 0;

	writeResult({
		ok: true,
		importMs: Number(importMs.toFixed(3)),
		registerMs: Number(registerMs.toFixed(3)),
		eventListenerCount,
		eventListenerCountAfterStart,
		eventListenersByEvent: listenersAtRegister,
		sessionStart: {
			handlerCount: startHandlers.length,
			invoked: startHandlers.length > 0,
			errors: sessionStartErrors,
		},
		sessionShutdown: {
			handlerCount: shutdownHandlers.length,
			invoked: shutdownHandlers.length > 0,
			errors: sessionShutdownErrors,
		},
		timers: {
			createdAtLoad: timersCreatedAtLoad,
			createdByPhase: tracker.createdByPhase(),
			unrefCalledCount: tracker.unrefCalledCount(),
			atRegister: timersAtRegister,
			afterStart: timersAfterStart,
			afterWindow: timersAfterWindow,
			afterShutdown: timersAfterShutdown,
			observation,
			clearedByShutdown,
			leaked: leakedTimers,
		},
		resources: {
			atRegister: resourcesAtRegister,
			afterStart: resourcesAfterStart,
			afterWindow: resourcesAfterWindow,
			afterShutdown: resourcesAfterShutdown,
		},
		cleanup: {
			sessionShutdownInvoked: shutdownHandlers.length > 0,
			clearedByShutdown,
			activeTimersAfterShutdown: timersAfterShutdown.active,
			refdTimersAfterShutdown: timersAfterShutdown.refd,
			leakedTimerCount: leakedTimers.length,
			blocksExit,
		},
		networkAttempts: records.networkAttempts,
		execCalls: records.execCalls,
		hostMessageCalls: records.hostMessageCalls,
		unknownHostCalls: [...new Set(records.unknownHostCalls)].sort(),
		asyncErrors: records.asyncErrors.slice(0, 5),
	});

	// 事件循环自然退出 = naturalExit；若残留 ref 句柄，unref 看门狗仍会触发并以 86 收尾。
	if (exitGraceMs > 0) {
		const watchdog = native.setTimeout(() => process.exit(BLOCKED_EXIT_CODE), exitGraceMs);
		watchdog.unref();
	}
}

try {
	await main();
} catch (error) {
	writeResult({ ok: false, phase: "probe", ...sanitizeError(error) });
}
