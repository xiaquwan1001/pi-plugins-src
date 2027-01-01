// Offline integration: real Pi CLI, SDK tool calls, bash and SQLite; only the model is a loopback fixture.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { shellQuote } from "pi-plugin-kit";
import { createTask, dispatchTasks, readTaskReport, showTask } from "../../pi-taskboard/src/core.mjs";
import { BIN, tempBoard } from "../../pi-taskboard/test/helpers.mjs";

function reply(res, call, args, n) {
	const delta = call ? { tool_calls: [{ index: 0, id: `call_${n}`, type: "function", function: { name: call, arguments: JSON.stringify(args) } }] }
		: { content: "fixture final report" };
	res.writeHead(200, { "Content-Type": "text/event-stream" });
	for (const [part, finish_reason] of [[{ role: "assistant", ...delta }, null], [{}, call ? "tool_calls" : "stop"]]) {
		res.write(`data: ${JSON.stringify({ id: `msg_${n}`, model: "current", object: "chat.completion.chunk", choices: [{ index: 0, delta: part, finish_reason }] })}\n\n`);
	}
	res.end("data: [DONE]\n\n");
}

test("print worker: Auto threshold → session_handoff → fresh Pi -p → same attempt done and report", { timeout: 40000 }, async t => {
	const g = tempBoard();
	const agent = g.env.PI_CODING_AGENT_DIR;
	const env = { HOME: g.dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent, PI_TASKBOARD_STATE: g.env.PI_TASKBOARD_STATE,
		PI_OFFLINE: "1", PI_TASKBOARD_PI_BIN: join(g.dir, "test-pi"), PI_AUTO_MODEL_POLICY: join(agent, "policy.json") };
	const { task } = createTask({ cwd: g.cwd, title: "fixture", spec: "ORIGINAL_SCOPE", acceptance: "ONLY_THIS_TEST" }, { env });
	const requests = [];
	const server = createServer(async (req, res) => {
		let data = "";
		for await (const chunk of req) data += chunk;
		const n = requests.push(JSON.parse(data));
		const row = showTask(task.id, { env }).task;
		if (!row.dispatch || n > 5) return reply(res, null, null, n);
		const file = row.dispatch.brief_path;
		const ref = /--worker (\S+)/.exec(readFileSync(file, "utf8"))[1];
		const cmd = action => `${shellQuote(process.execPath)} ${shellQuote(BIN)} ${action} --worker ${ref}`;
		if (n === 1 || n === 3) return reply(res, "read", { path: file }, n);
		if (n === 2) return reply(res, "session_handoff", { model: "", brief: "HANDOVER_ONLY: resume the assigned fixture, verify the new binding before closing.", acceptance: "CHECK_NEXT" }, n);
		if (n === 4) return reply(res, "bash", { command: `${cmd("heartbeat")} && ${cmd("done")} --gate pass --summary success --evidence verified` }, n);
		reply(res, null, null, n);
	});
	t.after(() => { server.close(); server.closeAllConnections(); g.cleanup(); });
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	mkdirSync(agent, { recursive: true });
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fixture: { api: "openai-completions",
		baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "fixture", models: [{ id: "current", contextWindow: 250000 }] } } }));
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "current", retry: { enabled: false } }));
	writeFileSync(env.PI_AUTO_MODEL_POLICY, JSON.stringify({ schemaVersion: 1, models: ["fixture/current"], handoffAssistantTurns: 1, steerOnUserInput: "" }));
	const pi = fileURLToPath(new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
	const extensions = ["pi-auto-unattended", "pi-taskboard", "pi-agent-handoff"].flatMap(p => ["-e", fileURLToPath(import.meta.resolve(p))]);
	writeFileSync(env.PI_TASKBOARD_PI_BIN, `#!/bin/sh\nexec ${[process.execPath, pi, "--no-extensions", "--no-skills", "--no-context-files", "--no-mcp", ...extensions].map(shellQuote).join(" ")} "$@"\n`, { mode: 0o700 });
	const first = (await dispatchTasks({ cwd: g.cwd, transport: "headless" }, { env })).dispatched[0];
	for (let i = 0; i < 300; i++) {
		await wait(100);
		if (requests.length >= 5 && readTaskReport(task.id, {}, { env }).ok) break;
		if (requests.length > 2 && requests[2]?.messages.some(m => m.role === "tool")) break;
	}
	const row = showTask(task.id, { env }).task;
	const log = readFileSync(first.log_path, "utf8").slice(-600);
	assert.equal(requests.length, 5, log);
	const body = i => JSON.stringify(requests[i].messages);
	assert.match(body(0), /单独调用 session_handoff.*不重领/);
	assert.match(body(1), /【pi-auto 自动交接】.*到线本身不是 block.*session_handoff/);
	assert.match(body(2), /【pi:taskboard:task】/);
	assert.doesNotMatch(body(2), /HANDOVER_ONLY|ORIGINAL_SCOPE|--worker/);
	assert.match(body(3), /ORIGINAL_SCOPE.*ONLY_THIS_TEST.*HANDOVER_ONLY.*CHECK_NEXT.*heartbeat.*--worker/);
	assert.equal(row.state, "done", log);
	assert.equal(row.attempt, 1);
	assert.notEqual(row.report.session, first.runId);
	assert.equal(readTaskReport(task.id, {}, { env }).ok, true);
	const audit = readFileSync(join(agent, "state", "agent-handoff", "audit.log"), "utf8").trim().split("\n").map(s => JSON.parse(s));
	assert.ok(audit.some(e => e.event === "swapped" && e.provider === "taskboard" && e.sessionId === first.runId && e.replacementSessionId === row.report.session && !e.promptFailed));
});
