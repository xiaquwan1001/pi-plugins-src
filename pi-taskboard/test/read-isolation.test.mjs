import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import extension from "../extensions/pi-taskboard.ts";
import { autoDispatchAfterWrite, boardAutoDispatch, claimTask, createTask, setBoardConfig, setResourceProbe } from "../src/core.mjs";
import { withTx } from "../src/db.mjs";
import { cli, tempBoard, writeFakeMailbox } from "./helpers.mjs";

function setup(t) {
	const g = tempBoard("tb-isolation-");
	t.after(() => g.cleanup());
	const { env, cwd } = g;
	const file = path.join(env.PI_TASKBOARD_STATE, "board.db");
	const external = path.join(cwd, "external");
	const fake = path.join(g.dir, "fake");
	fs.writeFileSync(fake, '#!/bin/sh\necho spawn >> "$TEST_EFFECTS"\nexit 1\n', { mode: 0o700 });
	Object.assign(env, { TEST_EFFECTS: external, PI_TASKBOARD_PEER_AGENT_BIN: fake, PI_TASKBOARD_PI_BIN: fake });
	const mailbox = writeFakeMailbox(g);
	const saved = process.env;
	process.env = env;
	t.after(() => { process.env = saved; });
	let tool, command, notice;
	extension({ registerTool: def => { tool = def; }, registerCommand: (_, def) => { command = def; } });
	const ctx = {
		cwd, sessionManager: { getSessionId: () => "reader" }, ui: { notify: text => { notice = text; } },
		executeTool: async () => { fs.appendFileSync(external, "spawn"); return { isError: true }; },
	};
	const run = {
		cli: args => cli(env, [...args.split(" "), "--json"], { cwd }).json,
		tool: async (_, params) => (await tool.execute("test", params, null, null, ctx)).details,
		board: async args => {
			notice = undefined;
			await command.handler(args + " --json", ctx);
			return JSON.parse(notice);
		},
	};
	function noEffects() {
		assert.equal(fs.existsSync(external), false, "unexpected probe or spawn");
		assert.equal(mailbox.calls().length, 0);
		for (const name of ["briefs", "logs", "POINTER.md"]) assert.equal(fs.existsSync(path.join(env.PI_TASKBOARD_STATE, name)), false);
	}
	return { ...g, file, run, noEffects };
}

function seed(g, now = 1000) {
	const { env, cwd } = g;
	const task = createTask({ cwd, title: "held", locks: ["repo"] }, { env }).task;
	const { id, board } = task;
	assert.ok(claimTask({ id, sessionId: "reader" }, { env, now }).ok);
	const ready = createTask({ cwd, title: "ready", constraints: ["sentinel"] }, { env }).task;
	assert.ok(setResourceProbe("sentinel", { board, cmd: 'echo probe >> "$TEST_EFFECTS"' }, { env }).ok);
	assert.ok(setBoardConfig(board, { autoDispatch: true }, { env }).ok);
	return { id, board, ready };
}

function queries(id, board) {
	return [
		["list", { action: "list" }],
		["list --dispatchable", { action: "list", dispatchable: true }],
		["show " + id, { action: "show", id }],
		["report " + id, { action: "report", id }],
		["brief", { action: "brief" }],
		["inbox", { action: "inbox" }],
		["dispatch --dry-run", { action: "dispatch", dryRun: true }],
		["resource list", { action: "resource", resourceAction: "list" }],
		["probe list", { action: "probe", probeAction: "list" }],
		["check " + id, { action: "check", id }],
		["config " + board, { action: "config", board }],
		["index --check", { action: "index", mode: "check" }],
		["index --dry-run", { action: "index", mode: "dry-run" }],
	];
}

for (const entry of ["cli", "tool", "board"]) {
	test(entry + ": queries on a missing board do not create even the state directory", async t => {
		const g = setup(t);
		for (const [args, params] of queries("t-absent", "absent")) {
			const result = await g.run[entry](args, params);
			const reason = ["show", "report", "check"].includes(params.action) ? "task-not-found" : params.mode === "check" ? "pointer-drift" : undefined;
			assert.equal(result.reason, reason, args);
			assert.equal(result.ok, !reason, args);
			assert.equal(fs.existsSync(g.env.PI_TASKBOARD_STATE), false, args);
		}
		assert.equal(boardAutoDispatch("absent", { env: g.env }), false);
		assert.equal(fs.existsSync(g.env.PI_TASKBOARD_STATE), false);
		g.noEffects();
	});

	test(entry + ": draft and replay do not renew, reap, probe or dispatch unrelated ready work", async t => {
		const g = setup(t);
		const { id } = seed(g);
		const db = new DatabaseSync(g.file, { readOnly: true });
		t.after(() => db.close());
		const held = () => db.prepare("SELECT task_id, heartbeat_at, expires_at FROM leases").all();
		const before = held();
		assert.equal(before.length, 1);
		assert.equal(before[0].task_id, id);
		const last = db.prepare("SELECT MAX(id) AS n FROM events").get().n;
		for (const replay of [false, true]) {
			const result = await g.run[entry]("create idea --key idea --draft --transport peer", {
				action: "create", title: "idea", key: "idea", draft: true, dispatchProvider: "subagent",
			});
			assert.equal(result.ok, true);
			assert.equal(result.task.state, "new");
			assert.equal(result.idempotent_replay, replay);
			assert.equal(Object.hasOwn(result, "autoDispatch"), false);
			assert.deepEqual(held(), before);
			assert.deepEqual(db.prepare("SELECT event FROM events WHERE id > ?").all(last).map(r => r.event), ["create"]);
			assert.equal(db.prepare("SELECT COUNT(*) AS n FROM resource_locks").get().n, 1);
			g.noEffects();
		}
	});
}

test("unsubscribed review is visible across CLI, tool and /board without sending or migrating v10", async t => {
	const g = setup(t);
	const { id } = createTask({ cwd: g.cwd, title: "silent", locks: ["repo"] }, { env: g.env }).task;
	assert.ok(claimTask({ id, pid: null, ttl: "1s" }, { env: g.env, now: 1000 }).ok);
	const { eventId } = g.run.cli("reap").reaped[0];
	const db = new DatabaseSync(g.file);
	t.after(() => db.close());
	db.exec("ALTER TABLE tasks DROP COLUMN model; PRAGMA user_version = 10");
	const before = db.prepare("PRAGMA data_version").get().data_version;
	const cliView = g.run.cli("inbox");
	assert.equal(cliView.pending, 1);
	assert.equal(cliView.items[0].reviewEventId, eventId);
	assert.equal(cliView.items[0].delivery, null);
	assert.deepEqual(await g.run.tool(null, { action: "inbox" }), cliView);
	assert.deepEqual(await g.run.board("inbox"), cliView);
	assert.equal(db.prepare("PRAGMA data_version").get().data_version, before);
	assert.equal(db.prepare("PRAGMA user_version").get().user_version, 10);
	g.noEffects();
});

for (const version of [9, 10, 11, 99]) {
	test("queries leave v" + version + " untouched across CLI, tool and /board", async t => {
		const g = setup(t);
		const { id, board, ready } = seed(g);
		const db = new DatabaseSync(g.file);
		t.after(() => db.close());
		if (version < 11) db.exec("ALTER TABLE tasks DROP COLUMN model; PRAGMA user_version = 10");
		if (version === 9) db.exec("DROP TABLE callback_outbox; DROP TABLE workspace_receipts; PRAGMA user_version = 9");
		if (version === 99) db.exec("PRAGMA user_version = 99");
		const revision = () => db.prepare("PRAGMA data_version").get().data_version;
		const before = revision();
		for (const [name, run] of Object.entries(g.run)) {
			for (const [args, params] of queries(id, board)) {
				const label = name + " " + args;
				const result = await run(args, params);
				assert.equal(revision(), before, label);
				if (version === 99) {
					assert.equal(result.reason, "unsupported-schema", label);
					assert.equal(result.schemaVersion, version);
					assert.equal(result.supportedSchemaVersion, 11);
					assert.match(result.message, /upgrade|升级/i);
					continue;
				}
				if (params.action === "report") assert.equal(result.report?.session, "reader", label);
				else if (params.mode === "check") assert.equal(result.reason, "pointer-drift", label);
				else assert.equal(result.ok, true, label);
				if (params.dispatchable) assert.deepEqual(result.tasks.map(r => r.id), [ready.id]);
				if (params.dryRun) assert.deepEqual(result.wouldDispatch.map(r => r.taskId), [ready.id]);
				if (params.action === "inbox") assert.equal(result.total, 2);
			}
		}
		assert.equal(db.prepare("PRAGMA user_version").get().user_version, version);
		if (version === 99) g.noEffects();
		else assert.deepEqual(fs.readFileSync(g.env.TEST_EFFECTS, "utf8").trim().split("\n"), Array(6).fill("probe"));
	});
}

test("retired options fail before implicit renewal, new events, callbacks or dispatch", async t => {
	const g = setup(t);
	const { id } = seed(g, Date.now());
	const db = new DatabaseSync(g.file, { readOnly: true });
	t.after(() => db.close());
	const revision = () => db.prepare("PRAGMA data_version").get().data_version;
	const before = revision();
	for (const run of Object.values(g.run)) {
		assert.equal((await run("create idea --members=[]", { action: "create", title: "idea", members: [] })).reason, "members-retired");
		assert.equal((await run("done " + id + " --force --summary ok --member one", { action: "done", id, force: true, summary: "ok", member: "one" })).reason, "members-retired");
		for (const key of ["PI_TASKBOARD_CALLBACK_URL", "PI_TASKBOARD_CALLBACKS"]) {
			g.env[key] = "not-for-output";
			const result = await run("create idea", { action: "create", title: "idea" });
			assert.equal(result.reason, "webhook-retired");
			assert.ok(!JSON.stringify(result).includes(g.env[key]));
			assert.ok((await run("show " + id, { action: "show", id })).ok);
			delete g.env[key];
		}
	}
	assert.equal(revision(), before);
	g.noEffects();
});

test("retired destinations block creation before opening a missing database", async t => {
	const g = setup(t);
	g.env.PI_TASKBOARD_CALLBACKS = "[]";
	for (const run of Object.values(g.run)) {
		const result = await run("create idea", { action: "create", title: "idea" });
		assert.equal(result.reason, "webhook-retired");
		assert.equal(result.exitCode, 4);
		assert.ok((await run("list", { action: "list" })).ok);
	}
	assert.equal(fs.existsSync(g.env.PI_TASKBOARD_STATE), false);
	g.noEffects();
});

test("pending and leased Webhooks block all writers before migration; historical rows stay intact", async t => {
	const g = setup(t);
	const { board, id } = seed(g, Date.now());
	const db = new DatabaseSync(g.file);
	t.after(() => db.close());
	db.exec(`ALTER TABLE tasks DROP COLUMN model; PRAGMA user_version=10;
		INSERT INTO callback_outbox(delivery_id,event_id,raw_event,callback_event,target_label,target_url,
			timeout_ms,max_attempts,retry_backoff_ms,body,created_at,updated_at)
		VALUES ('old',1,'done','task.done','private-target','https://private-target.invalid',1,1,1,'private-body','','')`);
	const snapshot = () => db.prepare("SELECT * FROM callback_outbox").all();
	for (const state of ["pending", "sending"]) {
		db.prepare("UPDATE callback_outbox SET state=?, next_attempt_at=?, lease_until=?").run(state, Date.now() + 60000, Date.now() + 60000);
		const before = snapshot();
		const rev = db.prepare("PRAGMA data_version").get().data_version;
		for (const run of Object.values(g.run)) {
			for (const [args, input] of [
				["config " + board + " --max-parallel 3", { action: "config", board, maxParallel: 3 }],
				["create idea", { action: "create", title: "idea" }],
				["index --write", { action: "index", mode: "write" }],
				["dispatch", { action: "dispatch" }],
			]) {
				const result = await run(args, input);
				assert.equal(result.reason, "webhook-pending", args);
				assert.equal(result.exitCode, 4);
				assert.doesNotMatch(JSON.stringify(result), /private-/);
			}
			assert.ok((await run("show " + id, { action: "show", id })).ok);
		}
		assert.equal(setBoardConfig(board, { maxParallel: 3 }, { env: g.env, db }).reason, "webhook-pending");
		assert.equal(withTx(db, () => assert.fail("missed pending delivery")).reason, "webhook-pending");
		assert.deepEqual(snapshot(), before);
		assert.equal(db.prepare("PRAGMA user_version").get().user_version, 10);
		assert.equal(db.prepare("PRAGMA data_version").get().data_version, rev);
	}
	for (const state of ["sent", "failed"]) {
		db.prepare("UPDATE callback_outbox SET state=?").run(state);
		const before = snapshot();
		assert.ok(g.run.cli("create history --draft").ok);
		assert.deepEqual(snapshot(), before);
	}
	assert.equal(db.prepare("PRAGMA user_version").get().user_version, 11);
	g.noEffects();
});

test("explicit boolean syntax must not turn a preview or draft into a dispatch", t => {
	const g = setup(t);
	seed(g);
	const preview = g.run.cli("dispatch --dry-run=true --transport peer");
	assert.equal(preview.dryRun, true);
	assert.equal(preview.dispatched.length, 0);
	assert.equal(fs.readFileSync(g.env.TEST_EFFECTS, "utf8"), "probe\n");
	fs.unlinkSync(g.env.TEST_EFFECTS);
	assert.equal(g.run.cli("create idea --draft=true --transport peer").task.state, "new");
	g.noEffects();
});

test("core draft guard precedes board lookup and dry-run probes", async t => {
	const g = setup(t);
	seed(g);
	const result = createTask({ cwd: g.cwd, title: "draft", draft: true }, { env: g.env });
	assert.equal(await autoDispatchAfterWrite({ action: "create", result, dryRun: true }, { env: g.env }), null);
	g.noEffects();
});
