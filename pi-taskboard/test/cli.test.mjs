import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

import { BIN, cli, deadPid, tempBoard } from "./helpers.mjs";
import fs from "node:fs";
import path from "node:path";
import { brief, claimTask, listTasks, reapExpired, rotateTasks } from "../src/core.mjs";

test("CLI: create/claim/done JSON flow and exit codes", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const created = cli(g.env, ["create", "cli task", "--cwd", g.cwd, "--spec", "body", "--json"]);
	assert.equal(created.code, 0);
	assert.equal(created.json.ok, true);
	assert.ok(created.json.task.created_by, "CLI create must record a non-empty created_by");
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
	const brief = cli(g.env, ["brief"], { cwd: g.cwd });
	assert.equal(brief.code, 0);
	assert.match(brief.stdout, /taskboard total=1/);
});

test("CLI: claim --wait emits stderr waiting heartbeat without polluting --json stdout", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const started = Date.now();
	const waited = cli(g.env, ["claim", "--cwd", g.cwd, "--wait", "1", "--json"]);
	assert.equal(waited.code, 3);
	assert.equal(waited.json.reason, "no-ready");
	assert.match(waited.stderr, /taskboard: waiting for a ready task \(\d+s\/1s\)/);
	assert.ok(Date.now() - started >= 900, "claim --wait should wait for the requested window");
});

test("CLI/core scope isolation: missing cwd/board never leaks other projects' tasks", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const otherCwd = path.join(g.dir, "other-project");
	fs.mkdirSync(otherCwd, { recursive: true });
	const created = cli(g.env, ["create", "proj-a task", "--cwd", g.cwd, "--json"]);
	assert.equal(created.code, 0);
	const id = created.json.task.id;

	// CLI 直跑缺 --cwd/--board：默认钉在 process.cwd()，不扫全库
	const listA = cli(g.env, ["list", "--json"], { cwd: g.cwd });
	assert.equal(listA.code, 0);
	assert.deepEqual(listA.json.tasks.map((x) => x.id), [id]);
	const listB = cli(g.env, ["list", "--json"], { cwd: otherCwd });
	assert.equal(listB.code, 0);
	assert.equal(listB.json.tasks.length, 0, "project B must not see project A tasks");
	const briefB = cli(g.env, ["brief"], { cwd: otherCwd });
	assert.equal(briefB.code, 0);
	assert.match(briefB.stdout, /taskboard total=0/);
	const claimB = cli(g.env, ["claim", "--json"], { cwd: otherCwd });
	assert.notEqual(claimB.code, 0, "project B must not auto-claim project A task");
	const listAll = cli(g.env, ["list", "--all", "--json"], { cwd: otherCwd });
	assert.equal(listAll.code, 0);
	assert.equal(listAll.json.tasks.length, 0);

	// core 缺 scope 直接拒绝，避免库调用路径泄露
	assert.equal(listTasks({}, { env: g.env }).reason, "invalid-scope");
	assert.equal(brief({ env: g.env }).reason, "invalid-scope");
	assert.equal(claimTask({}, { env: g.env }).reason, "invalid-scope");
	assert.equal(rotateTasks({}, { env: g.env }).reason, "invalid-scope");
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
	assert.ok(a.created_by, "CLI create must record created_by for owner-based cancel");
	const wrongOwner = cli(g.env, ["cancel", a.id, "--owner", "not-the-creator", "--json"]);
	assert.equal(wrongOwner.code, 3);
	assert.equal(wrongOwner.json.reason, "invalid-token");
	const cancel = cli(g.env, ["cancel", a.id, "--owner", a.created_by, "--json"]);
	assert.equal(cancel.code, 0);
	assert.equal(cancel.json.task.state, "cancelled");
});

test("CLI: claim defaults to pid=NULL and survives dead-pid grace; explicit dead --pid is reaped", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const a = cli(g.env, ["create", "no-pid", "--cwd", g.cwd, "--json"]).json.task;
	const claimed = cli(g.env, ["claim", "--cwd", g.cwd, "--json"]);
	assert.equal(claimed.code, 0);
	assert.equal(claimed.json.task.lease.pid, null);
	assert.equal(claimed.json.task.lease.proc_start, null);
	// CLI 进程已退出；模拟跨过 5s 宽限后 reap：pid=NULL 只能按 TTL 回收，不得判 pid-gone
	const reaped = reapExpired({ env: g.env, now: Date.now() + 10_000 });
	assert.equal(reaped.reaped.length, 0);
	const still = cli(g.env, ["show", a.id, "--json"]);
	assert.equal(still.json.task.state, "doing");
	const done = cli(g.env, ["done", a.id, "--token", claimed.json.token, "--summary", "ok", "--json"]);
	assert.equal(done.code, 0);
	assert.equal(done.json.task.state, "done");

	// 阴性控制：非整数 --pid 不得回落到短命 CLI process.pid，应记 pid=NULL 且 owner 非空
	const c = cli(g.env, ["create", "bad-pid", "--cwd", g.cwd, "--json"]).json.task;
	const claimedBadPid = cli(g.env, ["claim", c.id, "--pid", "abc", "--json"]);
	assert.equal(claimedBadPid.code, 0);
	assert.equal(claimedBadPid.json.task.lease.pid, null);
	assert.equal(claimedBadPid.json.task.lease.proc_start, null);
	assert.ok(claimedBadPid.json.task.lease.owner, "lease owner must stay non-empty");
	assert.equal(cli(g.env, ["done", c.id, "--token", claimedBadPid.json.token, "--summary", "ok", "--json"]).code, 0);

	// 阴性控制：显式 --pid 指向真实已死进程 → 超过宽限仍按 pid-gone 回收，旧 token 失效
	const b = cli(g.env, ["create", "dead-pid", "--cwd", g.cwd, "--json"]).json.task;
	const gonePid = deadPid();
	const claimedDead = cli(g.env, ["claim", b.id, "--pid", String(gonePid), "--json"]);
	assert.equal(claimedDead.code, 0);
	assert.equal(claimedDead.json.task.lease.pid, gonePid);
	const reapedDead = reapExpired({ env: g.env, now: Date.now() + 10_000 });
	assert.equal(reapedDead.reaped.length, 1);
	assert.equal(reapedDead.reaped[0].task_id, b.id);
	assert.equal(reapedDead.reaped[0].reason, "pid-gone");
	assert.equal(cli(g.env, ["show", b.id, "--json"]).json.task.state, "todo");
	const stale = cli(g.env, ["done", b.id, "--token", claimedDead.json.token, "--summary", "late", "--json"]);
	assert.equal(stale.code, 3);
	assert.equal(stale.json.reason, "invalid-token");
});

test("CLI: run wrapper records its own live pid and survives grace while child runs", async (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const created = cli(g.env, ["create", "wrapped-pid", "--cwd", g.cwd, "--json"]).json.task;
	const child = spawn(
		process.execPath,
		[BIN, "run", "--board", created.board, "--ttl", "60s", "--", process.execPath, "-e", "setTimeout(() => {}, 1200)"],
		{ env: g.env, stdio: "ignore" },
	);
	t.after(() => child.kill("SIGKILL"));
	let lease = null;
	for (let i = 0; i < 40 && !lease; i += 1) {
		await new Promise((r) => setTimeout(r, 50));
		lease = cli(g.env, ["show", created.id, "--json"]).json?.task?.lease ?? null;
	}
	assert.ok(lease, "run wrapper should claim and create a lease");
	assert.equal(lease.pid, child.pid);
	assert.notEqual(lease.proc_start, null);
	// 跨过 5s 宽限但包装器进程仍存活 ⇒ 不得回收
	const reaped = reapExpired({ env: g.env, now: Date.now() + 10_000 });
	assert.equal(reaped.reaped.length, 0);
	const code = await new Promise((resolve) => child.on("exit", (c) => resolve(c)));
	assert.equal(code, 0);
	const after = cli(g.env, ["show", created.id, "--json"]);
	assert.equal(after.json.task.state, "done");
	assert.equal(after.json.task.progress, 100);
});

test("CLI: run wrapper self-heartbeats lease while child runs (ttl 3s, child ~2.5s)", async (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const created = cli(g.env, ["create", "wrapped-heartbeat", "--cwd", g.cwd, "--json"]).json.task;
	const child = spawn(
		process.execPath,
		[BIN, "run", "--board", created.board, "--ttl", "3s", "--", process.execPath, "-e", "setTimeout(() => {}, 2500)"],
		{ env: g.env, stdio: "ignore" },
	);
	t.after(() => child.kill("SIGKILL"));
	const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
	const observed = [];
	for (let i = 0; i < 80; i += 1) {
		await new Promise((r) => setTimeout(r, 50));
		const shown = cli(g.env, ["show", created.id, "--json"]).json?.task;
		if (shown?.lease) observed.push({ claimed_at: shown.lease.claimed_at, heartbeat_at: shown.lease.heartbeat_at });
		if (shown?.state === "done") break;
	}
	assert.ok(observed.length > 0, "run wrapper should claim and create a lease");
	assert.ok(
		observed.some((entry) => entry.heartbeat_at > entry.claimed_at),
		`expected heartbeat_at > claimed_at; observed ${JSON.stringify(observed)}`,
	);
	const code = await exited;
	assert.equal(code, 0);
	const after = cli(g.env, ["show", created.id, "--json"]);
	assert.equal(after.json.task.state, "done");
});
