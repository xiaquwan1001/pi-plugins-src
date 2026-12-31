// Real Pi session and mailbox extension, isolated mailbox and in-memory model. No Hub or network.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createAgentSessionFromServices, createAgentSessionServices, SessionManager } from "@earendil-works/pi-coding-agent";
import auto from "../../pi-auto-unified/pi-auto/extensions/pi-auto.ts";
import { inspectAutoWakeAdmission } from "pi-auto-core/state";
import mailbox from "../index.ts";
import { writeMessage } from "../src/contract.mjs";

async function until(predicate) {
	for (let i = 0; i < 200; i++) {
		if (predicate()) return;
		await delay(10);
	}
	assert.fail("mailbox did not wake the model");
}

test("live dispatcher: one failure, two later receipts, no model retry until explicit recovery", async t => {
	const dir = mkdtempSync(join(tmpdir(), "pi-callback-error-sdk-"));
	const root = join(dir, "mailbox");
	const previous = process.env;
	process.env = {
		HOME: dir, PATH: previous.PATH, PI_CODING_AGENT_DIR: dir, PI_MAILBOX_DIR: root,
		PI_AUTO_MODEL_POLICY: join(dir, "policy.json"), PI_AUTO_DEFAULT_ON: "0", PI_MAILBOX_POLL_MS: "10",
	};
	let session, services;
	t.after(async () => {
		try {
			await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session?.dispose();
			await services?.modelRuntime.dispose?.();
		} finally {
			process.env = previous;
			rmSync(dir, { recursive: true, force: true });
		}
	});
	writeFileSync(process.env.PI_AUTO_MODEL_POLICY, JSON.stringify({ schemaVersion: 1, models: ["fixture/local"],
		guidelines: ["local"], steerOnUserInput: "", maxAutoContinue: 0 }));
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { fixture: {
		api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "fixture", models: [{ id: "local" }],
	} } }));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "local", retry: { enabled: false } }));
	const sm = SessionManager.inMemory(dir);
	const sessionId = sm.getSessionId();
	const opts = { root, pid: process.pid, toSessionId: sessionId };
	const errors = [];
	let requests = 0;
	services = await createAgentSessionServices({ cwd: dir, agentDir: dir, resourceLoaderOptions: {
		noExtensions: true, noContextFiles: true, extensionFactories: [mailbox, auto],
	} });
	services.modelRuntime.streamSimple = model => {
		const stream = createAssistantMessageEventStream();
		const response = { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
			usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
		if (++requests === 1) stream.push({ type: "error", reason: "error", error: {
			...response, content: [], stopReason: "error", errorMessage: "400 unknown fixture error",
		} });
		else stream.push({ type: "done", reason: "stop", message: {
			...response, content: [{ type: "text", text: "ok" }], stopReason: "stop",
		} });
		return stream;
	};
	({ session } = await createAgentSessionFromServices({ services, sessionManager: sm }));
	await session.bindExtensions({ mode: "rpc", uiContext: { notify() {}, setStatus() {} }, onError: e => errors.push(e.event) });
	const state = () => inspectAutoWakeAdmission({ sessionId }).state;
	const held = () => readdirSync(join(root, "inbox", String(process.pid))).filter(name => name.endsWith(".held"));
	writeMessage({ ...opts, from: "taskboard", id: "taskboard:first:1:failed:v1", text: "first" });
	await until(() => requests > 0);
	await session.waitForIdle();
	assert.deepEqual(errors, []);
	assert.equal(state(), "paused");
	writeMessage({ ...opts, from: "taskboard", id: "taskboard:second:1:done:v1", text: "second" });
	await until(() => held().length === 1);
	writeMessage({ ...opts, from: "pi-peer-agent", id: "peer-agent:done:third:parent", text: "third" });
	await until(() => held().length === 2);
	assert.equal(requests, 1);
	assert.equal(sm.getBranch().filter(e => e.message?.role === "user").length, 1);
	assert.equal(readFileSync(join(root, "logs/delivered.log"), "utf8").trim().split("\n").length, 1);
	await session.prompt("reviewed", { source: "rpc" });
	await session.waitForIdle();
	assert.equal(state(), "allowed");
	writeMessage({ ...opts, from: "taskboard", id: "taskboard:new:1:done:v1", text: "fresh" });
	await until(() => requests === 3);
	await session.waitForIdle();
	assert.equal(held().length, 2);
	assert.equal(sm.getBranch().filter(e => e.message?.role === "user").length, 3);
	assert.deepEqual(errors, []);
});

test("legacy pending peer wakes idle Pi; live task and peer steer past a queued user follow-up", async t => {
	const dir = mkdtempSync(join(tmpdir(), "pi-callback-sdk-"));
	const root = join(dir, "mailbox");
	const previous = process.env;
	process.env = {
		HOME: dir, PATH: previous.PATH, PI_CODING_AGENT_DIR: dir, PI_MAILBOX_DIR: root,
		PI_MAILBOX_DELIVER: "followUp", PI_MAILBOX_POLL_MS: "15", PI_MAILBOX_STARTUP_PENDING_GRACE_MS: "20",
	};
	let session, services;
	t.after(async () => {
		try {
			await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session?.dispose();
			await services?.modelRuntime.dispose?.();
		} finally {
			process.env = previous;
			rmSync(dir, { recursive: true, force: true });
		}
	});
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { fixture: {
		api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "fixture", models: [{ id: "local" }],
	} } }));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "local", retry: { enabled: false } }));
	const sm = SessionManager.inMemory(dir);
	const sid = sm.getSessionId();
	const pending = join(root, "pending", sid);
	mkdirSync(pending, { recursive: true });
	const peer = { from: "pi-peer-agent", id: `peer-agent:done:w:${sid}`, toSessionId: sid, text: "idle callback", deliverAs: "followUp" };
	writeFileSync(join(pending, "old.json"), JSON.stringify(peer));
	const requests = [], errors = [];
	services = await createAgentSessionServices({ cwd: dir, agentDir: dir, resourceLoaderOptions: {
		noExtensions: true, noContextFiles: true, extensionFactories: [mailbox, pi => {
			pi.registerTool({
				name: "work", label: "work", description: "local", parameters: { type: "object", properties: {} },
				async execute() {
					await session.followUp("user follow-up");
					const opts = { root, pid: process.pid, toSessionId: sid };
					writeMessage({ ...opts, from: "taskboard", id: "taskboard:x:y:1:blocked:v3", text: "task callback" });
					writeMessage({ ...opts, ...peer, id: `peer-agent:done:w2:${sid}`, text: "busy callback" });
					await until(() => session.pendingMessageCount >= 2);
					return { content: [{ type: "text", text: "ok" }], details: {} };
				},
			});
		}],
	} });
	services.modelRuntime.streamSimple = (model, context) => {
		requests.push(JSON.stringify(context.messages.at(-1)));
		if (requests.length > 5) throw new Error("unexpected loop");
		const work = requests.length === 2;
		const reason = work ? "toolUse" : "stop";
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason, message: {
			role: "assistant", api: model.api, provider: model.provider, model: model.id, stopReason: reason,
			timestamp: Date.now(), content: work ? [{ type: "toolCall", id: "work-1", name: "work", arguments: {} }] : [{ type: "text", text: "ok" }],
			usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		} });
		return stream;
	};
	({ session } = await createAgentSessionFromServices({ services, sessionManager: sm }));
	const sent = t.mock.method(session, "sendUserMessage");
	await session.bindExtensions({ mode: "rpc", uiContext: { notify() {} }, onError: e => errors.push(e.event) });
	await until(() => requests.length > 0);
	await session.waitForIdle();
	await session.prompt("start");
	await session.waitForIdle();
	assert.deepEqual(errors, []);
	assert.deepEqual(sent.mock.calls.map(call => call.arguments[1]), [{ deliverAs: "steer" }, { deliverAs: "steer" }]);
	assert.equal(requests.length, 4);
	assert.match(requests[0], /idle callback/);
	assert.match(requests[2], /task callback/);
	assert.match(requests[2], /busy callback/);
	assert.match(requests[3], /user follow-up/);
	assert.equal(sm.getBranch().filter(e => e.message?.role === "user").length, 4);
});
