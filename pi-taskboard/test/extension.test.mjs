import test from "node:test";
import assert from "node:assert/strict";

import taskboardExtension from "../extensions/pi-taskboard.ts";
import { main as cliMain } from "../src/cli.mjs";

// 与 pi-plugin-kit inChildProcess 的六个 marker 同名单：加载扩展前清掉，避免测试进程被误判为子代理。
const CHILD_ENV_MARKERS = [
	"PI_SUBAGENT_CHILD",
	"PI_SUBAGENT_DEPTH",
	"PI_FABRIC_DEPTH",
	"PI_FABRIC_AGENT_NAME",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_ASYNC_NATIVE_RUNNER",
];

const EXPECTED_ACTIONS = [
	"create",
	"list",
	"show",
	"claim",
	"heartbeat",
	"progress",
	"note",
	"done",
	"fail",
	"block",
	"release",
	"promote",
	"unblock",
	"retry",
	"cancel",
	"dep",
	"resource",
	"config",
	"brief",
	"reap",
	"update",
	"rotate",
	"index",
];

const EXPECTED_PARAMETERS = [
	"acceptance",
	"action",
	"all",
	"archived",
	"artifacts",
	"board",
	"capacity",
	"cwd",
	"depAction",
	"depId",
	"deps",
	"draft",
	"due",
	"dueAt",
	"enabled",
	"error",
	"evidence",
	"expiresAt",
	"file",
	"force",
	"gate",
	"id",
	"keep",
	"key",
	"level",
	"locks",
	"maxAttempts",
	"maxParallel",
	"mode",
	"needs",
	"note",
	"notifyLabel",
	"notifySession",
	"olderThan",
	"percent",
	"pointerFile",
	"priority",
	"ready",
	"recent",
	"reserve",
	"resource",
	"resourceAction",
	"role",
	"spec",
	"specFile",
	"stale",
	"state",
	"summary",
	"title",
	"token",
	"ttl",
	"wait",
];

function withCleanChildEnv(fn, { child = false } = {}) {
	const saved = {};
	for (const name of CHILD_ENV_MARKERS) {
		saved[name] = process.env[name];
		delete process.env[name];
	}
	if (child) process.env.PI_SUBAGENT_CHILD = "1";
	try {
		return fn();
	} finally {
		for (const name of CHILD_ENV_MARKERS) {
			if (saved[name] === undefined) delete process.env[name];
			else process.env[name] = saved[name];
		}
	}
}

function mockPi({ allTools = [], activeTools = [], exposeToolList = true } = {}) {
	const tools = [];
	const commands = [];
	const handlers = {};
	let active = [...activeTools];
	let activeCalls = 0;
	const pi = {
		registerTool: (def) => {
			tools.push(def);
		},
		registerCommand: (name, opts) => {
			commands.push({ name, ...opts });
		},
		on: (event, handler) => {
			(handlers[event] ??= []).push(handler);
		},
	};
	if (exposeToolList) {
		pi.getAllTools = () => allTools;
		pi.getActiveTools = () => [...active];
		pi.setActiveTools = (names) => {
			activeCalls += 1;
			active = [...names];
		};
	}
	return {
		pi,
		tools,
		commands,
		handlers,
		active: () => [...active],
		activeSetCalls: () => activeCalls,
		fire: (event) => {
			for (const handler of handlers[event] ?? []) handler();
		},
	};
}

function load(pi, opts) {
	return withCleanChildEnv(() => taskboardExtension(pi), opts);
}

function loadedExtension() {
	const mock = mockPi();
	load(mock.pi);
	assert.equal(mock.tools.length, 1, "extension must register exactly one tool");
	return mock;
}

function actionsOf(def) {
	return def.parameters.properties.action.anyOf.map((entry) => entry.const);
}

function cliVerbsFromUsage(usage) {
	const verbs = new Set();
	for (const line of usage.split("\n")) {
		// 顶层命令行缩进恰为两个空格；续行缩进更多。顶层多命令用 ` | ` 分隔，
		// `add|rm` / `worker|researcher` 这类子命令/选项备选不带空格，不会被误拆。
		if (!/^ {2}\S/.test(line)) continue;
		for (const segment of line.split(" | ")) {
			const match = /^\s*([a-z][a-z-]*)(?=\s|$|<|\[)/.exec(segment);
			if (match) verbs.add(match[1]);
		}
	}
	return verbs;
}

test("extension registers taskboard as deferred (never direct) with namespace and full action/parameter contract", () => {
	const mock = loadedExtension();
	const def = mock.tools[0];
	assert.equal(def.name, "taskboard");
	assert.notEqual(def.exposure, "direct", "taskboard must not be declared directly to every session");
	assert.equal(def.exposure, "deferred", "deferred exposure supports both tool_search and codemode");
	assert.equal(def.namespace?.name, "taskboard");
	assert.match(def.namespace.description, /机械任务领取栏/);
	assert.match(def.namespace.description, /taskboard --help/);
	assert.match(def.namespace.description, /\/board/);
	assert.deepEqual(actionsOf(def), EXPECTED_ACTIONS, "action enum contract must stay complete");
	assert.deepEqual(Object.keys(def.parameters.properties).sort(), EXPECTED_PARAMETERS, "parameter contract must stay complete");
	assert.deepEqual(def.parameters.required, ["action"]);
	assert.ok(def.description.length <= 450, `description must be slimmed, got ${def.description.length} chars`);
	assert.ok(JSON.stringify(def.parameters).length < 4900, "parameters schema must not grow");
	assert.ok(
		mock.commands.some((command) => command.name === "board"),
		"/board command stays registered alongside the tool",
	);
});

test("extension action enum aligns with CLI usage verbs; CLI-only verbs stay out of the tool", async () => {
	const mock = loadedExtension();
	const actions = actionsOf(mock.tools[0]);
	const help = await cliMain(["help"], { env: {} });
	assert.equal(help.code, 0);
	const cliVerbs = cliVerbsFromUsage(help.stdout);
	for (const action of actions) {
		assert.ok(cliVerbs.has(action), `tool action ${action} must map to a CLI verb`);
	}
	const cliOnly = [...cliVerbs].filter((verb) => !actions.includes(verb)).sort();
	assert.deepEqual(cliOnly, ["boot", "pump", "run"], "only pump/boot/run are CLI-only commands");
});

test("child-process sessions register no tool, command or hook (inChildProcess early return)", () => {
	const mock = mockPi();
	load(mock.pi, { child: true });
	assert.deepEqual(mock.tools, []);
	assert.deepEqual(mock.commands, []);
	assert.deepEqual(Object.keys(mock.handlers), []);
});

test("session_start activates tool_search when it is registered but inactive", () => {
	const mock = mockPi({
		allTools: [
			{ name: "tool_search", exposure: "model-only" },
			{ name: "taskboard", exposure: "deferred" },
		],
		activeTools: ["read", "bash"],
	});
	load(mock.pi);
	assert.equal(mock.handlers.session_start?.length, 1, "session_start hook must be registered once");
	mock.fire("session_start");
	assert.deepEqual(mock.active(), ["read", "bash", "tool_search"]);
	assert.equal(mock.tools.length, 1, "session_start must not re-register the tool");
});

test("session_start leaves the active set alone when tool_search is already active", () => {
	const mock = mockPi({
		allTools: [
			{ name: "tool_search", exposure: "model-only" },
			{ name: "taskboard", exposure: "deferred" },
		],
		activeTools: ["read", "tool_search"],
	});
	load(mock.pi);
	mock.fire("session_start");
	assert.equal(mock.activeSetCalls(), 0);
	assert.deepEqual(mock.active(), ["read", "tool_search"]);
});

test("session_start falls back to activating taskboard itself when tool_search is unavailable", () => {
	const mock = mockPi({
		allTools: [{ name: "taskboard", exposure: "deferred" }],
		activeTools: ["read"],
	});
	load(mock.pi);
	mock.fire("session_start");
	assert.deepEqual(mock.active(), ["read", "taskboard"]);
});

test("session_start hook tolerates a stand-in ExtensionAPI without tool-list methods", () => {
	const mock = mockPi({ exposeToolList: false });
	load(mock.pi);
	assert.doesNotThrow(() => mock.fire("session_start"));
});
