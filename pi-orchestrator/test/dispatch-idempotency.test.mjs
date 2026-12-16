import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { ownSource } from "../src/budget.mjs";
import {
	buildSubagentArgs,
	classifySpawnReason,
	mailboxSendArgv,
	sendViaMailbox,
	spawnPeerFromProvider,
} from "../src/dispatch.mjs";
import { listTasks, readTask } from "../src/ledger.mjs";
import { tickGoal } from "../src/ops.mjs";
import { makeIsolation, makeTmpCwd, seedGoal, taskInput } from "./helpers.mjs";

test("mailbox-send argv 形状：--session-id/--id/--from/--follow-up/--pin + 正文", () => {
	const argv = mailboxSendArgv({ sessionId: "sid-1", id: "g-20261215-aaaaaaaa-t01:a1", text: "hello" });
	assert.deepEqual(argv, [
		"--session-id",
		"sid-1",
		"--id",
		"g-20261215-aaaaaaaa-t01:a1",
		"--from",
		"pi-orchestrator",
		"--follow-up",
		"--pin",
		"hello",
	]);
	const r0 = sendViaMailbox({ sessionId: "sid", id: "k", text: "t" }, { env: {}, runCli: () => ({ code: 0, stdout: "sent file=x id=k", stderr: "" }) });
	assert.equal(r0.ok, true);
	const r3 = sendViaMailbox({ sessionId: "sid", id: "k", text: "t" }, { env: {}, runCli: () => ({ code: 3, stdout: "", stderr: "no recipient" }) });
	assert.equal(r3.ok, false);
	assert.equal(r3.reason, "no-recipient");
	const r3w = sendViaMailbox({ sessionId: "sid", id: "k", text: "t" }, { env: {}, runCli: () => ({ code: 3, stdout: "", stderr: "wrong-instance" }) });
	assert.equal(r3w.reason, "wrong-instance");
	const r4 = sendViaMailbox({ sessionId: "sid", id: "k", text: "t" }, { env: {}, runCli: () => ({ code: 4, stdout: "", stderr: "disk" }) });
	assert.equal(r4.reason, "mailbox-unavailable");
	const missing = sendViaMailbox({ sessionId: "sid", id: "k", text: "t" }, { env: {}, runCli: () => ({ code: -1, stdout: "", stderr: "", error: { code: "ENOENT" } }) });
	assert.equal(missing.reason, "mailbox-missing");
});

test("subagent 批量参数：一次 tasks[] 含全部任务、label=taskId、无 model 字段", async () => {
	const iso = makeIsolation();
	try {
		const { goal } = await seedGoal(iso, { tasks: [taskInput("t01"), taskInput("t02")] });
		const { listTasks } = await import("../src/ledger.mjs");
		const tasks = listTasks(goal.goalId, { env: iso.env }).map((t) => ({
			...t,
			dispatch: { attempt: 1, idempotencyKey: `${t.taskId}:a1`, deliverAs: "followUp", sentAt: null },
		}));
		const args = buildSubagentArgs({ tasks, goal });
		assert.equal(args.async, true);
		assert.equal(args.tasks.length, 2);
		assert.equal(args.tasks[0].label, tasks[0].taskId);
		assert.equal(args.tasks[0].agent, "worker");
		assert.match(args.tasks[0].task, /【pi:orch:task】/);
		assert.equal(JSON.stringify(args).includes("model"), false, "不得传 model 字段");
		assert.equal("agent" in args, false, "批量时不得带顶层 agent/task");
		assert.equal("task" in args, false);
	} finally {
		iso.cleanup();
	}
});

test("spawnPeerFromProvider：provider 优先、无 provider 退 CLI（单行 JSON）、错误分类表", async () => {
	const iso = makeIsolation();
	try {
		const cwd = makeTmpCwd(iso);
		const provider = {
			version: 1,
			async spawn(input) {
				assert.equal(input.source, "tool", "无 spawn ledger ⇒ ownSource 回落 tool");
				assert.equal(input.reuseLive, undefined);
				return { ok: true, sessionId: "sess-1", pid: 4321 };
			},
		};
		const viaProvider = await spawnPeerFromProvider(
			{ cwd, kickoff: "x".repeat(60), goal: "g", source: ownSource({ sessionId: "sess-no-ledger", env: iso.env }) },
			{ provider, env: iso.env },
		);
		assert.equal(viaProvider.ok, true);
		assert.equal(viaProvider.sessionId, "sess-1");
		assert.equal(viaProvider.source, "provider");

		const rejected = await spawnPeerFromProvider(
			{ cwd, kickoff: "x".repeat(60), goal: "g", source: "tool" },
			{ provider: { version: 1, async spawn() { return { ok: false, reason: "too_many_live", message: "full" }; } }, env: iso.env },
		);
		assert.equal(rejected.ok, false);
		assert.equal(rejected.reason, "too_many_live");

		const mismatch = await spawnPeerFromProvider(
			{ cwd, kickoff: "x".repeat(60), goal: "g", source: "tool" },
			{ provider: { version: 2, async spawn() { throw new Error("must not be called"); } }, env: iso.env },
		);
		assert.equal(mismatch.ok, false);
		assert.equal(mismatch.reason, "version-mismatch:2:1", "版本失配必须显式报出，不静默退 CLI");
		assert.equal(mismatch.source, "provider");

		const cli = await spawnPeerFromProvider(
			{ cwd, kickoff: "x".repeat(60), goal: "g", source: "tool", parentSessionId: "p1" },
			{
				provider: null,
				env: iso.env,
				runCli: (bin, argv) => {
					assert.equal(bin, "pi-peer-agent");
					assert.ok(argv.includes("--kickoff-file"));
					return { code: 0, stdout: `${JSON.stringify({ ok: true, sessionId: "sess-cli", pid: 99 })}\n`, stderr: "" };
				},
			},
		);
		assert.equal(cli.ok, true);
		assert.equal(cli.source, "cli");
		assert.equal(cli.sessionId, "sess-cli");

		const map = [
			["too_many_live", true, "budget:hub_live"],
			["quota", false, "budget:peer_hour"],
			["too_many_peer", false, "budget:peer_cwd"],
			["depth_exceeded", false, null],
			["cwd_not_allowed", false, null],
		];
		for (const [reason, retryable, queueReason] of map) {
			const c = classifySpawnReason(reason);
			assert.equal(c.retryable, retryable, reason);
			assert.equal(c.queueReason, queueReason, reason);
		}
	} finally {
		iso.cleanup();
	}
});

test("orch_tick 派发：subagent 一次批量 executeTool 调用，回填 runId", async () => {
	const iso = makeIsolation();
	try {
		const { goal } = await seedGoal(iso, { tasks: [taskInput("t01"), taskInput("t02")] });
		const calls = [];
		const executeTool = async (name, args) => {
			calls.push({ name, args });
			return { isError: false, result: { content: [{ type: "text", text: "started" }], details: { runs: [{ runId: "r-1" }, { runId: "r-2" }] } } };
		};
		const r = await tickGoal({ goalId: goal.goalId, env: iso.env, now: Date.now(), actorSessionId: "orch", dispatch: true, executeTool });
		assert.equal(r.ok, true);
		assert.equal(calls.length, 1, "必须合并为一次 subagent 调用（阴性对照：逐个派发会多次调用）");
		assert.equal(calls[0].name, "subagent");
		assert.equal(calls[0].args.tasks.length, 2);
		const tasks = listTasks(goal.goalId, { env: iso.env });
		assert.ok(tasks.every((t) => t.state === "delivered"));
		assert.deepEqual(tasks.map((t) => t.dispatch.runId).sort(), ["r-1", "r-2"]);
		assert.ok(tasks.every((t) => t.dispatch.idempotencyKey.endsWith(":a1")));
	} finally {
		iso.cleanup();
	}
});

test("orch_tick 派发：peer spawn 背压失败保持 queued + 正确 queueReason", async () => {
	const iso = makeIsolation();
	try {
		const other = makeTmpCwd(iso, "other-repo");
		const { goal } = await seedGoal(iso, { tasks: [taskInput("t01", { kind: "peer", cwd: other })] });
		const provider = { version: 1, async spawn() { return { ok: false, reason: "too_many_live", message: "full" }; } };
		const r = await tickGoal({ goalId: goal.goalId, env: iso.env, now: Date.now(), actorSessionId: "orch", dispatch: true, executeTool: async () => ({ isError: false }), provider });
		assert.equal(r.ok, true);
		const t = listTasks(goal.goalId, { env: iso.env })[0];
		assert.equal(t.state, "queued");
		assert.equal(t.queueReason, "budget:hub_live");
		assert.equal(t.lastError.class, "spawn");
	} finally {
		iso.cleanup();
	}
});
