// 编排完成通知（notifyOnDone）：opt-in 默认关、恰一次、正文必需字段、离线排队/失败 fail-soft、
// 幂等/重放不重发、reuseLive/非法输入阴性控制。
import assert from "node:assert/strict";
import { execFileSync, spawn as spawnProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
	completionDeliveryId,
	normalizeNotifyInput,
	notifyRecordFile,
	pollCompletion,
	readNotifyRecord,
	runNotifyWatcher,
	scheduleCompletionWatch,
	sendCompletionNotification,
} from "../src/completion.mjs";
import { listSpawned, spawn } from "../src/spawn-api.mjs";
import { longBrief, makeIsolation, readAudit, startFakeHub } from "./helpers.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs = 5000, label = "condition") {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await fn();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
		await sleep(20);
	}
}

function stubMailboxSend(root, opts = {}) {
	const bin = path.join(root, "stub-mailbox-send");
	const calls = path.join(root, "mailbox-calls.jsonl");
	const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
if (${JSON.stringify(opts.mode ?? "ok")} === "fail") process.exit(3);
if (${JSON.stringify(opts.mode ?? "ok")} === "queued") {
  const sid = args[args.indexOf("--session-id") + 1];
  const id = args[args.indexOf("--id") + 1];
  process.stdout.write("queued id=" + id + " session=" + sid + " file=/tmp/pending.json\\n");
}
process.exit(0);
`;
	fs.writeFileSync(bin, script, { mode: 0o755 });
	return {
		bin,
		calls,
		read() {
			try {
				return fs
					.readFileSync(calls, "utf8")
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line));
			} catch {
				return [];
			}
		},
	};
}

function appendHandoff(env, cwd, fields = {}) {
	const dir = path.join(env.PI_CODING_AGENT_DIR, "state", "agent-handoff");
	fs.mkdirSync(dir, { recursive: true });
	const event = {
		ts: new Date().toISOString(), event: "dispatch", provider: "hub", oldStop: "local-abort-requested",
		sessionId: "parent-1", toSessionId: "successor", cwd, ...fields,
	};
	fs.appendFileSync(path.join(dir, "audit.log"), JSON.stringify(event) + "\n");
}

function orphanLiveProc() {
	const script =
		"const{spawn}=require('node:child_process');" +
		"const c=spawn(process.execPath,['-e','setTimeout(()=>{},120000)'],{stdio:'ignore',detached:true});" +
		"console.log(c.pid);c.unref();";
	const pid = Number(execFileSync(process.execPath, ["-e", script], { encoding: "utf8" }).trim());
	return {
		pid,
		kill() {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				/* already gone */
			}
		},
	};
}

function writePresence(env, entry) {
	const dir = path.join(env.PI_MAILBOX_DIR, "presence");
	fs.mkdirSync(dir, { recursive: true });
	const payload = { heartbeatAt: new Date().toISOString(), startedAt: new Date().toISOString(), ...entry };
	fs.writeFileSync(path.join(dir, `${entry.pid}.json`), `${JSON.stringify(payload)}\n`);
}

function makeCwd(root) {
	const dir = path.join(root, "project");
	fs.mkdirSync(dir, { recursive: true });
	return fs.realpathSync(dir);
}

test("notify 默认关闭：给了 notifySession 也不写通知状态、不调 mailbox-send（零副作用）", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	const mb = stubMailboxSend(iso.root);
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url, PI_SESSION_SPAWN_MAILBOX_BIN: mb.bin };
		const cwd = makeCwd(iso.root);
		const result = await spawn(
			{ cwd, kickoff: longBrief("default off"), source: "cli", goal: "g", notifySession: "parent-0" },
			{ env },
		);
		assert.equal(result.ok, true);
		assert.equal(result.notify, undefined, "默认关闭：结果不出现 notify 字段");
		assert.equal(mb.read().length, 0, "默认关闭不得调 mailbox-send");
		assert.equal(fs.existsSync(path.join(env.PI_CODING_AGENT_DIR, "state", "session-spawn", "notify")), false, "默认关闭零通知状态写盘");
		const ledger = JSON.parse(
			fs.readFileSync(path.join(env.PI_CODING_AGENT_DIR, "state", "session-spawn", "spawns", "sess-1.json"), "utf8"),
		);
		assert.equal(ledger.notify, undefined);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("notify dry-run / 非法输入阴性控制：不探测传输、零写盘、零请求", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const dry = await spawn(
			{ cwd, kickoff: longBrief("dry notify"), source: "cli", notifyOnDone: true, notifySession: "parent-1", dryRun: true },
			{ env },
		);
		assert.equal(dry.ok, true);
		assert.equal(dry.dryRun, true);
		assert.equal(hub.requests.length, 0);
		assert.equal(fs.existsSync(path.join(env.PI_CODING_AGENT_DIR, "state", "session-spawn")), false);

		const missing = await spawn({ cwd, kickoff: longBrief("no target"), source: "cli", notifyOnDone: true }, { env });
		assert.equal(missing.ok, false);
		assert.equal(missing.reason, "invalid_input");
		assert.match(missing.message, /notifyOnDone requires a target session/);
		assert.equal(hub.requests.length, 0);
		assert.equal(fs.existsSync(path.join(env.PI_CODING_AGENT_DIR, "state", "session-spawn")), false);

		const bad = await spawn(
			{ cwd, kickoff: longBrief("bad target"), source: "cli", notifyOnDone: true, notifySession: "bad\nid" },
			{ env },
		);
		assert.equal(bad.reason, "invalid_input");
		assert.equal(hub.requests.length, 0);

		assert.equal(normalizeNotifyInput({ notifyOnDone: false, notifySession: "x" }).enabled, false);
		assert.deepEqual(normalizeNotifyInput({ notifyOnDone: true, parentSessionId: "parent-p" }), {
			enabled: true,
			targetSession: "parent-p",
		});
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("detached watcher keeps the listener but not the dispatcher's Hub session identity", t => {
	const iso = makeIsolation();
	t.after(() => iso.cleanup());
	const env = { ...iso.env, PI_HUB: "1", PI_HUB_TOKEN: "fixture-only", PI_HUB_URL: "http://127.0.0.1:1" };
	let childEnv;
	const scheduled = scheduleCompletionWatch({ sessionId: "w", targetSession: "p", cwd: iso.root, env,
		spawnWatcher: (_script, _args, opts) => { childEnv = opts.env; } });
	assert.ok(scheduled.scheduled);
	assert.equal(childEnv.PI_HUB_URL, env.PI_HUB_URL);
	assert.ok(!childEnv.PI_HUB && !childEnv.PI_HUB_TOKEN);
	assert.ok(env.PI_HUB && env.PI_HUB_TOKEN);
});

test("notify e2e: handoff while peer busy routes once to successor in parent workspace; replay never resends", async () => {
	const iso = makeIsolation();
	const proc = orphanLiveProc();
	let created = false;
	const hub = await startFakeHub({
		create: () => {
			if (created) return { status: 200, body: { id: "sess-done", dedupe: true } };
			created = true;
			return { status: 201, body: { id: "sess-done" } };
		},
	});
	const mb = stubMailboxSend(iso.root);
	try {
		const env = {
			...iso.env,
			PI_HUB_URL: hub.url,
			PI_SESSION_SPAWN_MAILBOX_BIN: mb.bin,
			PI_SESSION_SPAWN_NOTIFY_POLL_MS: "20",
		};
		const cwd = makeCwd(iso.root);
		const presenceBase = { pid: proc.pid, cwd, sessionId: "sess-done", sessionFile: path.join(iso.root, "sess-done.jsonl") };
		writePresence(env, { ...presenceBase, busy: true });

		const brief = longBrief("finish the lane");
		const result = await spawn(
			{
				cwd,
				kickoff: brief,
				source: "cli",
				goal: "finish lane",
				notifyOnDone: true,
				notifySession: "parent-1",
				parentSessionId: "parent-1",
				parentCwd: iso.root,
			},
			{ env },
		);
		assert.equal(result.ok, true);
		assert.equal(result.notify?.enabled, true);
		assert.equal(result.notify?.scheduled, true, JSON.stringify(result.notify));
		assert.equal(result.notify?.targetSession, "parent-1");
		assert.equal(mb.read().length, 0, "子会话还没收尾，不该提前通知");

		const recordFile = notifyRecordFile("sess-done", env);
		await waitFor(() => readNotifyRecord("sess-done", env)?.sawBusy === true, 5000, "watcher to observe busy:true");

		// The detached watcher was launched before a cross-directory scheduler handoff.
		appendHandoff(env, iso.root);
		appendHandoff(env, cwd, { toSessionId: "wrong-project" });
		// 子会话收尾：回到空闲。
		writePresence(env, { ...presenceBase, busy: false });
		const finalRecord = await waitFor(() => {
			const record = readNotifyRecord("sess-done", env);
			return record?.status === "sent" ? record : null;
		}, 5000, "notify sent");

		const calls = mb.read();
		assert.equal(calls.length, 1, "一次 spawn 恰一次通知");
		const args = calls[0];
		assert.deepEqual(args.slice(0, 2), ["--session-id", "successor"]);
		assert.equal(finalRecord.originalTargetSession, "parent-1");
		assert.equal(finalRecord.targetSession, "successor");
		const [history] = await listSpawned({ env });
		assert.equal(history.notify.targetSession, "successor");
		assert.equal(history.notify.originalTargetSession, "parent-1");
		assert.ok(args.includes("--queue-if-offline"), "session 目标必须带离线排队");
		assert.ok(args.includes("--pin"));
		assert.ok(!args.includes("--follow-up"));
		assert.ok(args.includes("--include-self"), "watcher 祖先可能是目标 pi 进程：必须带 --include-self 绕开防自投误判");
		const id = args[args.indexOf("--id") + 1];
		assert.equal(id, completionDeliveryId("sess-done", "parent-1"));
		const text = args.at(-1);
		assert.equal(text, "【pi:peer-agent】 goal“finish lane” done · pi --session sess-done");
		assert.equal(finalRecord.endReason, "idle");
		assert.equal(finalRecord.delivery?.ok, true);

		const audits = readAudit(env);
		const audit = audits.find(line => line.kind === "notify" && line.event === "notify_sent" && line.sessionId === "sess-done");
		assert.equal(audit.targetSession, "successor");
		assert.equal(audit.handoff[0].fromSessionId, "parent-1");

		// 重放（hub dedupe 命中同一个 sessionId）：既有通知记录不覆盖、不重拉 watcher。
		const replay = await spawn(
			{ cwd, kickoff: brief, source: "cli", goal: "finish lane", notifyOnDone: true, notifySession: "parent-1", parentSessionId: "parent-1" },
			{ env },
		);
		assert.equal(replay.ok, true);
		assert.equal(replay.dedupe, true);
		assert.equal(replay.notify?.scheduled, false);
		assert.equal(replay.notify?.reason, "already_sent");
		assert.equal(mb.read().length, 1, "重放不得再发通知");

		// watcher 重入（重启/重跑）：记录已终态 ⇒ 直接退出，不重发。
		const rerun = await runNotifyWatcher(recordFile, { env, now: () => Date.now(), sleep: async () => {} });
		assert.equal(rerun.status, "sent");
		assert.equal(mb.read().length, 1, "watcher 重入不得重复通知");
	} finally {
		proc.kill();
		await hub.close();
		iso.cleanup();
	}
});

test("offline completion follows only a confirmed, post-spawn self-subscription; cycles and failures never retry", async t => {
	const iso = makeIsolation();
	t.after(iso.cleanup);
	const { env, root } = iso;
	const cwd = makeCwd(root);
	const ts = ms => new Date(ms).toISOString();
	const calls = [];
	const runFn = (_, args) => {
		calls.push(args[1]);
		if (args.at(-1).endsWith("worker-fail")) return { status: 3 };
		return { status: 0, stdout: "queued id=msg session=" + args[1] + " file=/tmp/test.json" };
	};
	const watch = (sessionId, options = {}) => {
		const { recordFile } = scheduleCompletionWatch({
			sessionId, env, cwd, pid: 1, parentSession: "parent-1", targetSession: "parent-1", spawnedAt: 100,
			spawnWatcher: () => ({}), ...options,
		});
		return runNotifyWatcher(recordFile, { env, now: () => 500, presence: [{ sessionId, pid: -1 }], runFn });
	};
	env.PI_SESSION_ID = "parent-1";
	env.PI_SESSION_FILE = path.join(root, "parent.jsonl");
	fs.writeFileSync(env.PI_SESSION_FILE, JSON.stringify({ type: "session", id: "parent-1", cwd: root }) + "\n");
	appendHandoff(env, root, { ts: ts(90) });
	appendHandoff(env, root, { ts: ts(110), event: "refuse" });
	appendHandoff(env, root, { ts: ts(120), relation: "relay" });
	appendHandoff(env, cwd, { ts: ts(125), toSessionId: "foreign" });
	assert.equal((await watch("before")).delivery.queued, true);
	appendHandoff(env, root, { ts: ts(200) });
	appendHandoff(env, root, { ts: ts(300), event: "swapped", sessionId: "successor", replacementSessionId: "last" });
	const sent = await watch("worker");
	assert.equal(sent.delivery.queued, true);
	assert.equal(sent.record.delivery.id, completionDeliveryId("worker", "parent-1"));
	assert.equal(readAudit(env).at(-1).event, "notify_deferred");
	assert.equal(readAudit(env).at(-1).targetSession, "last");
	assert.equal((await watch("pinned", { parentSession: "different", parentCwd: root })).record.targetSession, "parent-1");
	assert.equal((await watch("worker-fail")).status, "failed");
	appendHandoff(env, root, { ts: ts(400), sessionId: "last", toSessionId: "parent-1" });
	assert.equal((await watch("loop")).delivery.reason, "handoff-cycle");
	assert.deepEqual(calls, ["parent-1", "last", "parent-1", "last"]);
});

test("notify fail-soft：mailbox-send 失败只落审计（failed），spawn 仍 ok、子会话不被影响", async () => {
	const iso = makeIsolation();
	const proc = orphanLiveProc();
	const hub = await startFakeHub({ create: () => ({ status: 201, body: { id: "sess-fail" } }) });
	const mb = stubMailboxSend(iso.root, { mode: "fail" });
	try {
		const env = {
			...iso.env,
			PI_HUB_URL: hub.url,
			PI_SESSION_SPAWN_MAILBOX_BIN: mb.bin,
			PI_SESSION_SPAWN_NOTIFY_POLL_MS: "20",
		};
		const cwd = makeCwd(iso.root);
		const base = { pid: proc.pid, cwd, sessionId: "sess-fail" };
		writePresence(env, { ...base, busy: true });
		const result = await spawn(
			{ cwd, kickoff: longBrief("will fail notify"), source: "cli", goal: "g", notifyOnDone: true, notifySession: "parent-f" },
			{ env },
		);
		assert.equal(result.ok, true, "通知是旁路，不能改 spawn 结果");
		assert.equal(result.notify?.scheduled, true);
		await waitFor(() => readNotifyRecord("sess-fail", env)?.sawBusy === true, 5000, "busy observed");
		writePresence(env, { ...base, busy: false });
		const record = await waitFor(() => {
			const r = readNotifyRecord("sess-fail", env);
			return r?.status === "failed" ? r : null;
		}, 5000, "notify failed recorded");
		assert.equal(mb.read().length, 1, "失败不重试（单次 best-effort）");
		assert.equal(record.delivery?.ok, false);
		assert.equal(record.delivery?.reason, "mailbox_failed");
		assert.ok(readAudit(env).some((line) => line.kind === "notify" && line.event === "notify_failed"));
	} finally {
		proc.kill();
		await hub.close();
		iso.cleanup();
	}
});

test("notify 离线排队：mailbox-send queued 回执映射 queued:true，且参数形状正确", () => {
	const iso = makeIsolation();
	const mb = stubMailboxSend(iso.root, { mode: "queued" });
	try {
		const env = { ...iso.env, PI_SESSION_SPAWN_MAILBOX_BIN: mb.bin };
		const record = { sessionId: "sess-off", targetSession: "parent-off", cwd: "/tmp/p", goal: "offline goal", spawnedAt: 1000 };
		const result = sendCompletionNotification(
			record,
			{ endReason: "exit", startedAt: 1000, endedAt: 6100 },
			{ env },
		);
		assert.equal(result.ok, true);
		assert.equal(result.queued, true);
		const args = mb.read()[0];
		assert.ok(args.includes("--queue-if-offline"));
		assert.deepEqual(args.slice(0, 2), ["--session-id", "parent-off"]);
		assert.equal(args.at(-1), "【pi:peer-agent】 goal“offline goal” done · pi --session sess-off");
	} finally {
		iso.cleanup();
	}
});

test("notify reuseLive 阴性控制：复用不登记 watcher，只投 brief 一次，notify.scheduled=false reason=reused", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	const mb = stubMailboxSend(iso.root);
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url, PI_SESSION_SPAWN_MAILBOX_BIN: mb.bin };
		const cwd = makeCwd(iso.root);
		const now = Date.parse("2026-12-13T10:00:00Z");
		const presence = [{ pid: 987654, cwd, heartbeatAt: new Date(now).toISOString(), busy: false, sessionId: "live-peer" }];
		const result = await spawn(
			{
				cwd,
				kickoff: longBrief("reuse with notify"),
				source: "cli",
				reuseLive: true,
				notifyOnDone: true,
				notifySession: "parent-r",
			},
			{ env, now, presence },
		);
		assert.equal(result.ok, true);
		assert.equal(result.reused, true);
		assert.equal(result.notify?.scheduled, false);
		assert.equal(result.notify?.reason, "reused");
		assert.equal(hub.requests.length, 0);
		assert.equal(mb.read().length, 1, "只有复用 brief 投递一次");
		assert.equal(fs.existsSync(path.join(env.PI_CODING_AGENT_DIR, "state", "session-spawn", "notify")), false);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("pollCompletion 判定：名册消失 ⇒ exit；会话尾 stopReason=error ⇒ error；未见忙态给启动宽限", () => {
	const env = { HOME: "/nonexistent", PATH: "" };
	const base = { sessionId: "s", spawnedAt: 1000, seen: true, sawBusy: true };

	const gone = pollCompletion(base, { env, now: 5000, presence: [] });
	assert.equal(gone.completion?.endReason, "exit");

	const idleOnly = pollCompletion({ sessionId: "s2", spawnedAt: 1000, seen: false, sawBusy: false }, {
		env: { ...env, PI_SESSION_SPAWN_NOTIFY_IDLE_GRACE_MS: "60000" },
		now: 2000,
		presence: [{ pid: process.pid, sessionId: "s2", cwd: "/x", busy: false }],
	});
	assert.equal(idleOnly.completion, null, "刚启动的 idle-only 不立刻误报");
	assert.equal(idleOnly.patch.idleSince, 2000);

	const iso = makeIsolation();
	try {
		const sessionFile = path.join(iso.root, "err.jsonl");
		fs.writeFileSync(
			sessionFile,
			[
				JSON.stringify({ type: "session", id: "s3" }),
				JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "error", content: [] } }),
			].join("\n") + "\n",
		);
		const errored = pollCompletion(
			{ sessionId: "s3", spawnedAt: 1000, seen: true, sawBusy: true, sessionFile },
			{ env, now: 5000, presence: [{ pid: process.pid, sessionId: "s3", cwd: iso.root, busy: false, sessionFile }] },
		);
		assert.equal(errored.completion?.endReason, "error");
		const receipt = sendCompletionNotification({ ...base, targetSession: "parent" }, errored.completion, {
			env, runFn: () => ({ status: 0 }),
		});
		assert.equal(receipt.text, "【pi:peer-agent】 goal“未命名” failed · pi --session s");
	} finally {
		iso.cleanup();
	}
});

test("notify CLI e2e：--notify-on-done + pid 退出兜底（无 presence 的 -p/json 路径）⇒ 目标收到 exit 通知", async () => {
	const iso = makeIsolation();
	const proc = orphanLiveProc();
	const hub = await startFakeHub({ create: () => ({ status: 201, body: { id: "sess-cli", pid: proc.pid } }) });
	const mb = stubMailboxSend(iso.root);
	try {
		const env = {
			...iso.env,
			PI_HUB_URL: hub.url,
			PI_SESSION_SPAWN_MAILBOX_BIN: mb.bin,
			PI_SESSION_SPAWN_NOTIFY_POLL_MS: "20",
			PATH: process.env.PATH ?? "",
		};
		const cwd = makeCwd(iso.root);
		const bin = path.join(import.meta.dirname, "..", "bin", "pi-peer-agent.mjs");
		const child = spawnProcess(
			process.execPath,
			[bin, "--cwd", cwd, "--kickoff", longBrief("cli notify"), "--goal", "cli exit", "--notify-on-done", "--parent-session", "parent-cli", "--json"],
			{ env, cwd: iso.root },
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		const code = await new Promise((resolve) => child.on("close", resolve));
		assert.equal(code, 0, stderr);
		const result = JSON.parse(stdout.trim());
		assert.equal(result.ok, true);
		assert.equal(result.notify?.scheduled, true);
		assert.equal(result.notify?.targetSession, "parent-cli");

		// 无 UI 会话不写 presence：pid 死亡即按 exit 收尾并通知（fail-soft）。
		proc.kill();
		const record = await waitFor(() => {
			const r = readNotifyRecord("sess-cli", env);
			return r?.status === "sent" ? r : null;
		}, 5000, "cli exit notification");
		assert.equal(record.endReason, "exit");
		const calls = mb.read();
		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0].slice(0, 2), ["--session-id", "parent-cli"]);
		assert.equal(calls[0].at(-1), "【pi:peer-agent】 goal“cli exit” done · pi --session sess-cli");

		// 用法错：--notify-on-done 但无 --notify-session / --parent-session ⇒ exit 2。
		const bad = spawnProcess(
			process.execPath,
			[bin, "--cwd", cwd, "--kickoff", longBrief("missing target"), "--notify-on-done", "--json"],
			{ env, cwd: iso.root },
		);
		let badOut = "";
		let badErr = "";
		bad.stdout.on("data", (chunk) => (badOut += chunk));
		bad.stderr.on("data", (chunk) => (badErr += chunk));
		const badCode = await new Promise((resolve) => bad.on("close", resolve));
		assert.equal(badCode, 2, badErr);
		assert.equal(JSON.parse(badOut.trim()).reason, "invalid_input");
	} finally {
		proc.kill();
		await hub.close();
		iso.cleanup();
	}
});
