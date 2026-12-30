// C2 离线排队：mailbox-send --queue-if-offline → pending/<sessionId>/<id>.json →
// session_start/tick 原子认领到 inbox/<pid>/ → 按 id+sessionId 去重不双投；GC 7 天。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { collectPendingGarbage } from "../src/delivery/pending.ts";

const BIN = new URL("../bin/mailbox-send", import.meta.url).pathname;

function tempEnv(prefix = "pi-mailbox-offline-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	const auto = path.join(dir, "auto");
	// waiting 根（autoRoot）也指到临时目录：排队写 waiting / drain-GC 撤 waiting 都不碰生产状态。
	const env = { ...process.env, HOME: dir, PI_MAILBOX_DIR: path.join(dir, "mailbox"), PI_AUTO_AGENT_STATE: auto };
	return { dir, env, root: env.PI_MAILBOX_DIR, auto, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function send(env, args) {
	return spawnSync(process.execPath, [BIN, ...args], { env, encoding: "utf8", timeout: 15_000 });
}

test("-n / --dry-run + --queue-if-offline：离线只预览，不落 pending 或 waiting", () => {
	const g = tempEnv();
	try {
		for (const flag of ["-n", "--dry-run"]) {
			const r = send(g.env, [flag, "--session-id", "sid-off", "--id", "msg-1", "--queue-if-offline", "offline preview"]);
			assert.equal(r.status, 0, r.stderr);
			assert.equal(fs.existsSync(g.root), false, "dry-run must not create pending");
			assert.equal(fs.existsSync(g.auto), false, "dry-run must not create waiting");
			assert.match(r.stdout, /^\[dry-run\].*session=sid-off/);
		}
	} finally {
		g.cleanup();
	}
});

test("--queue-if-offline：仅 --session-id；离线落 pending/<sessionId>/<id>.json 并打 queued 回执", () => {
	const g = tempEnv();
	try {
		const usage = send(g.env, ["--queue-if-offline", "hello"]);
		assert.equal(usage.status, 2, "缺 --session-id 是用法错");
		assert.match(usage.stderr, /--queue-if-offline/);

		const r = send(g.env, ["--session-id", "sid-off", "--from", "taskboard", "--id", "msg-1", "--follow-up", "--queue-if-offline", "hello offline"]);
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /queued id=msg-1 session=sid-off/);
		const file = path.join(g.root, "pending", "sid-off", "msg-1.json");
		assert.equal(fs.existsSync(file), true);
		const msg = JSON.parse(fs.readFileSync(file, "utf8"));
		assert.equal(msg.text, "hello offline");
		assert.equal(msg.from, "taskboard");
		assert.equal(msg.id, "msg-1");
		assert.equal(msg.toSessionId, "sid-off");
		assert.equal(msg.deliverAs, "followUp");

		// 同 id 重投：同路径覆盖，不产生第二份
		send(g.env, ["--session-id", "sid-off", "--from", "taskboard", "--id", "msg-1", "--queue-if-offline", "hello offline"]);
		assert.deepEqual(fs.readdirSync(path.join(g.root, "pending", "sid-off")), ["msg-1.json"]);
	} finally {
		g.cleanup();
	}
});

test("session_start 认领 pending → inbox → 注入一次；重复 id 与重放不双投", async () => {
	const g = tempEnv();
	const saved = {
		PI_MAILBOX_DIR: process.env.PI_MAILBOX_DIR,
		HOME: process.env.HOME,
		PI_AUTO_AGENT_STATE: process.env.PI_AUTO_AGENT_STATE,
		PI_MAILBOX_STARTUP_PENDING_GRACE_MS: process.env.PI_MAILBOX_STARTUP_PENDING_GRACE_MS,
	};
	process.env.PI_MAILBOX_DIR = g.root;
	process.env.HOME = g.dir;
	process.env.PI_AUTO_AGENT_STATE = g.auto;
	// 本用例验证同步认领/去重语义：把冷启动宽限置 0（默认宽限的延后行为由下一条用例覆盖）。
	process.env.PI_MAILBOX_STARTUP_PENDING_GRACE_MS = "0";
	try {
		const q = send(g.env, ["--session-id", "sid-off", "--from", "taskboard", "--id", "msg-1", "--queue-if-offline", "offline hello"]);
		assert.equal(q.status, 0, q.stderr);
		const mod = await import(`../index.ts?offline=${Math.random()}`);
		const handlers = {};
		const sent = [];
		const pi = {
			on: (event, cb) => ((handlers[event] = cb), undefined),
			registerCommand: () => undefined,
			sendUserMessage: (text) => sent.push(text),
		};
		mod.default(pi);
		const ctx = {
			mode: "tui",
			hasUI: true,
			cwd: g.dir,
			sessionManager: { getSessionId: () => "sid-off", getSessionFile: () => path.join(g.dir, "s.jsonl"), getCwd: () => g.dir },
			ui: { notify: () => undefined },
		};
		await handlers.session_start({ reason: "startup" }, ctx);
		assert.equal(sent.length, 1);
		assert.match(String(sent[0]), /offline hello/);
		assert.deepEqual(fs.readdirSync(path.join(g.root, "pending", "sid-off")), [], "认领成功后 pending 清空");

		// 重复排队同一 id：已投 id 命中 ⇒ 扣下不双投
		send(g.env, ["--session-id", "sid-off", "--from", "taskboard", "--id", "msg-1", "--queue-if-offline", "offline hello"]);
		await handlers.session_start({ reason: "startup" }, ctx);
		assert.equal(sent.length, 1, "同一 id 重复排队/重放只注入一次");
		assert.deepEqual(fs.readdirSync(path.join(g.root, "pending", "sid-off")), []);
	} finally {
		if (saved.PI_MAILBOX_DIR === undefined) delete process.env.PI_MAILBOX_DIR;
		else process.env.PI_MAILBOX_DIR = saved.PI_MAILBOX_DIR;
		if (saved.HOME === undefined) delete process.env.HOME;
		else process.env.HOME = saved.HOME;
		if (saved.PI_AUTO_AGENT_STATE === undefined) delete process.env.PI_AUTO_AGENT_STATE;
		else process.env.PI_AUTO_AGENT_STATE = saved.PI_AUTO_AGENT_STATE;
		if (saved.PI_MAILBOX_STARTUP_PENDING_GRACE_MS === undefined) delete process.env.PI_MAILBOX_STARTUP_PENDING_GRACE_MS;
		else process.env.PI_MAILBOX_STARTUP_PENDING_GRACE_MS = saved.PI_MAILBOX_STARTUP_PENDING_GRACE_MS;
		g.cleanup();
	}
});

test("pending GC：超过 7 天的 pending 文件/空目录被清理；新鲜件保留", () => {
	const g = tempEnv();
	const savedAuto = process.env.PI_AUTO_AGENT_STATE;
	process.env.PI_AUTO_AGENT_STATE = g.auto;
	try {
		const dir = path.join(g.root, "pending", "sid-old");
		fs.mkdirSync(dir, { recursive: true });
		const oldFile = path.join(dir, "old.json");
		const freshFile = path.join(dir, "fresh.json");
		fs.writeFileSync(oldFile, JSON.stringify({ id: "old", text: "x", from: "t", ts: new Date().toISOString() }));
		fs.writeFileSync(freshFile, JSON.stringify({ id: "fresh", text: "y", from: "t", ts: new Date().toISOString() }));
		const now = Date.now();
		const eightDaysAgo = new Date(now - 8 * 86_400_000);
		fs.utimesSync(oldFile, eightDaysAgo, eightDaysAgo);
		const r = collectPendingGarbage(g.root, now);
		assert.equal(r.removedFiles, 1);
		assert.equal(fs.existsSync(oldFile), false);
		assert.equal(fs.existsSync(freshFile), true, "7 天内的 pending 保留");
	} finally {
		if (savedAuto === undefined) delete process.env.PI_AUTO_AGENT_STATE;
		else process.env.PI_AUTO_AGENT_STATE = savedAuto;
		g.cleanup();
	}
});


test("session_start 冷启动宽限：pending 不立刻注入（不抢用户 kickoff），宽限到点后认领并投递一次", async () => {
	const g = tempEnv();
	const saved = {
		PI_MAILBOX_DIR: process.env.PI_MAILBOX_DIR,
		HOME: process.env.HOME,
		PI_AUTO_AGENT_STATE: process.env.PI_AUTO_AGENT_STATE,
		PI_MAILBOX_STARTUP_PENDING_GRACE_MS: process.env.PI_MAILBOX_STARTUP_PENDING_GRACE_MS,
	};
	process.env.PI_MAILBOX_DIR = g.root;
	process.env.HOME = g.dir;
	process.env.PI_AUTO_AGENT_STATE = g.auto;
	process.env.PI_MAILBOX_STARTUP_PENDING_GRACE_MS = "60";
	try {
		const q = send(g.env, ["--session-id", "sid-grace", "--from", "taskboard", "--id", "msg-g1", "--queue-if-offline", "delayed hello"]);
		assert.equal(q.status, 0, q.stderr);
		const mod = await import(`../index.ts?grace=${Math.random()}`);
		const handlers = {};
		const sent = [];
		const pi = {
			on: (event, cb) => ((handlers[event] = cb), undefined),
			registerCommand: () => undefined,
			sendUserMessage: (text) => sent.push(text),
		};
		mod.default(pi);
		const ctx = {
			mode: "tui",
			hasUI: true,
			cwd: g.dir,
			sessionManager: { getSessionId: () => "sid-grace", getSessionFile: () => path.join(g.dir, "s.jsonl"), getCwd: () => g.dir },
			ui: { notify: () => undefined },
		};
		await handlers.session_start({ reason: "startup" }, ctx);
		assert.equal(sent.length, 0, "session_start 不得立刻注入离线 pending");
		assert.deepEqual(fs.readdirSync(path.join(g.root, "pending", "sid-grace")), ["msg-g1.json"], "宽限内 pending 仍在盘上等");
		const deadline = Date.now() + 2000;
		while (sent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
		assert.equal(sent.length, 1, "宽限到点后应投递一次");
		assert.match(String(sent[0]), /delayed hello/);
		assert.deepEqual(fs.readdirSync(path.join(g.root, "pending", "sid-grace")), [], "到点认领后 pending 清空");
	} finally {
		if (saved.PI_MAILBOX_DIR === undefined) delete process.env.PI_MAILBOX_DIR;
		else process.env.PI_MAILBOX_DIR = saved.PI_MAILBOX_DIR;
		if (saved.HOME === undefined) delete process.env.HOME;
		else process.env.HOME = saved.HOME;
		if (saved.PI_AUTO_AGENT_STATE === undefined) delete process.env.PI_AUTO_AGENT_STATE;
		else process.env.PI_AUTO_AGENT_STATE = saved.PI_AUTO_AGENT_STATE;
		if (saved.PI_MAILBOX_STARTUP_PENDING_GRACE_MS === undefined) delete process.env.PI_MAILBOX_STARTUP_PENDING_GRACE_MS;
		else process.env.PI_MAILBOX_STARTUP_PENDING_GRACE_MS = saved.PI_MAILBOX_STARTUP_PENDING_GRACE_MS;
		g.cleanup();
	}
});
