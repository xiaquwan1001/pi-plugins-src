import test from "node:test";
import assert from "node:assert/strict";

import { cli, tempBoard } from "./helpers.mjs";

test("CLI: create/claim/done JSON flow and exit codes", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const created = cli(g.env, ["create", "cli task", "--cwd", g.cwd, "--spec", "body", "--json"]);
	assert.equal(created.code, 0);
	assert.equal(created.json.ok, true);
	const id = created.json.task.id;

	const list = cli(g.env, ["list", "--cwd", g.cwd, "--ready", "--json"]);
	assert.equal(list.code, 0);
	assert.equal(list.json.tasks.length, 1);

	const claimed = cli(g.env, ["claim", "--cwd", g.cwd, "--json"]);
	assert.equal(claimed.code, 0);
	const token = claimed.json.token;
	const tag = cli(g.env, ["claim", "--cwd", g.cwd, "--json"]);
	assert.equal(tag.code, 3);
	assert.equal(tag.json.reason, "no-ready");

	const hb = cli(g.env, ["heartbeat", id, "--token", token, "--ttl", "5m", "--json"]);
	assert.equal(hb.code, 0);
	const prog = cli(g.env, ["progress", id, "--token", token, "--percent", "75", "--note", "almost", "--json"]);
	assert.equal(prog.json.task.progress, 75);
	const done = cli(g.env, ["done", id, "--token", token, "--summary", "all good", "--evidence", "ran tests", "--json"]);
	assert.equal(done.code, 0);
	assert.equal(done.json.task.state, "done");

	const bad = cli(g.env, ["show", "t-missing", "--json"]);
	assert.equal(bad.code, 3);
	assert.equal(bad.json.reason, "task-not-found");
	const usage = cli(g.env, ["frobnicate"]);
	assert.equal(usage.code, 2);
	const brief = cli(g.env, ["brief"]);
	assert.equal(brief.code, 0);
	assert.match(brief.stdout, /taskboard total=1/);
});

test("CLI: human claim output contains tag + token; run wrapper auto heartbeats and completes", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const created = cli(g.env, ["create", "human", "--cwd", g.cwd, "--json"]);
	assert.equal(created.code, 0);
	const claimed = cli(g.env, ["claim", "--cwd", g.cwd]);
	assert.equal(claimed.code, 0);
	assert.match(claimed.stdout, /【pi:taskboard:task】 id=t-\d{8}-[0-9a-f]+ attempt=1 token=[0-9a-f]+/);
	const token = /token=([0-9a-f]+)/.exec(claimed.stdout)[1];
	const id = created.json.task.id;
	assert.equal(cli(g.env, ["done", id, "--token", token, "--summary", "ok"]).code, 0);

	const created2 = cli(g.env, ["create", "wrapped", "--cwd", g.cwd, "--json"]);
	const id2 = created2.json.task.id;
	const run = cli(g.env, ["run", "--board", created2.json.task.board, "--ttl", "60s", "--", process.execPath, "-e", "process.exit(process.env.TASK_TOKEN ? 0 : 7)"]);
	assert.equal(run.code, 0);
	const show = cli(g.env, ["show", id2, "--json"]);
	assert.equal(show.json.task.state, "done");
	assert.equal(show.json.task.progress, 100);
});

test("CLI: dep add/rm, config, resource, cancel", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const a = cli(g.env, ["create", "a", "--cwd", g.cwd, "--json"]).json.task;
	const b = cli(g.env, ["create", "b", "--cwd", g.cwd, "--json"]).json.task;
	assert.equal(cli(g.env, ["dep", "add", b.id, a.id, "--json"]).json.task.deps[0], a.id);
	const cycle = cli(g.env, ["dep", "add", a.id, b.id, "--json"]);
	assert.equal(cycle.code, 2);
	assert.equal(cli(g.env, ["dep", "rm", b.id, a.id, "--json"]).json.task.deps.length, 0);
	const cfg = cli(g.env, ["config", b.board, "--max-parallel", "4", "--json"]);
	assert.equal(cfg.code, 0);
	assert.equal(cfg.json.config.max_parallel, 4);
	const res = cli(g.env, ["resource", "set", "gpu", "2", "--json"]);
	assert.equal(res.json.capacity, 2);
	const rl = cli(g.env, ["resource", "list", "--json"]);
	assert.equal(rl.json.resources[0].capacity, 2);
	const cancel = cli(g.env, ["cancel", a.id, "--owner", a.created_by ?? "", "--force", "--json"]);
	assert.equal(cancel.code, 0);
	assert.equal(cancel.json.task.state, "cancelled");
});
