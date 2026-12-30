// Real Pi session and mailbox extension, isolated mailbox and in-memory model. No Hub or network.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createAgentSessionFromServices, createAgentSessionServices, SessionManager } from "@earendil-works/pi-coding-agent";
import mailbox from "../index.ts";
import { writeMessage } from "../src/contract.mjs";

async function until(predicate) {
	for (let i = 0; i < 200; i++) {
		if (predicate()) return;
		await delay(10);
	}
	assert.fail("mailbox did not wake the model");
}

test("legacy pending peer wakes idle Pi; live task and peer steer past a queued user follow-up", async t => {
	const dir = mkdtempSync(join(tmpdir(), "pi-callback-sdk-"));
	const root = join(dir, "mailbox");
	const previous = process.env;
	process.env = {
		HOME: dir, PATH: previous.PATH, PI_CODING_AGENT_DIR: dir, PI_MAILBOX_DIR: root,
		PI_MAILBOX_DELIVER: "followUp", PI_MAILBOX_POLL_MS: "15", PI_MAILBOX_STARTUP_PENDING_GRACE_MS: "20",
	};
	let session;
	t.after(() => {
		session?.dispose();
		process.env = previous;
		rmSync(dir, { recursive: true, force: true });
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
	const requests = [], inputs = [], errors = [], starts = [];
	const services = await createAgentSessionServices({ cwd: dir, agentDir: dir, resourceLoaderOptions: {
		noExtensions: true, noContextFiles: true, extensionFactories: [mailbox, pi => {
			pi.on("input", e => {
				inputs.push(e.text);
				if (e.source === "extension") return { action: "handled" };
			});
			pi.on("before_agent_start", e => { starts.push(e.messageType); });
			pi.registerTool({
				name: "work", label: "work", description: "local", parameters: { type: "object", properties: {} },
				async execute() {
					await session.followUp("user follow-up");
					const opts = { root, pid: process.pid, toSessionId: sid };
					writeMessage({ ...opts, from: "taskboard", id: "taskboard:x:y:1:blocked:v3", text: "task callback" });
					writeMessage({ ...opts, ...peer, id: `peer-agent:done:w2:${sid}`, text: "busy callback" });
					await until(() => sent.mock.callCount() === 2);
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
	const sent = t.mock.method(session, "sendCustomMessage");
	await session.bindExtensions({ mode: "rpc", uiContext: { notify() {} }, onError: e => errors.push(e.event) });
	await until(() => requests.length > 0);
	await session.waitForIdle();
	await session.prompt("start");
	await session.waitForIdle();
	assert.deepEqual(errors, []);
	assert.deepEqual(starts, ["custom", "user"]);
	assert.deepEqual(inputs, ["start", "user follow-up"]);
	assert.equal(requests.length, 4);
	assert.match(requests[0], /idle callback/);
	assert.match(requests[2], /task callback/);
	assert.match(requests[2], /busy callback/);
	assert.match(requests[3], /user follow-up/);
	const notices = sm.getBranch().filter(e => e.type === "custom_message");
	assert.deepEqual(notices.map(e => [e.customType, e.display]), Array(2).fill(["pi-mailbox:completion", true]));
	assert.equal(sm.getBranch().filter(e => e.message?.role === "user").length, 2);
});
