import test from "node:test";
import assert from "node:assert/strict";

import taskboardExtension from "../extensions/pi-taskboard.ts";
import { main as cliMain } from "../src/cli.mjs";
import { tempBoard, writeFakeMailbox } from "./helpers.mjs";
import path from "node:path";
import fs from "node:fs";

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
	"inbox",
	"ack",
	"show",
	"dispatch",
	"claim",
	"heartbeat",
	"progress",
	"note",
	"advance",
	"continue",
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
	"probe",
	"check",
	"config",
	"brief",
	"reap",
	"update",
	"rotate",
	"index",
	"report",
	"resume",
];

const EXPECTED_PARAMETERS = [
	"acceptance",
	"action",
	"all",
	"allowDegraded",
	"archived",
	"artifacts",
	"autoDispatch",
	"board",
	"capacity",
	"checkpoints",
	"constraints",
	"cwd",
	"depAction",
	"depId",
	"deps",
	"dispatchLimit",
	"dispatchProvider",
	"dispatchable",
	"draft",
	"dryRun",
	"due",
	"dueAt",
	"enabled",
	"error",
	"event",
	"evidence",
	"expectedVersion",
	"expiresAt",
	"file",
	"force",
	"gate",
	"id",
	"intent",
	"keep",
	"key",
	"level",
	"locks",
	"maxAttempts",
	"maxBytes",
	"maxParallel",
	"mode",
	"model",
	"needs",
	"next",
	"note",
	"notifyLabel",
	"notifySession",
	"offset",
	"olderThan",
	"percent",
	"pick",
	"pointerFile",
	"priority",
	"probeAction",
	"probeCmd",
	"probeName",
	"probeTimeout",
	"ready",
	"recent",
	"resource",
	"resourceAction",
	"role",
	"rounds",
	"scopeDir",
	"spec",
	"specFile",
	"stale",
	"state",
	"strict",
	"summary",
	"title",
	"token",
	"truncate",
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
	assert.ok(JSON.stringify(def.parameters).length < 7600, "parameters schema must not grow past budget");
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
	assert.deepEqual(cliOnly, ["handoff", "reclaim", "review", "run"], "handoff/reclaim/review/run are CLI-only commands");
});

test("tool create and /board inbox use the host workspace even if process.cwd() differs", async t => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	for (const key of ["PI_CODING_AGENT_DIR", "PI_TASKBOARD_STATE", "PI_MAILBOX_DIR"]) {
		const old = process.env[key];
		t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
		process.env[key] = g.env[key];
	}
	const mock = loadedExtension();
	const notices = [];
	const ctx = { cwd: g.cwd, sessionManager: { getSessionId: () => "caller" }, ui: { notify: text => notices.push(text) } };
	const run = args => mock.tools[0].execute("id", args, undefined, undefined, ctx);
	const cwd = path.join(g.dir, "target");
	fs.mkdirSync(cwd);
	const created = await run({ action: "create", title: "remote", cwd, model: "fixture/first" });
	assert.equal(created.details.task.model, "fixture/first");
	assert.equal(created.details.ok, true);
	const id = created.details.task.id;
	const updated = await run({ action: "update", id, model: "fixture/next" });
	assert.equal(updated.details.task.model, "fixture/next");
	const preview = await run({ action: "dispatch", cwd, dryRun: true, model: "fixture/next", dispatchProvider: "peer" });
	assert.equal(preview.details.wouldDispatch[0].model, "fixture/next");
	const inbox = await run({ action: "inbox" });
	assert.equal(inbox.details.items[0].id, id);
	await mock.commands.find(c => c.name === "board").handler("inbox", ctx);
	assert.equal(notices[0], inbox.content[0].text);
	assert.equal((await run({ action: "ack" })).isError, true);
});

test("tool and /board share the round budget, follow-up event and continuation", async t => {
	const g = tempBoard();
	t.after(g.cleanup);
	writeFakeMailbox(g);
	for (const key of ["PI_CODING_AGENT_DIR", "PI_TASKBOARD_STATE", "PI_MAILBOX_DIR", "PI_TASKBOARD_WORKER", "PI_TASKBOARD_MAILBOX_BIN", "FAKE_MAILBOX_LOG", "FAKE_MAILBOX_CFG", ...CHILD_ENV_MARKERS]) {
		const old = process.env[key];
		t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
		if (g.env[key] && !CHILD_ENV_MARKERS.includes(key)) process.env[key] = g.env[key];
		else delete process.env[key];
	}
	const mock = loadedExtension();
	const notices = [];
	const ctx = { cwd: g.cwd, sessionManager: { getSessionId: () => "owner" }, ui: { notify: text => notices.push(text) } };
	const run = args => mock.tools[0].execute("id", args, undefined, undefined, ctx);
	const { id } = (await run({ action: "create", title: "round", rounds: 2 })).details.task;
	const step = { action: "advance", id, intent: "test", summary: "patch", evidence: ["src:12"], next: "run tests" };
	const first = (await run({ action: "claim", id })).details;
	assert.equal((await run({ ...step, token: first.token, rounds: 3 })).isError, true);
	assert.equal((await run({ ...step, token: first.token })).details.task.round, 2);
	const second = (await run({ action: "claim", id })).details;
	assert.match((await run({ ...step, token: second.token })).content[0].text, /state=follow-up/);
	const list = await run({ action: "list", intent: "test", state: "follow-up" });
	assert.match(list.content[0].text, /intent:test/);
	const event = list.details.tasks[0].followup.eventId;
	await mock.commands.find(c => c.name === "board").handler("show " + id, ctx);
	assert.ok(notices[0].includes("continue " + id + " --event " + event));
	assert.equal((await run({ action: "continue", id, event })).details.task.round, 3);
});

test("child-process sessions register no tool, command or hook (inChildProcess early return)", () => {
	const mock = mockPi();
	load(mock.pi, { child: true });
	assert.deepEqual(mock.tools, []);
	assert.deepEqual(mock.commands, []);
	assert.deepEqual(Object.keys(mock.handlers), []);
});

test("extension registers no session_start hook and never auto-activates tool_search/taskboard", () => {
	const mock = mockPi({
		allTools: [
			{ name: "tool_search", exposure: "model-only" },
			{ name: "taskboard", exposure: "deferred" },
		],
		activeTools: ["read", "bash"],
	});
	load(mock.pi);
	assert.equal(mock.handlers.session_start, undefined, "不得注册无条件 session_start 激活钩子");
	mock.fire("session_start");
	assert.equal(mock.activeSetCalls(), 0, "session_start 不得调用 setActiveTools");
	assert.deepEqual(mock.active(), ["read", "bash"], "活跃工具面保持用户/宿主原样");
	assert.equal(mock.tools.length, 1, "工具仍正常注册（deferred，不自动激活）");
});

test("session_start with a stand-in ExtensionAPI without tool-list methods does not throw", () => {
	const mock = mockPi({ exposeToolList: false });
	load(mock.pi);
	assert.doesNotThrow(() => mock.fire("session_start"));
});
