import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { listSpawned, spawn } from "../src/spawn-api.mjs";
import { hubSpawn } from "../src/transports/hub.mjs";
import { makeIsolation, longBrief, startFakeHub } from "./helpers.mjs";

const model = "fixture/org/vision";
async function setup(t) {
	const { root, env, cleanup } = makeIsolation();
	t.after(cleanup);
	const cwd = fs.realpathSync(root);
	const state = { echo: model, liveModel: model, dedupe: false };
	const hub = await startFakeHub({
		create: () => ({ status: 201, body: { dedupe: state.dedupe, session: { id: "s1", model: state.echo } } }),
		list: () => ({ status: 200, body: { sessions: [{ id: "s1", live: true, cwd, model: state.liveModel }] } }),
	});
	t.after(hub.close);
	env.PI_HUB_URL = hub.url;
	return { hub, state, env, input: { cwd, kickoff: longBrief(), model }, deps: { env, presence: [] } };
}

test("input gate rejects ambiguous pins and reuse, dry-run is local", async t => {
	const { hub, input, deps, env } = await setup(t);
	for (const bad of [null, 123, "", " ", "vision", "fixture//vision", "fixture/--bad", "fixture/vis*", "fixture/m\n"]) {
		assert.equal((await spawn({ ...input, model: bad }, deps)).reason, "invalid_input");
	}
	assert.equal((await spawn({ ...input, reuseLive: true }, deps)).reason, "invalid_input");
	assert.equal((await spawn({ ...input, dryRun: true }, deps)).model, model);
	assert.equal(hub.requests.length, 0);
	assert.ok(!fs.existsSync(path.join(env.PI_CODING_AGENT_DIR, "state")));
});

test("both Hub model shapes work, metadata survives; changing only model changes both idempotency keys", async t => {
	const { hub, input, deps, env, state } = await setup(t);
	state.echo = { provider: "fixture", id: "org/vision", name: "not persisted" };
	const first = await spawn(input, deps);
	assert.equal(first.model, model);
	assert.equal((await listSpawned(deps))[0].model, model);
	const audit = fs.readFileSync(path.join(env.PI_CODING_AGENT_DIR, "state/session-spawn/audit.log"), "utf8");
	assert.equal(JSON.parse(audit).model, model);
	assert.ok(!audit.includes("not persisted"));
	state.echo = model;
	assert.equal((await spawn(input, deps)).operationKey, first.operationKey);
	state.echo = "fixture/other";
	const next = await spawn({ ...input, model: state.echo }, deps);
	assert.notEqual(first.operationKey, next.operationKey);
	const posts = hub.requests.filter(r => r.method === "POST");
	assert.equal(posts.length, 6);
	for (const i of [0, 2, 4]) {
		assert.equal(posts[i].body.model, i === 4 ? state.echo : model);
		assert.equal(posts[i].body.clientRequestId, posts[i + 1].body.clientMessageId);
		assert.match(posts[i + 1].body.text, /【交接进度文件】/);
		assert.ok(!posts[i + 1].body.text.includes(input.kickoff));
	}
});

test("missing/wrong confirmation never posts a prompt; replay and prompt-only retry verify live identity", async t => {
	const { hub, input, state, deps } = await setup(t);
	for (const echo of [undefined, null, "org/vision", "fixture/other", { provider: "other", id: "org/vision" }]) {
		state.echo = echo;
		const result = await spawn(input, deps);
		assert.equal(result.reason, "model_not_applied");
		assert.equal(result.retryable, false);
		assert.equal(result.sessionId, "s1");
		assert.equal(result.sessionCreated, true);
		assert.equal(result.promptFailed, undefined);
	}
	state.echo = model;
	state.dedupe = true;
	state.liveModel = "fixture/default";
	assert.equal((await spawn(input, deps)).reason, "model_not_applied");
	const retry = { ...input, existingSessionId: "s1" };
	assert.equal((await spawn(retry, deps)).reason, "model_not_applied");
	assert.equal(hub.requests.some(r => r.path.endsWith("/prompt")), false);
	assert.deepEqual(await listSpawned(deps), []);
	state.liveModel = model;
	assert.equal((await spawn(retry, deps)).model, model);
	assert.equal(hub.requests.filter(r => r.path.endsWith("/prompt")).length, 1);
	assert.equal(hub.requests.filter(r => r.method === "POST" && r.path === "/v1/sessions").length, 6);
	const invalid = await hubSpawn({ url: hub.url }, { cwd: input.cwd, model: "bare", brief: input.kickoff });
	assert.equal(invalid.reason, "invalid_input");
});
