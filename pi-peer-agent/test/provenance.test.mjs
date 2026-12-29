// provenance（PLAN §2.2/§2.4）：v1 不注入子进程 env（hub 拉起的进程不接受调用方 env），
// 所以 source / depth / parent-goal / parent-session 只落审计与 ledger；`capability()` 如实报
// `envInjection:false`。depth 由服务自己算：`max(env 继承, 显式参数) + 1`。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { capability, spawn } from "../src/spawn-api.mjs";
import { listSpawned } from "pi-peer-agent/history";
import { ledgerFiles, longBrief, makeIsolation, readAudit } from "./helpers.mjs";

function makeCwd(root) {
	const dir = path.join(root, "project");
	fs.mkdirSync(dir, { recursive: true });
	return fs.realpathSync(dir);
}

/** 读那条 ledger 记录。 */
function readLedgerRecord(env, sessionId) {
	const file = path.join(env.PI_CODING_AGENT_DIR, "state", "session-spawn", "spawns", `${sessionId}.json`);
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

test("A10 provenance 落 ledger/audit：source/depth/parentGoal/parentSession", async () => {
	const iso = makeIsolation();
	try {
		const env = { ...iso.env, PI_SESSION_SPAWN_DEPTH: "1" };
		const cwd = makeCwd(iso.root);
		const captured = [];
		const transport = {
			id: "hub",
			probe: () => ({ available: true }),
			spawn(args) {
				captured.push(args);
				return { ok: true, sessionId: "prov-1", kickoff: "posted", dedupe: false };
			},
		};

		const result = await spawn(
			{
				cwd,
				kickoff: longBrief("provenance"),
				source: "handoff",
				goal: "接手 A 包",
				depth: 0,
				parentGoal: "上一棒的目标",
				parentSessionId: "parent-session-9",
				parentCwd: iso.root,
				allow: true,
			},
			{ env, transport, now: Date.parse("2026-12-13T10:00:00Z") },
		);
		assert.equal(result.ok, true);
		// env 继承 depth=1 ⇒ 服务算 2；显式 --depth=0 不覆盖它（取大者）。
		assert.equal(result.depth, 2);

		// v1 不准备子进程 env：传输层收到的参数里没有 childEnv。
		assert.equal(captured.length, 1);
		assert.equal("childEnv" in captured[0], false, "env 注入是 P2，v1 不调用 buildChildEnv");
		assert.equal(captured[0].from, undefined, "没显式给就不带 from");

		const ledger = readLedgerRecord(env, "prov-1");
		assert.equal(ledger.source, "handoff");
		assert.equal(ledger.depth, 2);
		assert.equal(ledger.parentGoal, "上一棒的目标");
		assert.equal(ledger.parentSession, "parent-session-9");
		const [history] = await listSpawned({ env, presence: [] });
		assert.equal(history.parentCwd, fs.realpathSync(iso.root));
		assert.equal(history.cwd, cwd);
		assert.equal(history.parentSession, ledger.parentSession);
		assert.equal(history.notify, null);
		assert.equal("parentCwd" in captured[0], false);
		assert.equal(ledger.goal, "接手 A 包");

		const audit = readAudit(env);
		assert.equal(audit.length, 1);
		assert.equal(audit[0].source, "handoff");
		assert.equal(audit[0].depth, 2);
		assert.equal(audit[0].parentGoal, "上一棒的目标");
		assert.equal(audit[0].parentSession, "parent-session-9");
		assert.deepEqual(ledgerFiles(env), ["prov-1.json"]);
	} finally {
		iso.cleanup();
	}
});

test("A10b depth：显式 --depth 与 env 取大者，真 spawn 才 +1", async () => {
	const iso = makeIsolation();
	try {
		const cwd = makeCwd(iso.root);
		const transport = {
			id: "hub",
			probe: () => ({ available: true }),
			spawn: () => ({ ok: true, sessionId: "prov-2", kickoff: "posted", dedupe: false }),
		};
		const explicit = await spawn(
			{ cwd, kickoff: longBrief("explicit depth"), source: "cli", depth: 1 },
			{ env: { ...iso.env }, transport },
		);
		assert.equal(explicit.depth, 2, "显式 1 + 1");

		const envWins = await spawn(
			{ cwd, kickoff: longBrief("env depth"), source: "cli", depth: 0 },
			{ env: { ...iso.env, PI_SESSION_SPAWN_DEPTH: "1" }, transport },
		);
		assert.equal(envWins.depth, 2, "env 继承 1 比显式 0 大");
	} finally {
		iso.cleanup();
	}
});

test("A10c capability 如实报 envInjection:false（不假绿）", async () => {
	const iso = makeIsolation();
	try {
		const env = { ...iso.env };
		const result = await capability({}, { env, fetchImpl: undefined, transport: { id: "hub", probe: () => ({ available: true }) } });
		assert.equal(result.available, true);
		assert.equal(result.envInjection, false);
		assert.equal(result.limits.minBriefChars, 40);
		assert.equal(result.limits.maxKickoffBytes, 32 * 1024);
		assert.deepEqual(
			result.transports.map((entry) => entry.id),
			["hub", "local"],
		);
		assert.equal(result.transports[1].available, false, "本地传输是 P2 占位");
		assert.equal(result.transports[1].reason, "not-implemented");
	} finally {
		iso.cleanup();
	}
});
