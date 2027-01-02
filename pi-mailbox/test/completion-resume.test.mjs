// CLI → isolated local Hub stub → normal pending drain. No live session or production mailbox.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { recordAutoWakeAdmission } from "pi-auto-core/state";
import { readWaitingEntriesForSession } from "pi-auto-core/contract";
import { drainInbox } from "../src/delivery/drain.ts";
import { resolveDeliverAs } from "../src/delivery/plan.ts";
import { drainPendingForSession } from "../src/delivery/pending.ts";

const run = promisify(execFile);
const bin = path.resolve(import.meta.dirname, "../bin/mailbox-send");
const recipient = "parent-123";

async function fixture(t) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "mb-resume-"));
	const root = path.join(home, "mailbox");
	const agent = path.join(home, "agent");
	const bucket = path.join(agent, "sessions", "--parent--");
	const cwd = path.join(home, "parent");
	const inboxDir = path.join(root, "inbox", String(process.pid));
	const pending = path.join(root, "pending", recipient);
	const requests = [];
	const server = http.createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		requests.push([req.method, req.url, JSON.parse(body), fs.readdirSync(pending).length]);
		server.hasAuth = !!req.headers.authorization;
		res.writeHead(server.status ?? 201);
		res.end(JSON.stringify({ session: { id: recipient } }));
	});
	t.after(() => { server.close(); fs.rmSync(home, { recursive: true, force: true }); });
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	const env = {
		HOME: home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent, PI_MAILBOX_DIR: root,
		PI_AUTO_AGENT_STATE: path.join(home, "auto"), PI_HUB_CONFIG_DIR: path.join(home, "hub"),
		PI_HUB_URL: "http://127.0.0.1:" + server.address().port,
	};
	for (const key of ["PI_MAILBOX_DIR", "PI_AUTO_AGENT_STATE"]) {
		const before = process.env[key];
		process.env[key] = env[key];
		t.after(() => { if (before == null) delete process.env[key]; else process.env[key] = before; });
	}
	for (const dir of [bucket, cwd, inboxDir]) fs.mkdirSync(dir, { recursive: true });
	const file = path.join(bucket, "2026-12-01T00-00-00-000Z_" + recipient + ".jsonl");
	fs.writeFileSync(file, JSON.stringify({ type: "session", id: recipient, cwd }) + "\n");
	const send = (args = [], extra = {}) => run(process.execPath, [bin, "--session-id", recipient, "--queue-if-offline",
		"--id", "msg-1", ...args, "--", "test"], { env: { ...env, PI_MAILBOX_RESUME_IF_OFFLINE: "1", ...extra } });
	return { cwd, file, env, pending, root, inboxDir, requests, send, server };
}

test("both producers queue once before resume; same poll makes a single turn, preserves each id", async t => {
	const { env, cwd, root, inboxDir, pending, requests } = await fixture(t);
	const program = `import { sendCompletionNotification } from "./pi-peer-agent/src/completion.mjs";
		import { sendTaskNotification } from "./pi-taskboard/src/mailbox.mjs";
		const peer = sendCompletionNotification({ sessionId: "w", targetSession: "${recipient}", goal: "first" }, {endReason:"idle"});
		const task = sendTaskNotification({session: "${recipient}", taskId: "t-1", attempt: 2, version: 5,
			title: "second", event: "blocked", workerSession: "w-2"});
		if (!peer.queued || !task.queued) process.exitCode = 1;`;
	await run(process.execPath, ["--input-type=module", "-e", program], {
		cwd: path.resolve(import.meta.dirname, "../.."),
		env: { ...env, PI_SESSION_SPAWN_MAILBOX_BIN: bin, PI_TASKBOARD_MAILBOX_BIN: bin, PI_MAILBOX_DELIVER: "followUp" },
	});
	assert.deepEqual(requests, [1, 2].map(n => ["POST", "/v1/sessions", { id: recipient, cwd }, n]));
	const pendingFiles = fs.readdirSync(pending);
	assert.equal(pendingFiles.length, 2);
	const copies = pendingFiles.map(name => [name, fs.readFileSync(path.join(pending, name))]);
	for (const [, data] of copies) assert.equal(JSON.parse(data).deliverAs, "steer");
	const drain = () => drainPendingForSession({ root, inboxDir, sessionId: recipient });
	assert.equal(drain(), 2);
	assert.deepEqual(readWaitingEntriesForSession(null, recipient, { env }), []);
	const sent = [];
	assert.equal(drainInbox({ root, inboxDir, self: { pid: process.pid, sessionId: recipient }, send: text => sent.push(text) }), 1);
	assert.deepEqual(sent, ["【pi:peer-agent】 goal“first” done · pi --session w\n【pi:taskboard】 goal“second” blocking · pi --session w-2"]);
	for (const [name, data] of copies) fs.writeFileSync(path.join(pending, name), data);
	assert.equal(drain(), 0, "both message ids are already accounted for");
});

test("negative admission keeps offline callbacks from resuming the owner; receive also checks pending and duplicates", async t => {
	const { env, root, inboxDir, requests, send } = await fixture(t);
	const target = { sessionId: recipient };
	const self = { ...target, pid: process.pid };
	const sent = [];
	const poll = () => drainInbox({ root, inboxDir, self, send: text => sent.push(text) });
	const id = "taskboard:t:1:done:v1";
	await send(["--from", "taskboard", "--id", id], { PI_MAILBOX_RESUME_IF_OFFLINE: "0" }); // queued before failure
	assert.ok(recordAutoWakeAdmission({ ...target, reason: "terminal-error" }, { env }));
	await send(["--from", "pi-peer-agent", "--id", "peer-agent:done:worker:parent"]);
	assert.ok(recordAutoWakeAdmission({ ...target, reason: "session-stopped" }, { env }));
	await send(["--from", "taskboard", "--id", "taskboard:t:2:failed:v2"]);
	assert.deepEqual(requests, []);
	assert.equal(drainPendingForSession({ root, inboxDir, ...target }), 3);
	assert.deepEqual(readWaitingEntriesForSession(null, recipient, { env }), []);
	fs.writeFileSync(path.join(inboxDir, "duplicate.json"), JSON.stringify({ id, from: "taskboard", text: "duplicate" }));
	fs.writeFileSync(path.join(inboxDir, "ordinary.json"), JSON.stringify({ from: "manual", text: "ordinary" }));
	assert.equal(poll(), 1);
	assert.equal(poll(), 0);
	assert.deepEqual(sent, ["【pi:mailbox】 ordinary"]);
	assert.equal(fs.readdirSync(inboxDir).filter(n => n.endsWith(".held")).length, 4);
	const held = fs.readFileSync(path.join(root, "logs/held.log"), "utf8").trim().split("\n").map(JSON.parse);
	assert.equal(held.length, 4);
	assert.ok(held.every(row => row.reason === "session-stopped" && !("text" in row)));
	assert.doesNotMatch(fs.readFileSync(path.join(root, "logs/delivered.log"), "utf8"), /taskboard|peer-agent/);
	await send(["--from", "pi-peer-agent", "--id", "peer-agent:reuse:w:digest"]);
	assert.equal(requests.length, 1, "explicit reuse is not a completion");
});

test("pending: manual --from pi-auto steers, old handoff stays out and paused callbacks stay held", async t => {
	const { env, root, inboxDir, requests, send, pending } = await fixture(t);
	const target = { sessionId: recipient };
	assert.ok(recordAutoWakeAdmission({ ...target, reason: "session-stopped" }, { env }));
	await send(["--from", "pi-auto", "--id", "manual", "--follow-up"], { PI_MAILBOX_RESUME_IF_OFFLINE: "0" });
	await send(["--from", "pi-peer-agent", "--id", "peer-agent:done:worker:parent"]);
	assert.deepEqual(requests, []);
	fs.writeFileSync(path.join(pending, "legacy.json"), JSON.stringify({
		from: "pi-auto", kind: "handoff", text: "old", id: "legacy", toSessionId: recipient,
	}));
	assert.equal(drainPendingForSession({ root, inboxDir, ...target }), 3);
	assert.deepEqual(readWaitingEntriesForSession(null, recipient, { env }), []);
	const sent = [];
	assert.equal(drainInbox({ root, inboxDir, self: { pid: process.pid, ...target },
		send: (text, attachments, mode) => sent.push([text, attachments, mode]) }), 1);
	assert.deepEqual(sent, [["【pi:mailbox】 test", [], "steer"]]);
	assert.deepEqual(fs.readdirSync(inboxDir).map(f => path.extname(f)).sort(), [".held", ".stale"]);
	const ledger = JSON.parse(fs.readFileSync(path.join(root, "state", "delivered-ids.json"), "utf8"));
	assert.deepEqual(Object.keys(ledger.ids), ["manual"]);
});

test("all mailbox messages resolve to steer; taskboard review/round callbacks are recognized as completions", () => {
	const env = { PI_MAILBOX_DELIVER: "followUp" };
	const peer = { from: "pi-peer-agent", id: "peer-agent:done:worker:caller" };
	const tasks = ["done", "failed", "blocked", "cancelled", "review-required", "follow-up", "todo"].map(status => ({
		from: "taskboard", id: `taskboard:project:ticket:1:${status}:v2`,
	}));
	for (const message of [peer, ...tasks]) {
		assert.equal(resolveDeliverAs(message, env), "steer");
		assert.equal(resolveDeliverAs({ ...message, deliverAs: "followUp" }, {}), "steer");
	}
	for (const message of [
		{ ...peer, from: "manual" }, { ...peer, attachments: [{ path: "/tmp/file" }] },
		{ ...peer, id: "peer-agent:reuse:w:digest" }, { from: "taskboard", id: "taskboard:t:1:claimed:v4" },
	]) assert.equal(resolveDeliverAs(message, env), "steer");
});

test("ordinary mail and reuse steer in separate batches; adjacent callbacks (including review-required/follow-up) steer together", async t => {
	const { root, inboxDir } = await fixture(t);
	const items = [
		["pi-peer-agent", "peer-agent:done:w:p", "first"],
		["pi-peer-agent", "peer-agent:reuse:w:digest", "kickoff", "followUp"],
		["taskboard", "taskboard:t:1:done:v4", "second"],
		["pi-auto", "manual-a", "A", "followUp"],
		["taskboard", "taskboard:other", "note"],
		["pi-auto", "manual-b", "B"],
		["taskboard", "taskboard:t:2:failed:v5", "third"],
		["manual", "message", "hello", "followUp"],
		["pi-peer-agent", "peer-agent:done:w2:p", "fourth"],
		["taskboard", "taskboard:t:3:blocked:v6", "fifth", "followUp"],
		["taskboard", "taskboard:t:4:review-required:v7", "sixth", "followUp"],
		["taskboard", "taskboard:t:5:follow-up:v8", "seventh", "followUp"],
	];
	const sent = [];
	for (const [i, [from, id, text, deliverAs = "steer"]] of items.entries()) {
		fs.writeFileSync(path.join(inboxDir, String(i).padStart(2, "0") + ".json"), JSON.stringify({ from, id, text, deliverAs }));
	}
	drainInbox({ root, inboxDir, self: { pid: process.pid, sessionId: recipient },
		send: (text, _attachments, mode) => sent.push([text, mode]) });
	assert.deepEqual(sent, [
		["【pi:mailbox】 first", "steer"], ["【pi:mailbox】 kickoff", "steer"],
		["【pi:mailbox】 second", "steer"], ["【pi:mailbox】 A", "steer"],
		["【pi:mailbox】 note", "steer"], ["【pi:mailbox】 B", "steer"],
		["【pi:mailbox】 third", "steer"], ["【pi:mailbox】 hello", "steer"],
		["【pi:mailbox】 fourth\n【pi:mailbox】 fifth\n【pi:mailbox】 sixth\n【pi:mailbox】 seventh", "steer"],
	]);
});

test("only a matching headless task callback runs independently of the dispatcher's Hub session", async t => {
	const { env, requests, server } = await fixture(t);
	const program = `import { sendTaskNotification } from "./pi-taskboard/src/mailbox.mjs";
		const task = sendTaskNotification({ env: process.env, session: "${recipient}", taskId: "t", attempt: 1,
			version: 2, title: "finish", event: "done", workerSession: "worker" });
		if (!task.queued || !process.env.PI_HUB_TOKEN) process.exitCode = 1;`;
	for (const id of ["worker", "other"]) {
		await run(process.execPath, ["--input-type=module", "-e", program], {
			cwd: path.resolve(import.meta.dirname, "../.."),
			env: { ...env, PI_TASKBOARD_MAILBOX_BIN: bin, PI_HUB: "1", PI_HUB_TOKEN: "fixture-only",
				PI_SESSION_ID: id, PI_TASKBOARD_WORKER: "1", PI_TASKBOARD_TASK_ID: "t", PI_TASKBOARD_RUN_ID: "worker" },
		});
		assert.equal(server.hasAuth, id !== "worker");
	}
	assert.equal(requests.length, 2);
});

test("managed sender retains its session authorization; no retry or forwarding local config to a different listener", async t => {
	const { env, send, requests, server } = await fixture(t);
	fs.mkdirSync(env.PI_HUB_CONFIG_DIR);
	const listen = path.join(env.PI_HUB_CONFIG_DIR, "listen.json");
	fs.writeFileSync(listen, JSON.stringify({ port: server.address().port }));
	server.status = 403;
	await send([], { PI_HUB: "1", PI_HUB_TOKEN: "test-only" });
	assert.equal(server.hasAuth, true);
	assert.equal(requests.length, 1);
	fs.writeFileSync(listen, JSON.stringify({ port: 1 }));
	fs.writeFileSync(path.join(env.PI_HUB_CONFIG_DIR, "token"), "fixture-only", { mode: 0o600 });
	await send();
	assert.equal(requests.length, 1);
});

test("no resume for ordinary queues, dry runs, unknown or ambiguous identities, online or non-local targets", async t => {
	const { env, file, pending, root, requests, send } = await fixture(t);
	await assert.rejects(send(["--session-id", "../outside"]), { code: 2 });
	await send(["--dry-run"]);
	assert.equal(fs.existsSync(pending), false);
	await send([], { PI_MAILBOX_RESUME_IF_OFFLINE: "0" });
	await send(["--expires-at", "2020-01-01T00:00:00Z"]);
	assert.ok(JSON.parse(fs.readFileSync(path.join(pending, "msg-1.json"))).expiresAt);
	await send([], { PI_HUB_URL: "https://example.invalid" });
	const other = file.replace("2026-", "2025-");
	fs.copyFileSync(file, other);
	await send();
	fs.unlinkSync(other);
	fs.writeFileSync(file, JSON.stringify({ type: "session", id: "parent-1234", cwd: env.HOME }));
	await send();
	fs.unlinkSync(file);
	await send();
	fs.writeFileSync(file, JSON.stringify({ type: "session", id: recipient, cwd: env.HOME }));
	fs.mkdirSync(path.join(root, "presence"));
	fs.writeFileSync(path.join(root, "presence", process.pid + ".json"), JSON.stringify({
		pid: process.pid, sessionId: recipient, cwd: env.HOME, heartbeatAt: new Date().toISOString(), busy: false,
	}));
	const live = await send(["--include-self"]);
	assert.doesNotMatch(live.stdout, /queued/);
	assert.deepEqual(requests, []);
});

test("resume rejection leaves one pending message; no retry, prompt or new peer", async t => {
	const { server, send, root, requests, pending } = await fixture(t);
	server.status = 409;
	assert.match((await send()).stdout, /^queued id=msg-1 /);
	assert.equal(requests.length, 1);
	assert.deepEqual(fs.readdirSync(pending), ["msg-1.json"]);
	assert.equal(JSON.parse(fs.readFileSync(path.join(root, "logs", "resume.log"), "utf8")).result, "http-409");
});
