// A7 复用（PLAN §3-4 / §7 A7）：`reuseLive:true` 且该 cwd 有活会话 ⇒ 不建会话，
// 把 brief **原文**经 `mailbox-send` 投给该会话（mailbox 根的唯一写者是 pi-mailbox），
// 返回 reused:true, kickoff:"delivered"。
//
// 本文件用 stub `mailbox-send`（`PI_SESSION_SPAWN_MAILBOX_BIN`）断言 argv，不写真实 inbox。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { spawn } from "../src/spawn-api.mjs";
import { longBrief, makeIsolation, readAudit, startFakeHub } from "./helpers.mjs";

/** 在隔离根里放一个 stub `mailbox-send`：把 argv 逐行写进 calls.txt，退出码由 STUB_RC 控制。 */
function stubMailboxSend(root) {
	const bin = path.join(root, "stub-mailbox-send");
	const calls = path.join(root, "mailbox-calls.txt");
	fs.writeFileSync(
		bin,
		`#!/usr/bin/env bash\nexit="\${STUB_RC:-0}"\nprintf '%s\\n' "$@" >> ${JSON.stringify(calls)}\nprintf '===\\n' >> ${JSON.stringify(calls)}\nexit "$exit"\n`,
		{ mode: 0o755 },
	);
	return { bin, calls };
}

function readCalls(file) {
	try {
		return fs
			.readFileSync(file, "utf8")
			.split("===\n")
			.map((chunk) => chunk.trim())
			.filter(Boolean)
			.map((chunk) => chunk.split("\n"));
	} catch {
		return [];
	}
}

test("A7 reuseLive：经 mailbox-send 投给活会话，不发建会话请求", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	const stub = stubMailboxSend(iso.root);
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url, PI_SESSION_SPAWN_MAILBOX_BIN: stub.bin };
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const now = Date.parse("2026-12-13T10:00:00Z");
		const presence = [
			{
				pid: 987654,
				cwd,
				heartbeatAt: new Date(now).toISOString(),
				busy: false,
				sessionId: "live-peer-1",
			},
		];

		const brief = longBrief("take this over");
		const result = await spawn(
			{ cwd, kickoff: brief, source: "cli", goal: "reuse it", reuseLive: true },
			{ env, now, presence },
		);
		assert.equal(result.ok, true);
		assert.equal(result.reused, true);
		assert.equal(result.kickoff, "delivered");
		assert.equal(result.sessionId, "live-peer-1");
		assert.equal(result.pid, 987654);
		assert.equal(hub.requests.length, 0, "复用路径连探活都不该发");

		const calls = readCalls(stub.calls);
		assert.equal(calls.length, 1, "mailbox-send 只该被调一次");
		assert.deepEqual(calls[0].slice(0, 2), ["--pid", "987654"]);
		assert.ok(calls[0].includes("--from"));
		assert.equal(calls[0].at(-1), brief, "复用投递也是原文，不加本地标签");
		assert.equal(readAudit(env)[0].reused, true);

		// busy 的会话不是复用目标：没有可复用的 ⇒ 走正常建会话路径。
		const busy = await spawn(
			{ cwd, kickoff: longBrief("another"), source: "cli", reuseLive: true },
			{ env, now, presence: [{ ...presence[0], busy: true }] },
		);
		assert.equal(busy.ok, true);
		assert.equal(busy.reused, false);
		assert.ok(hub.requests.length > 0);
		assert.equal(readCalls(stub.calls).length, 1, "建会话路径不该再调 mailbox-send");
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A7 阴性控制：mailbox-send 缺失 ⇒ mailbox_missing，不建会话、不写 audit", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url, PI_SESSION_SPAWN_MAILBOX_BIN: path.join(iso.root, "nope") };
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const now = Date.parse("2026-12-13T10:00:00Z");
		const presence = [{ pid: 987655, cwd, heartbeatAt: new Date(now).toISOString(), busy: false, sessionId: "peer-x" }];
		const result = await spawn(
			{ cwd, kickoff: longBrief("nobody to deliver"), source: "cli", reuseLive: true },
			{ env, now, presence },
		);
		assert.equal(result.ok, false);
		assert.equal(result.reason, "mailbox_missing");
		assert.equal(hub.requests.length, 0, "复用失败不许退化成新建会话");
		assert.deepEqual(readAudit(env), [], "失败路径零写盘（不含 audit）");
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A7 阴性控制：mailbox-send 非 0 ⇒ mailbox_failed，不建会话", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	const stub = stubMailboxSend(iso.root);
	try {
		const env = {
			...iso.env,
			PI_HUB_URL: hub.url,
			PI_SESSION_SPAWN_MAILBOX_BIN: stub.bin,
			STUB_RC: "3",
		};
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const now = Date.parse("2026-12-13T10:00:00Z");
		const presence = [{ pid: 987656, cwd, heartbeatAt: new Date(now).toISOString(), busy: false, sessionId: "peer-y" }];
		const result = await spawn(
			{ cwd, kickoff: longBrief("delivery refused"), source: "cli", reuseLive: true },
			{ env, now, presence },
		);
		assert.equal(result.ok, false);
		assert.equal(result.reason, "mailbox_failed");
		assert.equal(hub.requests.length, 0);
		assert.deepEqual(readAudit(env), []);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});
