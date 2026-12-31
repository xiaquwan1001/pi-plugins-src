import assert from "node:assert/strict";
import test from "node:test";
import { inspectAutoWakeAdmission as inspect } from "pi-auto-core/state";
import { createHost } from "./helpers.mjs";
import { SESSION_STOP } from "../src/policy/pool-error.ts";

async function fixture(t) {
	const h = createHost({ on: false, errorNudge: "off" });
	t.after(h.cleanup);
	h.ctx.model = { provider: "offline", id: "gpt-6.3-astra" };
	const entries = [];
	h.ctx.sessionManager.getBranch = () => entries;
	await h.boot();
	const run = async (source, outcome = "completed", messageType = "user") => {
		await h.emit("input", { source, text: "local" });
		await h.emit("before_agent_start", { messageType, systemPromptOptions: {} });
		await h.settle(outcome);
		await h.settled();
	};
	const admission = (sessionId = h.ctx.sessionManager.getSessionId()) => inspect({ sessionId });
	return { h, entries, run, admission };
}

test("final settlement only; automatic success, navigation and reload are not manual recovery", async t => {
	const { h, run, admission } = await fixture(t);
	await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "error" }] });
	assert.equal(admission().state, "allowed");
	await h.settle();
	await h.settled();
	assert.equal(admission().state, "allowed");
	await h.settle("error");
	assert.equal(admission().state, "allowed");
	await h.settled();
	assert.equal(admission().reason, "terminal-error");
	await h.emit("session_tree");
	await h.boot({ reason: "reload" });
	await run("extension");
	await run("interactive", "completed", "custom");
	assert.equal(admission().state, "paused");
	await run("rpc", "error");
	assert.equal(admission().state, "paused");
	await run("rpc");
	assert.equal(admission().state, "allowed");
	await h.settled(true); // Esc skips before_settle
	assert.equal(admission().reason, "aborted");
	const first = h.ctx.sessionManager.getSessionId();
	h.setSessionId("new-session");
	await h.boot({ reason: "new" });
	assert.equal(admission().state, "allowed");
	assert.equal(admission(first).reason, "aborted");
	h.setSessionId(first);
	await h.boot({ reason: "resume" });
	await run("interactive");
	assert.equal(admission().state, "allowed");
});

test("a protocol refusal on a nominally completed turn pauses callbacks, but not a successful retry", async t => {
	const { h, admission } = await fixture(t);
	const model = h.ctx.model;
	const message = { role: "assistant", model: model.id, provider: model.provider, stopReason: "stop", content: [] };
	await h.emit("provider_stream_event", { provider: model.provider, model: model.id, data: { type: "response.refusal.done" } });
	await h.emit("message_end", { message });
	await h.emit("turn_end", { message, outcome: "completed" });
	await h.settle();
	await h.settled();
	assert.equal(admission().state, "paused");
	await h.emit("input", { source: "interactive", text: "local" });
	await h.emit("before_agent_start", { messageType: "user", systemPromptOptions: {} });
	await h.emit("turn_start");
	await h.emit("message_end", { message: { ...message, stopReason: "error", errorMessage: "stream_interrupted" } });
	await h.emit("turn_start");
	await h.emit("message_end", { message });
	await h.emit("turn_end", { message, outcome: "completed" });
	await h.settle();
	await h.settled();
	assert.equal(admission().state, "allowed");
});

test("only confirmed session stops persist across explicit success; old receipts reconstructed on resume", async t => {
	const { h, entries, run, admission } = await fixture(t);
	const message = { role: "assistant", model: h.ctx.model.id, provider: h.ctx.model.provider,
		stopReason: "error", errorMessage: SESSION_STOP, content: [] };
	await h.emit("message_end", { message });
	await h.settle("error");
	await h.settled();
	assert.equal(admission().state, "stopped");
	await run("rpc");
	assert.equal(admission().state, "stopped");
	h.setSessionId("old");
	entries.push({ type: "message", message });
	await h.boot({ reason: "resume" });
	assert.equal(admission().state, "stopped");
});
