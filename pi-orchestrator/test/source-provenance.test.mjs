// A-lite：编排者按自身 sessionId 从 peer-agent 已写的 spawn ledger 反查 source，env 兜底，
// 再贯穿三处 spawn 调用；不新增 UNATTENDED_SOURCES 来源词。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { spawn as peerSpawn } from "../../pi-peer-agent/src/spawn-api.mjs";
import { ownSource } from "../src/budget.mjs";
import { classifySpawnReason, spawnPeerFromProvider } from "../src/dispatch.mjs";
import { listTasks } from "../src/ledger.mjs";
import { tickGoal } from "../src/ops.mjs";
import { makeIsolation, makeTmpCwd, seedGoal, taskInput } from "./helpers.mjs";

function writeSpawnLedger(iso, sessionId, record) {
	const dir = path.join(iso.root, "agent", "state", "session-spawn", "spawns");
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${sessionId}.json`);
	fs.writeFileSync(file, typeof record === "string" ? record : JSON.stringify(record), "utf8");
	return file;
}

test("ownSource：ledger 缺失/坏 JSON/未知值回落 env 或 tool；只读不抛", () => {
	const iso = makeIsolation();
	try {
		const env = iso.env;
		// 无 ledger 且无 env ⇒ tool
		assert.equal(ownSource({ sessionId: "missing", env }), "tool");
		// no-ledger + env 兜底
		assert.equal(ownSource({ sessionId: "missing", env: { ...env, PI_SESSION_SPAWN_SOURCE: "mailbox" } }), "mailbox");
		// 坏 JSON ⇒ env 兜底
		writeSpawnLedger(iso, "broken", "{ not json");
		assert.equal(ownSource({ sessionId: "broken", env }), "tool");
		assert.equal(ownSource({ sessionId: "broken", env: { ...env, PI_SESSION_SPAWN_SOURCE: "cli" } }), "cli");
		// 未知 source（阴性控制：不得把未登记值原样透传）
		writeSpawnLedger(iso, "unknown", { sessionId: "unknown", source: "orchestrator" });
		assert.equal(ownSource({ sessionId: "unknown", env }), "tool");
		assert.equal(ownSource({ sessionId: "unknown", env: { ...env, PI_SESSION_SPAWN_SOURCE: "bogus" } }), "tool");
		// ledger 胜过 env
		writeSpawnLedger(iso, "auto-sid", { sessionId: "auto-sid", source: "auto" });
		assert.equal(ownSource({ sessionId: "auto-sid", env: { ...env, PI_SESSION_SPAWN_SOURCE: "cli" } }), "auto");
		// 空参不抛（默认 env = process.env，不读真实 ledger 时仍返回合法来源串）
		assert.equal(ownSource({}), "tool");
		assert.ok(["tool", "cli", "mailbox", "auto", "handoff"].includes(ownSource()));
	} finally {
		iso.cleanup();
	}
});

test("orch_tick 派发继承 ledger source：source:\"auto\" 传到 provider，CLI 收到 --source", async () => {
	const iso = makeIsolation();
	try {
		const other = makeTmpCwd(iso, "other-repo");
		const { goal } = await seedGoal(iso, { tasks: [taskInput("t01", { kind: "peer", cwd: other })] });
		writeSpawnLedger(iso, "orch-auto", { sessionId: "orch-auto", source: "auto" });
		const seen = [];
		const provider = {
			version: 1,
			async spawn(input) {
				seen.push(input);
				return { ok: true, sessionId: "sess-auto", pid: 777 };
			},
		};
		const r = await tickGoal({
			goalId: goal.goalId,
			env: iso.env,
			now: Date.now(),
			actorSessionId: "orch-auto",
			dispatch: true,
			executeTool: async () => ({ isError: false }),
			provider,
		});
		assert.equal(r.ok, true);
		assert.equal(seen.length, 1);
		assert.equal(seen[0].source, "auto", "ledger source:\"auto\" 必须贯穿到 provider");
		assert.equal(listTasks(goal.goalId, { env: iso.env })[0].state, "delivered");

		// CLI 分支：同一条 ownSource 解析结果进入 --source
		writeSpawnLedger(iso, "orch-handoff", { sessionId: "orch-handoff", source: "handoff" });
		let cliArgv;
		const cli = await spawnPeerFromProvider(
			{
				cwd: other,
				kickoff: "x".repeat(60),
				goal: "g",
				source: ownSource({ sessionId: "orch-handoff", env: iso.env }),
			},
			{
				provider: null,
				env: iso.env,
				runCli: (_bin, argv) => {
					cliArgv = argv;
					return { code: 0, stdout: `${JSON.stringify({ ok: true, sessionId: "sess-cli", pid: 1 })}\n`, stderr: "" };
				},
			},
		);
		assert.equal(cli.ok, true);
		assert.equal(cliArgv[cliArgv.indexOf("--source") + 1], "handoff", "CLI 必须收到继承后的 source");
	} finally {
		iso.cleanup();
	}
});

test("source 必填：spawnPeerFromProvider 漏传不再静默落 tool", async () => {
	const iso = makeIsolation();
	try {
		const cwd = makeTmpCwd(iso);
		const r = await spawnPeerFromProvider(
			{ cwd, kickoff: "x".repeat(60), goal: "g" },
			{ provider: { version: 1, async spawn() { throw new Error("must not be called"); } }, env: iso.env },
		);
		assert.equal(r.ok, false);
		assert.equal(r.reason, "invalid_input");
		assert.equal(r.retryable, false);
	} finally {
		iso.cleanup();
	}
});

test("行为对拍：无 allow.json 且 source:\"auto\" ⇒ peer-agent cwd_not_allowed，orchestrator 归类不可重试", async () => {
	const iso = makeIsolation();
	try {
		const other = makeTmpCwd(iso, "other-repo");
		const transport = {
			id: "hub",
			probe: () => ({ available: true }),
			spawn: () => {
				throw new Error("transport must not be called");
			},
		};
		const peerResult = await peerSpawn(
			{ cwd: other, kickoff: "auto task ".repeat(10), source: "auto" },
			{ env: iso.env, transport },
		);
		assert.equal(peerResult.ok, false);
		assert.equal(peerResult.reason, "cwd_not_allowed");
		assert.equal(peerResult.retryable, false);
		assert.equal(classifySpawnReason(peerResult.reason, peerResult.retryable).retryable, false);
		assert.equal(classifySpawnReason(peerResult.reason, peerResult.retryable).queueReason, null);

		// 同一条 peer-agent 结果经 orchestrator 派发链 ⇒ 任务 failed 且不可重试
		writeSpawnLedger(iso, "orch-auto-deny", { sessionId: "orch-auto-deny", source: "auto" });
		const { goal } = await seedGoal(iso, { tasks: [taskInput("t01", { kind: "peer", cwd: other })] });
		const seen = [];
		const provider = {
			version: 1,
			async spawn(input) {
				seen.push(input);
				return peerResult;
			},
		};
		const r = await tickGoal({
			goalId: goal.goalId,
			env: iso.env,
			now: Date.now(),
			actorSessionId: "orch-auto-deny",
			dispatch: true,
			executeTool: async () => ({ isError: false }),
			provider,
		});
		assert.equal(r.ok, true);
		assert.equal(seen[0].source, "auto");
		const t = listTasks(goal.goalId, { env: iso.env })[0];
		assert.equal(t.state, "failed");
		assert.equal(t.lastError.retryable, false);
		assert.equal(t.lastError.reason, "cwd_not_allowed");
		assert.equal(t.queueReason ?? null, null);
	} finally {
		iso.cleanup();
	}
});
