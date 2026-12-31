import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createTask, dispatchTasks, showTask, updateTask, openDb } from "../src/core.mjs";
import { main } from "../src/cli.mjs";
import { tempBoard, waitForFile, writeFakePi } from "./helpers.mjs";

const model = "fixture/org/vision";
function board(t) {
	const g = tempBoard();
	t.after(g.cleanup);
	return g;
}

test("model follows create/update, idempotency, dry-run, auto dispatch and old DB migration", async t => {
	const { cwd, env } = board(t);
	const db = openDb({ env });
	db.exec("ALTER TABLE tasks DROP COLUMN model; PRAGMA user_version=10");
	db.close();
	const cli = async (...args) => JSON.parse((await main([...args, "--json"], { env, cwdDefault: cwd })).stdout);
	for (const bad of ["", "vision", "fixture/", "fixture/--foo", "p/a b", "p/*"]) {
		assert.equal((await cli("create", "bad", "--model=" + bad)).reason, "invalid-model");
	}
	const create = id => cli("create", "test", "--model", id, "--key", "stable");
	const { task } = await create(model);
	assert.equal(task.model, model);
	assert.ok((await create(model)).idempotent_replay);
	assert.equal((await create("fixture/other")).reason, "idem-conflict");
	assert.equal((await cli("update", task.id, "--model", "none")).task.model, null);
	assert.equal((await cli("dispatch", "--model", model, "--dry-run")).wouldDispatch[0].model, model);
	assert.equal((await cli("show", task.id)).task.model, null);
	assert.equal((await cli("dispatch", "--model=bad")).reason, "invalid-model");
	assert.ok((await cli("config", task.board, "--auto-dispatch", "on")).ok);
	const updated = await cli("update", task.id, "--model", model, "--dry-run", "--transport", "peer");
	assert.equal(updated.autoDispatch.wouldDispatch[0].model, model);
	assert.equal((await cli("list")).tasks[0].model, model);
});

test("unverifiable subagent and conflicting dispatch skip before reservation; peer receives exact pin", async t => {
	const { cwd, env } = board(t);
	const { task } = createTask({ title: "first", cwd, model }, { env });
	const { task: other } = createTask({ title: "second", cwd }, { env });
	const demo = await dispatchTasks({ cwd, transport: "subagent", model, dryRun: true }, { env });
	assert.deepEqual(demo.skipped.map(s => s.reason), ["model-unsupported", "model-unsupported"]);
	const target = "fixture/other";
	const result = await dispatchTasks({ cwd, transport: "peer", model: target }, { env, peerRun(bin, args) {
		assert.equal(args[args.indexOf("--model") + 1], target);
		assert.equal(updateTask(other.id, { model }, { env }).reason, "invalid-state");
		return { status: 0, stdout: JSON.stringify({ ok: true, sessionId: "fixture-id", model: target }) };
	} });
	assert.equal(result.skipped[0].reason, "model-conflict");
	assert.equal(result.dispatched[0].model, target);
	assert.equal(showTask(task.id, { env }).task.attempt, 0);
	assert.equal(showTask(other.id, { env }).task.model, target);
	assert.equal(updateTask(other.id, { model: "none" }, { env }).reason, "invalid-state");
	const denied = await dispatchTasks({ cwd, transport: "peer" }, { env, peerRun: () => ({ status: 3,
		stdout: JSON.stringify({ ok: false, reason: "model_not_applied", retryable: false }) }) });
	assert.equal(denied.failed[0].retryable, false);
	assert.equal(showTask(task.id, { env }).task.state, "failed");
});

test("headless executable without the admission hook never receives a pointer", async t => {
	const g = board(t);
	const { cwd, env } = g;
	const { out } = writeFakePi(g);
	createTask({ cwd, title: "private", model }, { env });
	const result = await dispatchTasks({ cwd, transport: "headless" }, { env });
	assert.equal(result.failed[0].reason, "model-not-applied");
	const { argv } = JSON.parse(fs.readFileSync(out));
	assert.deepEqual(argv.slice(-5, -1), ["--provider", "fixture", "--model", "org/vision"]);
	assert.doesNotMatch(argv.join(" "), /private|briefs|交接进度文件/);
});

// Run the workspace Pi CLI, isolated from the user's providers, resources and credentials.
// A second explicit extension captures the transformed input and stops before any provider call.
for (const requested of [model, "fixture/org/vis", "fixture/unknown-id"]) {
	test("Pi print input admission: " + requested, async t => {
		const g = board(t);
		const { cwd, dir } = g;
		const agent = path.join(dir, "agent");
		const capture = path.join(dir, "capture.js");
		const receipt = path.join(dir, "receipt");
		const bin = path.join(dir, "pi.mjs");
		const cli = new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href;
		const env = { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent, PI_TASKBOARD_PI_BIN: bin,
			PI_TASKBOARD_STATE: g.env.PI_TASKBOARD_STATE };
		fs.mkdirSync(agent);
		fs.writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: { fixture: {
			api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "fixture-only",
			models: [{ id: "default" }, { id: "org/vision" }],
		} } }));
		fs.writeFileSync(capture, 'import fs from "node:fs"; export default pi => { pi.on("input", (event, ctx) => { fs.writeFileSync(' +
			JSON.stringify(receipt) + ', JSON.stringify([ctx.model.id, event.text])); return {action:"handled"}; }); };');
		fs.writeFileSync(bin, '#!/usr/bin/env node\nprocess.argv.push("--offline", "--no-extensions", "--extension", ' +
			JSON.stringify(capture) + '); await import(' + JSON.stringify(cli) + ');', { mode: 0o700 });
		const { task } = createTask({ title: "synthetic", cwd, model: requested }, { env });
		const result = await dispatchTasks({ cwd, transport: "headless" }, { env });
		const log = fs.readFileSync(path.join(env.PI_TASKBOARD_STATE, "logs", task.id + "-a1.log"), "utf8");
		if (requested === model) {
			assert.equal(result.dispatched[0]?.model, model, log);
			await waitForFile(receipt);
			const [actual, text] = JSON.parse(fs.readFileSync(receipt));
			assert.equal(actual, "org/vision");
			assert.ok(text.endsWith(result.dispatched[0].brief_path));
		} else {
			assert.equal(result.failed[0]?.reason, "model-not-applied", log);
			assert.equal(fs.existsSync(receipt), false);
		}
	});
}
