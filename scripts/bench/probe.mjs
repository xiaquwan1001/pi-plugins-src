#!/usr/bin/env node
/**
 * probe.mjs —— 基准子进程探针（由 bench-plugins.mjs 每次测量 spawn 一个）。
 *
 * 只做一件事：在隔离环境里 import 单个扩展入口 + 调用它的 default export 注册到假宿主，
 * 记录静态加载/登记耗时与可观察的登记量。**不**触发 session_start、不建真实会话、
 * 不启动模型、不联网（fetch 被禁、计时器被拦截为虚拟句柄）。
 *
 * 输入：env `PI_BENCH_PROBE_ARG` = JSON `{ entryPath, repoRoot }`（绝对路径，仅临时目录/仓根）。
 * 输出：stdout 末行 `__PI_BENCH_PROBE__<json>`；宿主/插件自己印到 stdout 的内容一律忽略。
 */
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { prepareEntry } from "./prepare-entry.mjs";

const MARKER = "__PI_BENCH_PROBE__";

function writeResult(result) {
	fs.writeSync(1, `\n${MARKER}${JSON.stringify(result)}\n`);
}

function sanitizeError(error) {
	const name = typeof error?.name === "string" ? error.name : "Error";
	const message = String(error?.message ?? error ?? "unknown error");
	return { errorName: name, errorMessage: message.replace(/\s+/g, " ").slice(0, 400) };
}

function charCount(value) {
	return typeof value === "string" ? value.length : 0;
}

function safeJsonChars(value) {
	if (value === undefined) return 0;
	try {
		const text = JSON.stringify(value);
		return typeof text === "string" ? text.length : 0;
	} catch {
		return 0;
	}
}

function snapshotGlobals() {
	const names = new Set(Object.getOwnPropertyNames(globalThis));
	const symbols = new Set(
		Object.getOwnPropertySymbols(globalThis).map((s) => Symbol.keyFor(s) ?? `Symbol(${s.description ?? ""})`),
	);
	return { names, symbols };
}

function diffGlobals(before, after) {
	const added = [];
	for (const name of after.names) {
		if (!before.names.has(name) && !name.startsWith("__PI_BENCH")) added.push(name);
	}
	for (const sym of after.symbols) {
		if (!before.symbols.has(sym)) added.push(sym);
	}
	return added.sort();
}

async function main() {
	const rawArg = process.env.PI_BENCH_PROBE_ARG;
	if (!rawArg) {
		writeResult({ ok: false, phase: "setup", errorName: "Error", errorMessage: "PI_BENCH_PROBE_ARG missing" });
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

	const records = {
		events: [],
		tools: [],
		commands: [],
		shortcuts: [],
		eventsEmitted: [],
		unknownHostCalls: [],
		execCalls: 0,
		fetchCalls: 0,
		timers: { setTimeout: 0, setInterval: 0, setImmediate: 0, delaysMs: [] },
		asyncErrors: [],
	};

	// 拦截计时器：静态加载期间不应真的留下常驻 timer；记录次数与延迟，返回可 unref 的虚拟句柄。
	const realSetImmediate = globalThis.setImmediate;
	const fakeHandle = () => {
		const handle = {
			ref() {
				return handle;
			},
			unref() {
				return handle;
			},
			hasRef() {
				return false;
			},
			refresh() {
				return handle;
			},
			close() {},
			[Symbol.toPrimitive]() {
				return 0;
			},
		};
		return handle;
	};
	globalThis.setTimeout = (_fn, delay) => {
		records.timers.setTimeout += 1;
		if (typeof delay === "number" && Number.isFinite(delay)) records.timers.delaysMs.push(Math.round(delay));
		return fakeHandle();
	};
	globalThis.setInterval = (_fn, delay) => {
		records.timers.setInterval += 1;
		if (typeof delay === "number" && Number.isFinite(delay)) records.timers.delaysMs.push(Math.round(delay));
		return fakeHandle();
	};
	globalThis.setImmediate = (fn, ...args) => {
		records.timers.setImmediate += 1;
		// setImmediate 不常驻进程：让它在本轮结束后仍按原语语义执行（一般静态加载不会用），但不保留句柄。
		return realSetImmediate(() => {
			try {
				fn(...args);
			} catch (error) {
				records.asyncErrors.push(sanitizeError(error).errorMessage);
			}
		});
	};
	const realFetch = globalThis.fetch;
	globalThis.fetch = async () => {
		records.fetchCalls += 1;
		throw new Error("network disabled by pi-plugin-bench");
	};

	process.on("unhandledRejection", (error) => {
		records.asyncErrors.push(sanitizeError(error).errorMessage);
	});
	process.on("uncaughtException", (error) => {
		records.asyncErrors.push(sanitizeError(error).errorMessage);
	});

	const host = {
		on(event, _handler) {
			records.events.push(String(event));
		},
		registerTool(definition) {
			const name = definition && typeof definition.name === "string" ? definition.name : null;
			records.tools.push({
				name,
				descriptionChars: charCount(definition?.description),
				parametersChars: safeJsonChars(definition?.parameters),
				exposure: typeof definition?.exposure === "string" ? definition.exposure : null,
			});
		},
		registerCommand(name, definition) {
			records.commands.push({
				name: String(name),
				descriptionChars: charCount(definition?.description),
			});
		},
		registerShortcut(key, definition) {
			records.shortcuts.push({
				key: String(key),
				descriptionChars: charCount(definition?.description),
			});
		},
		events: {
			emit(name) {
				records.eventsEmitted.push(String(name));
			},
			on() {},
		},
		getAllTools() {
			return [];
		},
		getActiveTools() {
			return [];
		},
		getSettings() {
			return {};
		},
		getSessionName() {
			return null;
		},
		sendMessage() {},
		sendUserMessage() {},
		appendEntry() {},
		exec: async () => {
			records.execCalls += 1;
			return { code: 1, stdout: "", stderr: "disabled by pi-plugin-bench" };
		},
	};
	// 未实现的宿主 API 一律记录并返回 undefined（不抛），避免把「假宿主缺方法」误报成加载失败。
	const hostProxy = new Proxy(host, {
		get(target, prop) {
			if (prop in target) return target[prop];
			if (typeof prop === "string") {
				records.unknownHostCalls.push(prop);
				return () => undefined;
			}
			return undefined;
		},
	});

	const beforeGlobals = snapshotGlobals();
	let importMs = 0;
	let registerMs = 0;
	let phase = "import";
	let mod;
	try {
		const t0 = performance.now();
		mod = await import(pathToFileURL(arg.entryPath).href);
		importMs = performance.now() - t0;
		phase = "register";
		const register = mod?.default;
		if (typeof register !== "function") {
			throw new Error(`extension default export is not a function (got ${typeof register})`);
		}
		const t1 = performance.now();
		await register(hostProxy);
		registerMs = performance.now() - t1;
	} catch (error) {
		const afterGlobalsFail = snapshotGlobals();
		globalThis.fetch = realFetch;
		writeResult({
			ok: false,
			phase,
			importMs: Number(importMs.toFixed(3)),
			registerMs: Number(registerMs.toFixed(3)),
			...sanitizeError(error),
			globalsAdded: diffGlobals(beforeGlobals, afterGlobalsFail),
			timers: records.timers,
			fetchCalls: records.fetchCalls,
			execCalls: records.execCalls,
		});
		return;
	}
	globalThis.fetch = realFetch;

	const afterGlobals = snapshotGlobals();
	const eventCounts = {};
	for (const event of records.events) eventCounts[event] = (eventCounts[event] ?? 0) + 1;
	const eventListeners = Object.keys(eventCounts)
		.sort()
		.map((event) => ({ event, handlers: eventCounts[event] }));

	writeResult({
		ok: true,
		importMs: Number(importMs.toFixed(3)),
		registerMs: Number(registerMs.toFixed(3)),
		tools: records.tools,
		commands: records.commands,
		shortcuts: records.shortcuts,
		eventListeners,
		eventsEmitted: [...new Set(records.eventsEmitted)].sort(),
		timers: { ...records.timers, delaysMs: [...new Set(records.timers.delaysMs)].sort((a, b) => a - b) },
		fetchCalls: records.fetchCalls,
		execCalls: records.execCalls,
		unknownHostCalls: [...new Set(records.unknownHostCalls)].sort(),
		globalsAdded: diffGlobals(beforeGlobals, afterGlobals),
		asyncErrors: records.asyncErrors.slice(0, 5),
	});
}

try {
	await main();
} catch (error) {
	writeResult({ ok: false, phase: "probe", ...sanitizeError(error) });
}
process.exit(0);
