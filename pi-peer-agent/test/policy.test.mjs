// 判定链的阴性/配额/白名单用例（PLAN §7 A3 / A4 / A5 / A8）：
// 全部走真实 `spawn()`，用**假 hub 的请求计数**证明「被挡下的路径连传输都没碰」。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { parseAllowDocument, exitCodeForReason } from "../src/policy.mjs";
import { spawn } from "../src/spawn-api.mjs";
import { ledgerFiles, longBrief, makeIsolation, startFakeHub } from "./helpers.mjs";

function makeCwd(root) {
	const dir = path.join(root, "project");
	fs.mkdirSync(dir, { recursive: true });
	return fs.realpathSync(dir);
}

function writeAllow(env, doc) {
	const file = path.join(env.PI_AUTO_AGENT_STATE, "takeover", "allow.json");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, typeof doc === "string" ? doc : JSON.stringify(doc));
	return file;
}

function writeLedgerRecord(env, record) {
	const dir = path.join(env.PI_CODING_AGENT_DIR, "state", "session-spawn", "spawns");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, `${record.sessionId}.json`), JSON.stringify(record));
}

test("A3 cwd_missing：不存在目录被拒且假 hub 零请求", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const result = await spawn({ cwd: path.join(iso.root, "does-not-exist"), kickoff: longBrief(), source: "cli" }, { env });
		assert.equal(result.ok, false);
		assert.equal(result.reason, "cwd_missing");
		assert.equal(hub.requests.length, 0);
		assert.deepEqual(ledgerFiles(env), []);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A4 无值守来源 fail-closed：缺 allow.json ⇒ cwd_not_allowed，enabled:true 后放行", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);

		const denied = await spawn({ cwd, kickoff: longBrief("auto work"), source: "auto" }, { env });
		assert.equal(denied.ok, false);
		assert.equal(denied.reason, "cwd_not_allowed");
		assert.equal(hub.requests.length, 0);

		// 坏 JSON 也是闭的（fail-closed，不许「读坏了当全开」）。
		writeAllow(env, "{ not json");
		const broken = await spawn({ cwd, kickoff: longBrief("auto work"), source: "auto" }, { env });
		assert.equal(broken.reason, "cwd_not_allowed");

		writeAllow(env, { version: 1, defaultEnabled: false, workspaces: [{ path: cwd, enabled: true }] });
		const allowed = await spawn({ cwd, kickoff: longBrief("auto work"), source: "auto" }, { env });
		assert.equal(allowed.ok, true);
		assert.equal(allowed.sessionId, "sess-1");
		assert.ok(hub.requests.length > 0);

		// tool/cli 不走白名单（PLAN §3-2）：同一个目录、没有 allow.json 也要放行。
		fs.rmSync(path.join(env.PI_AUTO_AGENT_STATE, "takeover", "allow.json"));
		const cliBefore = hub.requests.length;
		const tool = await spawn({ cwd, kickoff: longBrief("interactive work"), source: "cli" }, { env });
		assert.equal(tool.ok, true);
		assert.ok(hub.requests.length > cliBefore);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A5 depth 超限：depth_exceeded 且不传给任何进程", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url, PI_SESSION_SPAWN_DEPTH: "5", PI_SPAWN_MAX_DEPTH: "2" };
		const cwd = makeCwd(iso.root);
		const result = await spawn({ cwd, kickoff: longBrief("too deep"), source: "cli" }, { env });
		assert.equal(result.ok, false);
		assert.equal(result.reason, "depth_exceeded");
		assert.equal(hub.requests.length, 0, "depth 闸必须在传输之前");
		assert.deepEqual(ledgerFiles(env), []);
		// 环境没有被本进程改坏（服务只读 env，不写回）。
		assert.equal(env.PI_SESSION_SPAWN_DEPTH, "5");
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A8 配额：同 cwd 活 peer 达上限 ⇒ too_many_peer；小时配额 ⇒ quota", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url, PI_SPAWN_MAX_PEERS_PER_CWD: "2", PI_SPAWN_MAX_PER_HOUR: "4" };
		const cwd = makeCwd(iso.root);
		const now = Date.parse("2026-12-13T10:00:00Z");

		const presence = [
			{ pid: 101, cwd, heartbeatAt: new Date(now).toISOString(), busy: true, sessionId: "p1" },
			{ pid: 102, cwd, heartbeatAt: new Date(now).toISOString(), busy: true, sessionId: "p2" },
		];
		const peers = await spawn({ cwd, kickoff: longBrief("one more"), source: "cli" }, { env, now, presence });
		assert.equal(peers.ok, false);
		assert.equal(peers.reason, "too_many_peer");
		assert.equal(hub.requests.length, 0);

		// 小时配额：ledger 里已有 4 条本小时的建会话记录。
		for (let i = 0; i < 4; i += 1) {
			writeLedgerRecord(env, { sessionId: `old-${i}`, cwd, dedupeKey: `other-${i}`, at: now - 1000, reused: false });
		}
		const quota = await spawn({ cwd, kickoff: longBrief("one more"), source: "cli" }, { env, now, presence: [] });
		assert.equal(quota.ok, false);
		assert.equal(quota.reason, "quota");
		assert.equal(hub.requests.length, 0);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("parseAllowDocument fail-closed 对拍 + 退出码映射", () => {
	const badDocs = [
		null,
		[],
		{ version: 2, defaultEnabled: true, workspaces: [] },
		{ version: 1, defaultEnabled: "yes" },
		{ version: 1, defaultEnabled: false, workspaces: {} },
		{ version: 1, defaultEnabled: false, workspaces: [{ path: "" }] },
		{ version: 1, defaultEnabled: false, workspaces: [{ path: "/x", enabled: "yes" }] },
	];
	for (const bad of badDocs) {
		const parsed = parseAllowDocument(bad);
		assert.equal(parsed.defaultEnabled, false, JSON.stringify(bad));
		assert.deepEqual(parsed.workspaces, {});
		assert.ok(parsed.problem);
	}
	const good = parseAllowDocument({ version: 1, defaultEnabled: true, workspaces: [{ path: "/x", enabled: false }] });
	assert.equal(good.defaultEnabled, true);
	assert.deepEqual(good.workspaces, { "/x": false });
	assert.equal(good.problem, undefined);
	// workspaces 缺省 = 空表（合法），不是坏文件。
	assert.deepEqual(parseAllowDocument({ version: 1, defaultEnabled: false }), { defaultEnabled: false, workspaces: {} });

	assert.equal(exitCodeForReason("invalid_input"), 2);
	assert.equal(exitCodeForReason("cwd_not_allowed"), 3);
	assert.equal(exitCodeForReason("dedupe"), 3);
	assert.equal(exitCodeForReason("hub_unreachable"), 4);
	assert.equal(exitCodeForReason("hub_too_old"), 4);
});
