import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";

import { argValue, cli, cliAsync, tempBoard, writeAllow, writeFakeMailbox } from "./helpers.mjs";
import { listTasks, openDb, reapExpired, touchSessionLeases } from "../src/core.mjs";
import { renderPointerBlock } from "../src/pointer.mjs";
import { main as cliMain } from "../src/cli.mjs";

function setup(t, prefix = "tb-members-") {
	const g = tempBoard(prefix);
	t.after(() => g.cleanup());
	const repoA = g.cwd;
	const repoB = path.join(g.dir, "repoB");
	fs.mkdirSync(repoB, { recursive: true });
	return { g, repoA, repoB };
}

function createMulti(g, opts = {}) {
	const { title = "multi", repoA, repoB, acceptance = "task acc", members, extra = [], env = g.env } = opts;
	const mem = members ?? [
		{ id: "a" },
		{ id: "b", cwd: repoB },
	];
	const args = [
		"create",
		title,
		"--cwd",
		repoA,
		"--acceptance",
		acceptance,
		"--members",
		JSON.stringify(mem),
		"--json",
		...extra,
	];
	const res = cli(env, args);
	assert.equal(res.code, 0, res.stderr || JSON.stringify(res.json));
	return res.json.task;
}

function claimMember(g, taskId, memberId, extra = []) {
	const res = cli(g.env, ["claim", taskId, "--member", memberId, "--json", ...extra]);
	assert.equal(res.code, 0, res.stderr || JSON.stringify(res.json));
	return res.json;
}

// 独立子进程假回调接收端（同步 HTTP 客户端会阻塞父进程，所以服务端必须另起进程）。
const CB_SERVER_SOURCE = `
import http from "node:http";
import fs from "node:fs";
const portFile = process.env.FAKE_CB_PORT_FILE;
const logFile = process.env.FAKE_CB_LOG;
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    fs.appendFileSync(logFile, JSON.stringify({ headers: req.headers, body }) + "\\n");
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
});
server.on("clientError", () => {});
server.listen(0, "127.0.0.1", () => fs.writeFileSync(portFile, String(server.address().port)));
`;

function startCallbackServer(t, dir) {
	const portFile = path.join(dir, "cb-port");
	const logFile = path.join(dir, "cb-log.jsonl");
	const child = spawn(process.execPath, ["--input-type=module", "-e", CB_SERVER_SOURCE], {
		env: { ...process.env, FAKE_CB_PORT_FILE: portFile, FAKE_CB_LOG: logFile },
		stdio: "ignore",
	});
	t.after(() => {
		try {
			child.kill("SIGKILL");
		} catch {
			/* ignore */
		}
	});
	let port = 0;
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline && !port) {
		if (fs.existsSync(portFile)) {
			const text = fs.readFileSync(portFile, "utf8").trim();
			if (text) port = Number(text);
		}
		if (!port) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
	}
	if (!port) throw new Error("fake callback server did not start");
	return {
		url: `http://127.0.0.1:${port}/hook`,
		calls: () => {
			if (!fs.existsSync(logFile)) return [];
			return fs
				.readFileSync(logFile, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line));
		},
	};
}

test("1 old single-party usage + JSON shape unchanged; multi task rejects task-level claim/done and unknown members", (t) => {
	const { g, repoA, repoB } = setup(t);
	const legacy = cli(g.env, ["create", "legacy", "--cwd", repoA, "--acceptance", "acc", "--json"]).json.task;
	const claimed = cli(g.env, ["claim", "--cwd", repoA, "--json"]);
	assert.equal(claimed.code, 0);
	const token = claimed.json.token;
	assert.equal(cli(g.env, ["progress", legacy.id, "--token", token, "--percent", "40", "--json"]).code, 0);
	const done = cli(g.env, ["done", legacy.id, "--token", token, "--gate", "pass", "--summary", "ok", "--evidence", "e", "--json"]);
	assert.equal(done.code, 0);
	const oldKeys = ["members", "members_total", "members_done", "members_open", "is_multi"];
	const oldShow = cli(g.env, ["show", legacy.id, "--json"]).json.task;
	for (const key of oldKeys) assert.equal(key in oldShow, false, `old show must not gain ${key}`);
	const oldListed = cli(g.env, ["list", "--all", "--json"]).json.tasks.find((x) => x.id === legacy.id);
	for (const key of oldKeys) assert.equal(key in oldListed, false, `old list must not gain ${key}`);

	const multi = createMulti(g, { repoA, repoB });
	const noMember = cli(g.env, ["claim", multi.id, "--json"]);
	assert.equal(noMember.code, 3);
	assert.equal(noMember.json.reason, "member-required");
	const ca = claimMember(g, multi.id, "a");
	const doneNoMember = cli(g.env, ["done", multi.id, "--token", ca.token, "--summary", "x", "--json"]);
	assert.equal(doneNoMember.code, 3);
	assert.equal(doneNoMember.json.reason, "member-required");

	const old2 = cli(g.env, ["create", "legacy2", "--cwd", repoA, "--json"]).json.task;
	const oldWithMember = cli(g.env, ["claim", old2.id, "--member", "a", "--json"]);
	assert.equal(oldWithMember.code, 2);
	assert.equal(oldWithMember.json.reason, "member-unknown");
	const unknown = cli(g.env, ["claim", multi.id, "--member", "zz", "--json"]);
	assert.equal(unknown.code, 2);
	assert.equal(unknown.json.reason, "member-unknown");
});

test("2 schema v6 migration is additive/idempotent and v7 fails closed", (t) => {
	const { g, repoA } = setup(t);
	const created = cli(g.env, ["create", "old", "--cwd", repoA, "--json"]).json.task;
	const claimed = cli(g.env, ["claim", created.id, "--json"]);
	assert.equal(claimed.code, 0);
	const dbFile = path.join(g.env.PI_TASKBOARD_STATE, "board.db");
	let db = new DatabaseSync(dbFile);
	db.exec("DROP TABLE task_members");
	db.exec("ALTER TABLE events DROP COLUMN member_id");
	db.exec("PRAGMA user_version = 5");
	assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id = ?").get(created.id).n), 1);
	assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM leases WHERE task_id = ?").get(created.id).n), 1);
	db.close();

	const listed = listTasks({ board: created.board }, { env: g.env });
	assert.equal(listed.ok, true);
	assert.equal(listed.tasks.length, 1);
	db = new DatabaseSync(dbFile);
	assert.equal(Number(db.prepare("PRAGMA user_version").get().user_version), 6);
	assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_members'").get());
	assert.ok(db.prepare("PRAGMA table_info(events)").all().some((c) => c.name === "member_id"));
	db.close();
	// old lease still valid after migration
	assert.equal(cli(g.env, ["heartbeat", created.id, "--token", claimed.json.token, "--ttl", "5m", "--json"]).code, 0);
	// reopen twice idempotent
	assert.equal(cli(g.env, ["list", "--board", created.board, "--json"]).code, 0);
	db = new DatabaseSync(dbFile);
	assert.equal(Number(db.prepare("PRAGMA user_version").get().user_version), 6);
	db.exec("PRAGMA user_version = 7");
	db.close();
	assert.throws(() => openDb({ env: g.env }), /unsupported schema version/);
});

test("3 member declarations: create/add/list/rm positive and fail-closed validation", (t) => {
	const { g, repoA, repoB } = setup(t);
	const created = cli(g.env, [
		"create",
		"decl",
		"--cwd",
		repoA,
		"--members",
		JSON.stringify([{ id: "a" }, { id: "b", cwd: repoB, role: "reviewer", acceptance: "b acc" }]),
		"--json",
	]);
	assert.equal(created.code, 0, created.stderr);
	const task = created.json.task;
	assert.equal(task.is_multi, true);
	assert.equal(task.members_total, 2);
	assert.equal(task.members.find((m) => m.member_id === "a").cwd, fs.realpathSync(repoA));

	const added = cli(g.env, [
		"member",
		"add",
		task.id,
		"c",
		"--cwd",
		repoA,
		"--role",
		"researcher",
		"--lock",
		"repo:extra",
		"--max-attempts",
		"2",
		"--json",
	]);
	assert.equal(added.code, 0, added.stderr);
	assert.ok(added.json.task.locks.some((l) => l.resource === "repo:extra"));
	const listed = cli(g.env, ["member", "list", task.id, "--json"]);
	assert.equal(listed.code, 0);
	assert.equal(listed.json.members.length, 3);
	for (const m of listed.json.members) {
		assert.equal("token" in m, false);
		assert.equal("last_token" in m, false);
		assert.equal("reserve_token" in m, false);
	}
	assert.equal(cli(g.env, ["member", "rm", task.id, "c", "--json"]).code, 0);

	const bads = [
		cli(g.env, ["member", "add", task.id, "bad id", "--cwd", repoA, "--json"]),
		cli(g.env, ["create", "badjson", "--cwd", repoA, "--members", "{not-json", "--json"]),
		cli(g.env, ["create", "dupid", "--cwd", repoA, "--members", JSON.stringify([{ id: "a" }, { id: "a" }]), "--json"]),
		cli(g.env, ["member", "add", task.id, "badcwd", "--cwd", path.join(g.dir, "nope"), "--json"]),
		cli(g.env, ["create", "toomany", "--cwd", repoA, "--members", JSON.stringify(Array.from({ length: 9 }, (_, i) => ({ id: `m${i}` }))), "--json"]),
		cli(g.env, ["member", "add", task.id, "badrole", "--cwd", repoA, "--role", "boss", "--json"]),
	];
	for (const bad of bads) {
		assert.equal(bad.code, 2, bad.stdout || bad.stderr);
		assert.equal(bad.json.reason, "invalid-member");
	}

	const claimed = claimMember(g, task.id, "a");
	assert.ok(claimed.token);
	const lockedAdd = cli(g.env, ["member", "add", task.id, "d", "--cwd", repoA, "--json"]);
	assert.equal(lockedAdd.code, 3);
	assert.equal(lockedAdd.json.reason, "member-locked");
	const lockedRm = cli(g.env, ["member", "rm", task.id, "b", "--json"]);
	assert.equal(lockedRm.code, 3);
	assert.equal(lockedRm.json.reason, "member-locked");
});

test("4 concurrent claim --cwd has exactly one winner; two repo slots claim in parallel; re-claim rejected", async (t) => {
	const { g, repoA, repoB } = setup(t);
	const task = createMulti(g, { repoA, repoB });
	const results = await Promise.all(Array.from({ length: 12 }, () => cliAsync(g.env, ["claim", "--cwd", repoB, "--json"])));
	const winners = results.filter((r) => r.code === 0);
	const losers = results.filter((r) => r.code === 3);
	assert.equal(winners.length, 1);
	assert.equal(losers.length, 11);
	assert.equal(winners[0].json.memberId, "b");
	assert.equal(new Set(winners.map((w) => w.json.token)).size, 1);

	const again = cli(g.env, ["claim", task.id, "--member", "b", "--json"]);
	assert.equal(again.code, 3);
	assert.equal(again.json.reason, "member-not-ready");

	assert.ok(claimMember(g, task.id, "a").token);
	// 两个不同仓库槽并发领取：两个都成功（不同 token，任务仍 doing）。
	const task2 = createMulti(g, { title: "race-two-repos", repoA, repoB });
	const [ra, rb] = await Promise.all([
		cliAsync(g.env, ["claim", "--cwd", repoA, "--json"]),
		cliAsync(g.env, ["claim", "--cwd", repoB, "--json"]),
	]);
	assert.equal(ra.code, 0);
	assert.equal(rb.code, 0);
	assert.equal(ra.json.memberId, "a");
	assert.equal(rb.json.memberId, "b");
	assert.notEqual(ra.json.token, rb.json.token);
	const shown = cli(g.env, ["show", task2.id, "--json"]).json.task;
	assert.equal(shown.state, "doing");
	assert.equal(shown.members_done, 0);
	assert.equal(shown.members_open, 2);
});

test("5 partial completion keeps task doing (not done), no notification, task-level done rejected", (t) => {
	const { g, repoA, repoB } = setup(t);
	const mail = writeFakeMailbox(g);
	const task = cli(g.env, [
		"create",
		"partial",
		"--cwd",
		repoA,
		"--acceptance",
		"task acc",
		"--notify-session",
		"s-partial",
		"--members",
		JSON.stringify([{ id: "a" }, { id: "b", cwd: repoB }]),
		"--json",
	]).json.task;
	const ca = claimMember(g, task.id, "a");
	const doneA = cli(g.env, ["done", task.id, "--member", "a", "--token", ca.token, "--gate", "pass", "--summary", "a ok", "--evidence", "a test rc=0", "--json"]);
	assert.equal(doneA.code, 0, doneA.stderr);
	assert.equal(doneA.json.task.state, "doing");
	assert.equal(doneA.json.task.members_done, 1);
	assert.equal(doneA.json.task.members_total, 2);
	assert.equal(doneA.json.task.members_open, 1);
	assert.equal("aggregate" in doneA.json, false);
	assert.equal(mail.sends().length, 0);

	const noMember = cli(g.env, ["done", task.id, "--token", ca.token, "--summary", "x", "--json"]);
	assert.equal(noMember.code, 3);
	assert.equal(noMember.json.reason, "member-required");
	const listed = cli(g.env, ["list", "--all", "--json"]).json.tasks.find((x) => x.id === task.id);
	assert.equal(listed.state, "doing");
	const doneEvents = cli(g.env, ["show", task.id, "--json"]).json.events.filter((e) => e.event === "done");
	assert.equal(doneEvents.length, 0);
});

test("6 aggregate gate: pass requires task acceptance + every slot pass + evidence; otherwise unverified", (t) => {
	const { g, repoA, repoB } = setup(t);
	const mail = writeFakeMailbox(g);
	const task = cli(g.env, [
		"create",
		"agg-pass",
		"--cwd",
		repoA,
		"--acceptance",
		"task acc",
		"--notify-session",
		"s-agg",
		"--members",
		JSON.stringify([{ id: "a" }, { id: "b", cwd: repoB }]),
		"--json",
	]).json.task;
	const ca = claimMember(g, task.id, "a");
	const cb = claimMember(g, task.id, "b");
	assert.equal(
		cli(g.env, ["done", task.id, "--member", "a", "--token", ca.token, "--gate", "pass", "--summary", "a ok", "--evidence", "a rc=0", "--json"]).code,
		0,
	);
	const doneB = cli(g.env, ["done", task.id, "--member", "b", "--token", cb.token, "--gate", "pass", "--summary", "b ok", "--evidence", "b rc=0", "--json"]);
	assert.equal(doneB.code, 0, doneB.stderr);
	assert.equal(doneB.json.aggregate.state, "done");
	assert.equal(doneB.json.aggregate.gate, "pass");
	const show = cli(g.env, ["show", task.id, "--json"]).json.task;
	assert.equal(show.state, "done");
	assert.equal(show.gate, "pass");
	assert.equal(show.members_done, 2);
	assert.equal(JSON.parse(show.result_json).members.length, 2);
	assert.deepEqual(show.evidence, ["a rc=0", "b rc=0"]);
	assert.equal(mail.sends().length, 1);

	// negative: a slot with gate=unverified ⇒ aggregate unverified（不伪造 pass）
	const t2 = cli(g.env, [
		"create",
		"agg-unverified",
		"--cwd",
		repoA,
		"--acceptance",
		"task acc",
		"--members",
		JSON.stringify([{ id: "a" }, { id: "b", cwd: repoB }]),
		"--json",
	]).json.task;
	const a2 = claimMember(g, t2.id, "a");
	const b2 = claimMember(g, t2.id, "b");
	assert.equal(cli(g.env, ["done", t2.id, "--member", "a", "--token", a2.token, "--gate", "pass", "--summary", "a", "--evidence", "ea", "--json"]).code, 0);
	const d2 = cli(g.env, ["done", t2.id, "--member", "b", "--token", b2.token, "--gate", "unverified", "--summary", "b unverified", "--json"]);
	assert.equal(d2.code, 0);
	assert.equal(d2.json.task.state, "done");
	assert.equal(d2.json.aggregate.gate, "unverified");
	assert.equal(cli(g.env, ["show", t2.id, "--json"]).json.task.gate, "unverified");

	// negative: task acceptance empty + slot gate pass with member acceptance provided ⇒ slot ok but aggregate unverified
	const t3 = cli(g.env, [
		"create",
		"agg-no-task-acceptance",
		"--cwd",
		repoA,
		"--members",
		JSON.stringify([{ id: "a", acceptance: "a acc" }]),
		"--json",
	]).json.task;
	const a3 = claimMember(g, t3.id, "a");
	const d3 = cli(g.env, ["done", t3.id, "--member", "a", "--token", a3.token, "--gate", "pass", "--summary", "a", "--evidence", "ea", "--json"]);
	assert.equal(d3.code, 0);
	assert.equal(d3.json.aggregate.gate, "unverified");

	// negative: gate pass missing acceptance / evidence / summary ⇒ verification-required
	const t4 = cli(g.env, ["create", "agg-missing", "--cwd", repoA, "--members", JSON.stringify([{ id: "a" }]), "--json"]).json.task;
	const a4 = claimMember(g, t4.id, "a");
	const noAcc = cli(g.env, ["done", t4.id, "--member", "a", "--token", a4.token, "--gate", "pass", "--summary", "a", "--evidence", "e", "--json"]);
	assert.equal(noAcc.code, 3);
	assert.equal(noAcc.json.reason, "verification-required");
	assert.equal(cli(g.env, ["member", "list", t4.id, "--json"]).json.members[0].state, "doing");

	const t5 = cli(g.env, [
		"create",
		"agg-evidence",
		"--cwd",
		repoA,
		"--acceptance",
		"acc",
		"--members",
		JSON.stringify([{ id: "a" }]),
		"--json",
	]).json.task;
	const a5 = claimMember(g, t5.id, "a");
	const noEv = cli(g.env, ["done", t5.id, "--member", "a", "--token", a5.token, "--gate", "pass", "--summary", "a", "--json"]);
	assert.equal(noEv.code, 3);
	assert.equal(noEv.json.reason, "verification-required");
	const noSummary = cli(g.env, ["done", t5.id, "--member", "a", "--token", a5.token, "--gate", "pass", "--evidence", "e", "--json"]);
	assert.equal(noSummary.code, 3);
	assert.equal(noSummary.json.reason, "verification-required");
});

test("7 fail-fast on slot fail/block; retry/unblock/cancel member branches", (t) => {
	const { g, repoA, repoB } = setup(t);
	const mail = writeFakeMailbox(g);
	const task = cli(g.env, [
		"create",
		"failfast",
		"--cwd",
		repoA,
		"--acceptance",
		"acc",
		"--lock",
		"repo:shared",
		"--notify-session",
		"s-fail",
		"--members",
		JSON.stringify([{ id: "a" }, { id: "b", cwd: repoB }]),
		"--json",
	]).json.task;
	const ca = claimMember(g, task.id, "a");
	const cb = claimMember(g, task.id, "b");
	const failA = cli(g.env, ["fail", task.id, "--member", "a", "--token", ca.token, "--error", "boom", "--json"]);
	assert.equal(failA.code, 0, failA.stderr);
	assert.equal(failA.json.task.state, "failed");
	assert.equal(failA.json.aggregate.state, "failed");
	const shown = cli(g.env, ["show", task.id, "--json"]).json.task;
	assert.equal(shown.members.find((m) => m.member_id === "a").state, "failed");
	assert.equal(shown.members.find((m) => m.member_id === "b").state, "cancelled");
	const res = cli(g.env, ["resource", "list", "--json"]).json;
	assert.equal(res.resources.find((r) => r.resource === "repo:shared")?.used ?? 0, 0);
	assert.equal(mail.sends().length, 1);
	const staleB = cli(g.env, ["done", task.id, "--member", "b", "--token", cb.token, "--summary", "late", "--json"]);
	assert.equal(staleB.code, 3);
	assert.equal(staleB.json.reason, "invalid-token");
	const staleA = cli(g.env, ["progress", task.id, "--member", "a", "--token", ca.token, "--percent", "10", "--json"]);
	assert.equal(staleA.code, 3);
	assert.equal(staleA.json.reason, "invalid-state");

	// retry resets all slots and archives prior results into the retry event
	const retried = cli(g.env, ["retry", task.id, "--json"]);
	assert.equal(retried.code, 0, retried.stderr);
	assert.equal(retried.json.task.state, "todo");
	assert.equal(retried.json.task.attempt, 0);
	const rows = cli(g.env, ["member", "list", task.id, "--json"]).json.members;
	assert.ok(rows.every((m) => m.state === "todo" && m.attempt === 0 && m.needs === null));
	const retryEv = cli(g.env, ["show", task.id, "--json"]).json.events.find((e) => e.event === "retry");
	assert.ok(Array.isArray(retryEv.detail.archivedResults));
	assert.ok(retryEv.detail.archivedResults.length >= 1);

	// block ⇒ task blocked + needs=member:<id>: ..., other slot back to todo; unblock reopens
	const tb = createMulti(g, { title: "block", repoA, repoB });
	const bA = claimMember(g, tb.id, "a");
	const bB = claimMember(g, tb.id, "b");
	const blocked = cli(g.env, ["block", tb.id, "--member", "a", "--token", bA.token, "--needs", "human", "--json"]);
	assert.equal(blocked.code, 0, blocked.stderr);
	assert.equal(blocked.json.task.state, "blocked");
	assert.equal(blocked.json.task.needs, "member:a: human");
	const mB = cli(g.env, ["member", "list", tb.id, "--json"]).json.members.find((m) => m.member_id === "b");
	assert.equal(mB.state, "todo");
	const staleBlockedB = cli(g.env, ["progress", tb.id, "--member", "b", "--token", bB.token, "--percent", "1", "--json"]);
	assert.equal(staleBlockedB.code, 3);
	assert.equal(staleBlockedB.json.reason, "invalid-token");
	const unblocked = cli(g.env, ["unblock", tb.id, "--json"]);
	assert.equal(unblocked.code, 0);
	assert.equal(unblocked.json.task.state, "todo");
	assert.ok(cli(g.env, ["member", "list", tb.id, "--json"]).json.members.every((m) => m.state === "todo"));
	assert.equal(claimMember(g, tb.id, "a").attempt, 2);

	// done --gate fail also fail-fast
	const td = createMulti(g, { title: "gatefail", repoA, repoB });
	const dA = claimMember(g, td.id, "a");
	const dB = claimMember(g, td.id, "b");
	const gateFail = cli(g.env, ["done", td.id, "--member", "a", "--token", dA.token, "--gate", "fail", "--summary", "broken", "--json"]);
	assert.equal(gateFail.code, 0);
	assert.equal(gateFail.json.task.state, "failed");
	const showD = cli(g.env, ["show", td.id, "--json"]).json.task;
	assert.equal(showD.members.find((m) => m.member_id === "b").state, "cancelled");
	assert.equal(cli(g.env, ["done", td.id, "--member", "b", "--token", dB.token, "--summary", "x", "--json"]).code, 3);

	// cancel multi task accepts --member <id> --token T
	const tc = createMulti(g, { title: "cancel-multi", repoA, repoB });
	const cA = claimMember(g, tc.id, "a");
	const badCancel = cli(g.env, ["cancel", tc.id, "--member", "a", "--token", "deadbeef", "--owner", "not-creator", "--json"]);
	assert.equal(badCancel.code, 3);
	assert.equal(badCancel.json.reason, "invalid-token");
	const cancelled = cli(g.env, ["cancel", tc.id, "--member", "a", "--token", cA.token, "--json"]);
	assert.equal(cancelled.code, 0, cancelled.stderr);
	const showC = cli(g.env, ["show", tc.id, "--json"]).json.task;
	assert.equal(showC.state, "cancelled");
	assert.ok(showC.members.every((m) => m.state === "cancelled"));

	// cancel only accepts a currently doing slot's token (never a done slot's last_token); --force still works
	const tf = createMulti(g, { title: "cancel-stale-token", repoA, repoB, env: { ...g.env, PI_SESSION_ID: "creator-sess" } });
	const fA = claimMember(g, tf.id, "a");
	claimMember(g, tf.id, "b");
	const fDone = cli(g.env, ["done", tf.id, "--member", "a", "--token", fA.token, "--gate", "pass", "--summary", "a ok", "--evidence", "e", "--json"]);
	assert.equal(fDone.code, 0, fDone.stderr);
	const staleCancel = cli(g.env, ["cancel", tf.id, "--member", "a", "--token", fA.token, "--json"]);
	assert.equal(staleCancel.code, 3);
	assert.equal(staleCancel.json.reason, "invalid-token");
	assert.equal(cli(g.env, ["show", tf.id, "--json"]).json.task.state, "doing");
	const forcedCancel = cli(g.env, ["cancel", tf.id, "--force", "--json"]);
	assert.equal(forcedCancel.code, 0, forcedCancel.stderr);
	assert.equal(forcedCancel.json.task.state, "cancelled");
});

test("8 token fencing: cross-slot token rejected; reap/reclaim invalidates old token", (t) => {
	const { g, repoA, repoB } = setup(t);
	const task = createMulti(g, { repoA, repoB });
	const ca = claimMember(g, task.id, "a");
	const cb = claimMember(g, task.id, "b");
	const crossProgress = cli(g.env, ["progress", task.id, "--member", "b", "--token", ca.token, "--percent", "10", "--json"]);
	assert.equal(crossProgress.code, 3);
	assert.equal(crossProgress.json.reason, "invalid-token");
	const crossDone = cli(g.env, ["done", task.id, "--member", "b", "--token", ca.token, "--summary", "x", "--json"]);
	assert.equal(crossDone.code, 3);
	assert.equal(crossDone.json.reason, "invalid-token");
	assert.equal(cli(g.env, ["heartbeat", task.id, "--member", "a", "--token", ca.token, "--ttl", "5m", "--json"]).code, 0);
	assert.equal(cli(g.env, ["progress", task.id, "--member", "a", "--token", ca.token, "--percent", "30", "--json"]).code, 0);
	const noted = cli(g.env, ["note", task.id, "--member", "b", "--token", cb.token, "hello note", "--json"]);
	assert.equal(noted.code, 0, noted.stderr);
	assert.equal(noted.json.member.progress_note, "hello note");
	assert.equal(cli(g.env, ["done", task.id, "--member", "a", "--token", ca.token, "--gate", "pass", "--summary", "a", "--evidence", "ea", "--json"]).code, 0);
	// writing with a done slot's last_token is invalid-state
	const doneAgain = cli(g.env, ["progress", task.id, "--member", "a", "--token", ca.token, "--percent", "40", "--json"]);
	assert.equal(doneAgain.code, 3);
	assert.equal(doneAgain.json.reason, "invalid-state");

	const t2 = createMulti(g, { title: "fence-reap", repoA, repoB });
	const c1 = claimMember(g, t2.id, "a", ["--ttl", "1s"]);
	const reaped = reapExpired({ env: g.env, now: Date.now() + 5000 });
	assert.ok(reaped.reaped.some((r) => r.member_id === "a"));
	const c2 = claimMember(g, t2.id, "a");
	assert.equal(c2.attempt, 2);
	assert.notEqual(c2.token, c1.token);
	const oldDone = cli(g.env, ["done", t2.id, "--member", "a", "--token", c1.token, "--summary", "late", "--json"]);
	assert.equal(oldDone.code, 3);
	assert.equal(oldDone.json.reason, "invalid-token");
	assert.equal(cli(g.env, ["heartbeat", t2.id, "--member", "a", "--token", c2.token, "--ttl", "5m", "--json"]).code, 0);
	// B token unaffected
	assert.equal(cli(g.env, ["heartbeat", task.id, "--member", "b", "--token", cb.token, "--json"]).code, 0);
});

test("9 slot reap: TTL keeps sibling doing, no active slot returns todo + releases locks, max_attempts blocks, pid=NULL safe", (t) => {
	const { g, repoA, repoB } = setup(t);
	const mail = writeFakeMailbox(g);
	const t1 = createMulti(g, { title: "reap1", repoA, repoB });
	const ca = claimMember(g, t1.id, "a", ["--ttl", "1s"]);
	claimMember(g, t1.id, "b", ["--ttl", "10m"]);
	const r1 = reapExpired({ env: g.env, now: Date.now() + 5000 });
	assert.ok(r1.reaped.some((x) => x.member_id === "a" && x.reason === "expired"));
	const s1 = cli(g.env, ["show", t1.id, "--json"]).json.task;
	assert.equal(s1.state, "doing");
	const mA = s1.members.find((m) => m.member_id === "a");
	assert.equal(mA.state, "todo");
	assert.equal(mA.attempt, 1);
	const ca2 = claimMember(g, t1.id, "a");
	assert.equal(ca2.attempt, 2);
	assert.notEqual(ca2.token, ca.token);

	const t2 = createMulti(g, { title: "reap2", repoA, repoB, extra: ["--lock", "repo:reap"] });
	claimMember(g, t2.id, "a", ["--ttl", "1s"]);
	assert.equal(cli(g.env, ["resource", "list", "--json"]).json.resources.find((x) => x.resource === "repo:reap")?.used, 1);
	reapExpired({ env: g.env, now: Date.now() + 5000 });
	const s2 = cli(g.env, ["show", t2.id, "--json"]).json.task;
	assert.equal(s2.state, "todo");
	assert.equal(cli(g.env, ["resource", "list", "--json"]).json.resources.find((x) => x.resource === "repo:reap")?.used ?? 0, 0);

	const t3 = cli(g.env, [
		"create",
		"reap3",
		"--cwd",
		repoA,
		"--notify-session",
		"s-reap3",
		"--members",
		JSON.stringify([{ id: "a", maxAttempts: 1 }, { id: "b", cwd: repoB }]),
		"--json",
	]).json.task;
	claimMember(g, t3.id, "a", ["--ttl", "1s"]);
	reapExpired({ env: g.env, now: Date.now() + 5000 });
	const s3 = cli(g.env, ["show", t3.id, "--json"]).json.task;
	assert.equal(s3.state, "blocked");
	assert.equal(s3.needs, "member:a max-attempts:1");
	assert.equal(s3.members.find((m) => m.member_id === "a").state, "blocked");
	assert.equal(mail.sends().length, 1);

	const t4 = createMulti(g, { title: "pid-null", repoA, repoB });
	claimMember(g, t4.id, "a");
	const r4 = reapExpired({ env: g.env, now: Date.now() + 10000 });
	assert.equal(r4.reaped.some((x) => x.member_id === "a" && x.reason === "pid-gone"), false);
	assert.equal(cli(g.env, ["show", t4.id, "--json"]).json.task.members.find((m) => m.member_id === "a").state, "doing");

	// release: sibling active keeps task doing; last active returns todo and releases locks
	const t5 = createMulti(g, { title: "release", repoA, repoB, extra: ["--lock", "repo:release"] });
	const rA = claimMember(g, t5.id, "a");
	const rB = claimMember(g, t5.id, "b");
	const relA = cli(g.env, ["release", t5.id, "--member", "a", "--token", rA.token, "--json"]);
	assert.equal(relA.code, 0, relA.stderr);
	assert.equal(relA.json.task.state, "doing");
	assert.equal(relA.json.member.state, "todo");
	assert.equal(cli(g.env, ["resource", "list", "--json"]).json.resources.find((x) => x.resource === "repo:release")?.used, 1);
	const relB = cli(g.env, ["release", t5.id, "--member", "b", "--token", rB.token, "--json"]);
	assert.equal(relB.code, 0, relB.stderr);
	assert.equal(relB.json.task.state, "todo");
	assert.equal(cli(g.env, ["resource", "list", "--json"]).json.resources.find((x) => x.resource === "repo:release")?.used ?? 0, 0);
});

test("10 task-level locks: first slot acquires merged locks, sibling slot not blocked, lock-busy fail-closed, released at terminal", (t) => {
	const { g, repoA, repoB } = setup(t);
	const task = cli(g.env, [
		"create",
		"locks",
		"--cwd",
		repoA,
		"--acceptance",
		"acc",
		"--lock",
		"repo:main",
		"--members",
		JSON.stringify([
			{ id: "a", locks: ["repo:a"] },
			{ id: "b", cwd: repoB, locks: ["repo:b"] },
		]),
		"--json",
	]).json.task;
	const lockNames = task.locks.map((l) => l.resource).sort();
	assert.deepEqual(lockNames, ["repo:a", "repo:b", "repo:main"]);

	const ca = claimMember(g, task.id, "a");
	let rl = cli(g.env, ["resource", "list", "--json"]).json.resources;
	for (const name of ["repo:main", "repo:a", "repo:b"]) {
		assert.equal(rl.find((x) => x.resource === name)?.used, 1, `${name} must be held by first slot claim`);
	}
	const cb = claimMember(g, task.id, "b");
	assert.ok(cb.token);

	const other = cli(g.env, [
		"create",
		"lock-busy",
		"--cwd",
		repoA,
		"--lock",
		"repo:main",
		"--members",
		JSON.stringify([{ id: "c" }]),
		"--json",
	]).json.task;
	const busy = cli(g.env, ["claim", other.id, "--member", "c", "--json"]);
	assert.equal(busy.code, 3);
	assert.equal(busy.json.reason, "lock-busy");
	assert.equal(cli(g.env, ["member", "list", other.id, "--json"]).json.members[0].state, "todo");
	rl = cli(g.env, ["resource", "list", "--json"]).json.resources;
	assert.deepEqual(rl.find((x) => x.resource === "repo:main").holders.map((h) => h.task_id), [task.id]);

	assert.equal(cli(g.env, ["done", task.id, "--member", "a", "--token", ca.token, "--gate", "pass", "--summary", "a", "--evidence", "ea", "--json"]).code, 0);
	assert.equal(cli(g.env, ["done", task.id, "--member", "b", "--token", cb.token, "--gate", "pass", "--summary", "b", "--evidence", "eb", "--json"]).code, 0);
	rl = cli(g.env, ["resource", "list", "--json"]).json.resources;
	assert.equal(rl.find((x) => x.resource === "repo:main")?.used ?? 0, 0);
	assert.equal(rl.find((x) => x.resource === "repo:a")?.used ?? 0, 0);
	// now other task can claim
	assert.ok(claimMember(g, other.id, "c").token);
});

test("11 deps gate, active-slot capacity counting, pump skips multi tasks", (t) => {
	const { g, repoA, repoB } = setup(t);
	const dep = cli(g.env, ["create", "dep", "--cwd", repoA, "--json"]).json.task;
	const multi = createMulti(g, { title: "dep-target", repoA, repoB, extra: ["--dep", dep.id] });
	const unmet = cli(g.env, ["claim", multi.id, "--member", "a", "--json"]);
	assert.equal(unmet.code, 3);
	assert.equal(unmet.json.reason, "deps-unmet");
	// finish dep via legacy path (legacy query ignores multi tasks)
	const dc = cli(g.env, ["claim", "--cwd", repoA, "--json"]);
	assert.equal(dc.code, 0);
	assert.equal(dc.json.task.id, dep.id);
	assert.equal(cli(g.env, ["done", dep.id, "--token", dc.json.token, "--summary", "ok", "--json"]).code, 0);
	assert.ok(claimMember(g, multi.id, "a").token);

	// board max_parallel=1 counts active slots: second slot blocked; max_parallel=2 permits.
	const g2 = tempBoard("tb-members-cap-");
	t.after(() => g2.cleanup());
	const a2 = g2.cwd;
	const b2 = path.join(g2.dir, "repoB");
	fs.mkdirSync(b2, { recursive: true });
	const t2 = createMulti(g2, { title: "cap", repoA: a2, repoB: b2 });
	assert.equal(cli(g2.env, ["config", t2.board, "--max-parallel", "1", "--json"]).code, 0);
	assert.ok(claimMember(g2, t2.id, "a").token);
	const blockedSecond = cli(g2.env, ["claim", t2.id, "--member", "b", "--json"]);
	assert.equal(blockedSecond.code, 3);
	assert.equal(blockedSecond.json.reason, "max_parallel");
	assert.equal(cli(g2.env, ["config", t2.board, "--max-parallel", "2", "--json"]).code, 0);
	assert.ok(claimMember(g2, t2.id, "b").token);

	// pump --once must skip tasks with member slots (manual claim only for multi tasks)
	const g3 = tempBoard("tb-members-pump-");
	t.after(() => g3.cleanup());
	const a3 = g3.cwd;
	const b3 = path.join(g3.dir, "repoB");
	fs.mkdirSync(b3, { recursive: true });
	writeAllow(g3.env, a3, true);
	const t3 = createMulti(g3, { title: "pump-skip", repoA: a3, repoB: b3 });
	const pumped = cli(g3.env, ["pump", "--once", "--json"]);
	assert.equal(pumped.code, 0, pumped.stderr);
	assert.equal(pumped.json.dispatched.length, 0);
	assert.equal(cli(g3.env, ["show", t3.id, "--json"]).json.task.state, "todo");
});

test("13 notifications once on aggregate terminal; member.* callbacks carry memberId; no member.* for single tasks", (t) => {
	const { g, repoA, repoB } = setup(t, "tb-members-cb-");
	const mail = writeFakeMailbox(g);
	const srv = startCallbackServer(t, g.dir);
	g.env.PI_TASKBOARD_CALLBACKS = JSON.stringify([
		{ id: "hook", url: srv.url, events: ["*"], timeoutMs: 2000, maxAttempts: 1, retryBackoffMs: 0 },
	]);
	const task = cli(g.env, [
		"create",
		"cb",
		"--cwd",
		repoA,
		"--acceptance",
		"acc",
		"--notify-session",
		"s-cb",
		"--members",
		JSON.stringify([{ id: "a" }, { id: "b", cwd: repoB }]),
		"--json",
	]).json.task;
	const ca = claimMember(g, task.id, "a");
	assert.equal(cli(g.env, ["progress", task.id, "--member", "a", "--token", ca.token, "--percent", "50", "--json"]).code, 0);
	assert.equal(cli(g.env, ["done", task.id, "--member", "a", "--token", ca.token, "--gate", "pass", "--summary", "a", "--evidence", "e-a", "--json"]).code, 0);
	assert.equal(mail.sends().length, 0);
	let parsed = srv.calls().map((c) => JSON.parse(c.body));
	assert.equal(parsed.some((b) => b.event === "task.done"), false, "partial completion must not emit task.done");
	assert.ok(parsed.some((b) => b.event === "task.member.claimed" && b.memberId === "a"));
	const cb = claimMember(g, task.id, "b");
	const doneB = cli(g.env, ["done", task.id, "--member", "b", "--token", cb.token, "--gate", "pass", "--summary", "b", "--evidence", "e-b", "--json"]);
	assert.equal(doneB.code, 0, doneB.stderr);
	assert.equal(doneB.json.aggregate.state, "done");
	assert.equal(mail.sends().length, 1);
	const sendArgs = mail.sends()[0];
	assert.match(argValue(sendArgs, "--id"), new RegExp(`^taskboard:${task.id}:\\d+:done:v\\d+$`));

	const replay = cli(g.env, ["done", task.id, "--member", "b", "--token", cb.token, "--gate", "pass", "--summary", "b", "--evidence", "e-b", "--json"]);
	assert.equal(replay.code, 0);
	assert.equal(replay.json.idempotent_replay, true);
	assert.equal(mail.sends().length, 1, "replay must not notify again");
	parsed = srv.calls().map((c) => JSON.parse(c.body));
	assert.equal(parsed.filter((b) => b.event === "task.done").length, 1, "task.done callback must be delivered exactly once");
	const memberEvents = parsed.filter((b) => String(b.rawEvent).startsWith("member."));
	assert.ok(memberEvents.length >= 4);
	assert.ok(memberEvents.every((b) => Boolean(b.memberId)));
	assert.ok(memberEvents.some((b) => b.event === "task.member.claimed"));
	assert.ok(memberEvents.some((b) => b.event === "task.member.progressed"));
	assert.ok(memberEvents.some((b) => b.event === "task.member.done"));
	assert.ok(memberEvents.every((b) => b.event !== "task.member.add" && b.event !== "task.member.rm"));
	const showEvents = cli(g.env, ["show", task.id, "--json"]).json.events;
	assert.ok(showEvents.some((e) => e.event === "member.done" && e.member_id === "a"));

	// single-party task produces zero member.* events
	const single = cli(g.env, ["create", "single", "--cwd", repoA, "--json"]).json.task;
	const sc = cli(g.env, ["claim", single.id, "--json"]).json;
	assert.equal(cli(g.env, ["done", single.id, "--token", sc.token, "--summary", "ok", "--json"]).code, 0);
	const singleEvents = cli(g.env, ["show", single.id, "--json"]).json.events;
	assert.equal(singleEvents.some((e) => String(e.event).startsWith("member.")), false);
});

test("14 extension exposes member action + member/members params; /board member list works", async (t) => {
	const { g, repoA, repoB } = setup(t);
	const task = createMulti(g, { repoA, repoB });
	const markers = [
		"PI_SUBAGENT_CHILD",
		"PI_SUBAGENT_DEPTH",
		"PI_FABRIC_DEPTH",
		"PI_FABRIC_AGENT_NAME",
		"PI_SUBAGENT_PARENT_SESSION",
		"PI_ASYNC_NATIVE_RUNNER",
	];
	const saved = {};
	for (const name of markers) {
		saved[name] = process.env[name];
		delete process.env[name];
	}
	const tools = [];
	try {
		const mod = await import("../extensions/pi-taskboard.ts");
		const ext = mod.default;
		ext({
			registerTool: (def) => tools.push(def),
			registerCommand: () => {},
			on: () => {},
		});
	} finally {
		for (const name of markers) {
			if (saved[name] === undefined) delete process.env[name];
			else process.env[name] = saved[name];
		}
	}
	assert.equal(tools.length, 1);
	const def = tools[0];
	const actions = def.parameters.properties.action.anyOf.map((entry) => entry.const);
	assert.ok(actions.includes("member"));
	assert.ok("member" in def.parameters.properties);
	assert.ok("members" in def.parameters.properties);
	const res = await cliMain(["member", "list", task.id, "--json"], { env: g.env });
	assert.equal(res.code, 0, res.stderr);
	assert.equal(JSON.parse(res.stdout).members.length, 2);
});

test("15 read model: show/list/brief/pointer enrich only multi tasks; old task output unchanged", (t) => {
	const { g, repoA, repoB } = setup(t);
	const multi = createMulti(g, { title: "multi read", repoA, repoB });
	const ca = claimMember(g, multi.id, "a");
	assert.equal(
		cli(g.env, ["done", multi.id, "--member", "a", "--token", ca.token, "--gate", "pass", "--summary", "a", "--evidence", "ea", "--json"]).code,
		0,
	);
	const show = cli(g.env, ["show", multi.id, "--json"]).json.task;
	assert.equal(show.is_multi, true);
	assert.equal(show.members_total, 2);
	assert.equal(show.members_done, 1);
	assert.equal(show.members_open, 1);
	assert.ok(show.members.every((m) => !("token" in m) && !("last_token" in m) && !("reserve_token" in m)));
	const showText = cli(g.env, ["show", multi.id]).stdout;
	assert.match(showText, /members: 1\/2 done/);
	const listB = cli(g.env, ["list", "--cwd", repoB, "--json"]);
	assert.ok(listB.json.tasks.some((x) => x.id === multi.id), "list --cwd must hit tasks with a slot in that repo");
	const other = path.join(g.dir, "other");
	fs.mkdirSync(other, { recursive: true });
	const listOther = cli(g.env, ["list", "--cwd", other, "--json"]);
	assert.equal(listOther.json.tasks.some((x) => x.id === multi.id), false);

	const briefB = cli(g.env, ["brief", "--cwd", repoB, "--json"]);
	assert.equal(briefB.code, 0, briefB.stderr);
	const active = briefB.json.active.find((x) => x.id === multi.id);
	assert.ok(active, "brief --cwd must include task with local slot");
	assert.equal(active.is_multi, true);
	assert.equal(active.members_total, 2);
	assert.equal(active.members_done, 1);
	assert.equal(active.members_open, 1);
	assert.equal(briefB.json.ready, 1, "brief --cwd counts the claimable local slot");

	let db = openDb({ env: g.env });
	const block = renderPointerBlock(db, { now: Date.now() });
	db.close();
	assert.match(block, /members=1\/2 open=1/);

	const old = cli(g.env, ["create", "old read", "--cwd", repoA, "--json"]).json.task;
	const oldShow = cli(g.env, ["show", old.id, "--json"]).json.task;
	for (const key of ["is_multi", "members", "members_total", "members_done", "members_open"]) {
		assert.equal(key in oldShow, false);
	}
	const oldBrief = cli(g.env, ["brief", "--json"]).json;
	const oldActive = oldBrief.active.find((x) => x.id === old.id);
	assert.equal("is_multi" in oldActive, false);
	assert.equal("members" in oldActive, false);
	db = openDb({ env: g.env });
	const block2 = renderPointerBlock(db, { now: Date.now() });
	db.close();
	const oldLine = block2.split("\n").find((line) => line.includes(old.id));
	assert.ok(oldLine);
	assert.doesNotMatch(oldLine, /members=/);
});

test("16 touchSessionLeases renews doing member slots for the session", (t) => {
	const { g, repoA, repoB } = setup(t);
	const task = createMulti(g, { repoA, repoB });
	const envA = { ...g.env, PI_SESSION_ID: "sess-member-a" };
	const claimed = cli(envA, ["claim", task.id, "--member", "a", "--ttl", "60s", "--json"]);
	assert.equal(claimed.code, 0, claimed.stderr || JSON.stringify(claimed.json));
	const dbFile = path.join(g.env.PI_TASKBOARD_STATE, "board.db");
	let db = new DatabaseSync(dbFile);
	const before = db.prepare("SELECT session_id, state, heartbeat_at, expires_at FROM task_members WHERE task_id = ? AND member_id = 'a'").get(task.id);
	db.close();
	assert.equal(before.session_id, "sess-member-a");
	assert.equal(before.state, "doing");

	const later = Date.parse(before.expires_at) + 5000;
	const touched = touchSessionLeases("sess-member-a", { env: g.env, now: later });
	assert.equal(touched.ok, true);
	assert.equal(touched.renewed, 1);
	db = new DatabaseSync(dbFile);
	const after = db.prepare("SELECT heartbeat_at, expires_at FROM task_members WHERE task_id = ? AND member_id = 'a'").get(task.id);
	db.close();
	assert.ok(Date.parse(after.expires_at) > Date.parse(before.expires_at), "doing member slot expires_at must advance");
	assert.ok(Date.parse(after.heartbeat_at) > Date.parse(before.heartbeat_at), "doing member slot heartbeat_at must advance");
	assert.equal(after.expires_at, new Date(later + 60 * 1000).toISOString());
});

test("17 touchSessionLeases skips non-doing member slots (todo/done) even with matching session_id", (t) => {
	const { g, repoA, repoB } = setup(t);
	const task = createMulti(g, { repoA, repoB });
	const envA = { ...g.env, PI_SESSION_ID: "sess-done-a" };
	const claimed = cli(envA, ["claim", task.id, "--member", "a", "--json"]);
	assert.equal(claimed.code, 0, claimed.stderr || JSON.stringify(claimed.json));
	const done = cli(envA, ["done", task.id, "--member", "a", "--token", claimed.json.token, "--gate", "pass", "--summary", "ok", "--evidence", "e", "--json"]);
	assert.equal(done.code, 0, done.stderr);

	const dbFile = path.join(g.env.PI_TASKBOARD_STATE, "board.db");
	let db = new DatabaseSync(dbFile);
	// Give the unclaimed todo slot the same session_id to prove the state='doing' filter is what excludes it.
	db.prepare("UPDATE task_members SET session_id = ? WHERE task_id = ? AND member_id = 'b'").run("sess-done-a", task.id);
	const beforeA = db.prepare("SELECT expires_at FROM task_members WHERE task_id = ? AND member_id = 'a'").get(task.id);
	const beforeB = db.prepare("SELECT expires_at FROM task_members WHERE task_id = ? AND member_id = 'b'").get(task.id);
	db.close();
	assert.equal(beforeB.expires_at, null);

	const touched = touchSessionLeases("sess-done-a", { env: g.env, now: Date.now() + 60 * 1000 });
	assert.equal(touched.ok, true);
	assert.equal(touched.renewed, 0);
	db = new DatabaseSync(dbFile);
	const afterA = db.prepare("SELECT expires_at FROM task_members WHERE task_id = ? AND member_id = 'a'").get(task.id);
	const afterB = db.prepare("SELECT expires_at FROM task_members WHERE task_id = ? AND member_id = 'b'").get(task.id);
	db.close();
	assert.equal(afterA.expires_at, beforeA.expires_at, "done slot must not be renewed");
	assert.equal(afterB.expires_at, null, "todo slot must not be renewed");
});

test("18 claim --board ignores an unresolvable cwd; invalid-cwd only without --board", (t) => {
	const { g, repoA } = setup(t);
	const missing = path.join(g.dir, "does-not-exist");
	const noReady = cli(g.env, ["claim", "--board", "ghost", "--cwd", missing, "--json"]);
	assert.equal(noReady.code, 3, noReady.stderr || JSON.stringify(noReady.json));
	assert.equal(noReady.json.reason, "no-ready");
	const noBoard = cli(g.env, ["claim", "--cwd", missing, "--json"]);
	assert.equal(noBoard.code, 2);
	assert.equal(noBoard.json.reason, "invalid-cwd");
	const created = cli(g.env, ["create", "board task", "--cwd", repoA, "--board", "solo", "--json"]).json.task;
	const claimed = cli(g.env, ["claim", "--board", "solo", "--cwd", missing, "--json"]);
	assert.equal(claimed.code, 0, claimed.stderr || JSON.stringify(claimed.json));
	assert.equal(claimed.json.task.id, created.id);
});
