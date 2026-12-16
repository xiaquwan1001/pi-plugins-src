import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { livePeersInCwd, pickDispatchable, readPresence, slot } from "../src/budget.mjs";
import { makeIsolation } from "./helpers.mjs";

function mkTask(over = {}) {
	return {
		taskId: over.taskId ?? "g-20261215-aaaaaaaa-t01",
		goalId: "g-20261215-aaaaaaaa",
		kind: "subagent",
		role: "worker",
		state: "queued",
		priority: 5,
		queueReason: null,
		spec: { writeScope: [] },
		target: { cwd: "/repo" },
		dispatch: null,
		timestamps: { queuedAt: "2026-12-15T00:00:00.000Z" },
		...over,
	};
}

const goal = { goalId: "g-20261215-aaaaaaaa", main: { cwd: "/repo" }, budget: { maxParallel: 4 } };
const facts = {
	hub: { maxLive: 6, liveSessions: 2, maxLiveSource: "env", liveSource: "hub-status", available: 4 },
	peer: { spawnsLastHour: 1, maxPerHour: 4, maxPeersPerCwd: 2, maxDepth: 2 },
};

test("slot 公式：hub/peerCwd/peerHour/subagent/goalParallel 逐资源独立", () => {
	const tasks = [
		mkTask({ taskId: "g-20261215-aaaaaaaa-t01", kind: "subagent", state: "delivered" }),
		mkTask({ taskId: "g-20261215-aaaaaaaa-t02", kind: "subagent", state: "leased" }),
		mkTask({ taskId: "g-20261215-aaaaaaaa-t03", kind: "peer", state: "leased", target: { cwd: "/other" }, dispatch: { attempt: 1, sentAt: null } }),
		mkTask({ taskId: "g-20261215-aaaaaaaa-t04", kind: "peer", state: "queued", target: { cwd: "/other" } }),
	];
	const report = slot({
		tasks,
		goal,
		facts,
		presence: [],
		env: {},
		now: Date.parse("2026-12-15T00:00:00.000Z"),
		selfPid: 999,
	});
	assert.equal(report.hub.available, 4, "hub = 6 - max(2 live, 1 peerInFlight)");
	assert.equal(report.subagent.inFlight, 1, "subagent 只计 delivered，leased 不占");
	assert.equal(report.subagent.cap, 3, "编排自限 3");
	assert.equal(report.subagent.available, 2);
	assert.equal(report.goalParallel.inFlight, 3);
	assert.equal(report.goalParallel.available, 1);
	assert.equal(report.peerHour.reserved, 1);
	assert.equal(report.peerHour.available, 4 - 1 - 1);
	assert.equal(report.peerPerCwd["/other"].available, 0, "同 cwd peer 上限 1（2-1 留给主会话）");

	// 读数失败（liveSessions=null）保守 0
	const unknown = slot({ tasks: [], goal, facts: { hub: { maxLive: 6, liveSessions: null }, peer: facts.peer }, presence: [], env: {}, now: 0 });
	assert.equal(unknown.hub.available, 0);
});

test("pickDispatchable：预算不足保持 queued 并给出 queueReason；writeScope 相交写任务串行化", () => {
	const tasks = [
		mkTask({ taskId: "g-20261215-aaaaaaaa-t01", state: "delivered" }),
		mkTask({ taskId: "g-20261215-aaaaaaaa-t02", state: "delivered" }),
		mkTask({ taskId: "g-20261215-aaaaaaaa-t03", state: "queued", priority: 9 }),
		mkTask({
			taskId: "g-20261215-aaaaaaaa-t04",
			state: "queued",
			priority: 8,
			role: "worker",
			spec: { writeScope: ["pi-mailbox/**"] },
		}),
		mkTask({
			taskId: "g-20261215-aaaaaaaa-t05",
			state: "queued",
			priority: 7,
			role: "worker",
			spec: { writeScope: ["pi-mailbox/src/**"] },
		}),
	];
	const report = {
		hub: { available: 4 },
		peerPerCwd: { "/repo": { available: 1 } },
		peerHour: { available: 4 },
		subagent: { available: 1 },
		goalParallel: { available: 2 },
	};
	const picked = pickDispatchable(tasks, goal, report, 3, { now: 0 });
	assert.equal(picked.allowed.length, 1);
	assert.equal(picked.allowed[0].taskId, "g-20261215-aaaaaaaa-t03");
	assert.ok(picked.queued.some((q) => q.taskId === "g-20261215-aaaaaaaa-t04" && q.queueReason === "budget:subagent_conc"));

	// subagent 槽足但两个写任务 scope 相交 ⇒ 第二个串行化
	const report2 = {
		hub: { available: 4 },
		peerPerCwd: { "/repo": { available: 1 } },
		peerHour: { available: 4 },
		subagent: { available: 3 },
		goalParallel: { available: 4 },
	};
	const tasks2 = [
		mkTask({ taskId: "g-20261215-aaaaaaaa-t14", state: "queued", priority: 9, role: "worker", spec: { writeScope: ["pi-mailbox/**"] } }),
		mkTask({ taskId: "g-20261215-aaaaaaaa-t15", state: "queued", priority: 8, role: "worker", spec: { writeScope: ["pi-mailbox/src/**"] } }),
	];
	const picked2 = pickDispatchable(tasks2, goal, report2, 3, { now: 0 });
	assert.deepEqual(picked2.allowed.map((t) => t.taskId), ["g-20261215-aaaaaaaa-t14"]);
	assert.deepEqual(picked2.queued, [{ taskId: "g-20261215-aaaaaaaa-t15", queueReason: "budget:goal_parallel" }]);

	// peer 资源不足分别给具体 reason
	const peerTasks = [
		mkTask({ taskId: "g-20261215-aaaaaaaa-t21", kind: "peer", target: { cwd: "/other" } }),
		mkTask({ taskId: "g-20261215-aaaaaaaa-t22", kind: "peer", target: { cwd: "/other" } }),
	];
	const noHub = pickDispatchable(peerTasks, goal, { ...report2, hub: { available: 0 } }, 3, { now: 0 });
	assert.equal(noHub.allowed.length, 0);
	assert.ok(noHub.queued.every((q) => q.queueReason === "budget:hub_live"));
	const noHour = pickDispatchable(peerTasks, goal, { ...report2, peerHour: { available: 0 } }, 3, { now: 0 });
	assert.ok(noHour.queued.every((q) => q.queueReason === "budget:peer_hour"));
	assert.equal(slot({ tasks: [], goal, facts, presence: [], env: {}, now: 0 }).peerPerCwd["/repo"].cap, 1);
});

test("readPeerAgentFacts 只读 state/session-spawn/spawns 且按 1h 窗口计数、失败不抛", () => {
	const iso = makeIsolation();
	try {
		const { readPeerAgentFacts } = requireBudget();
		const empty = readPeerAgentFacts({ env: iso.env, now: 10_000_000 });
		assert.equal(empty.spawnsLastHour, 0);
		const dir = path.join(iso.root, "agent", "state", "session-spawn", "spawns");
		fs.mkdirSync(dir, { recursive: true });
		const now = 10_000_000;
		fs.writeFileSync(path.join(dir, "a.json"), JSON.stringify({ at: now - 1000, reused: false }));
		fs.writeFileSync(path.join(dir, "b.json"), JSON.stringify({ at: now - 2000, reused: true }));
		fs.writeFileSync(path.join(dir, "c.json"), JSON.stringify({ at: now - 7_200_000, reused: false }));
		assert.equal(readPeerAgentFacts({ env: iso.env, now }).spawnsLastHour, 1);
	} finally {
		iso.cleanup();
	}
});

test("readPresence：死 pid 不算 fresh；缺字段/坏件跳过", () => {
	const iso = makeIsolation();
	try {
		const now = Date.parse("2026-12-16T00:00:00.000Z");
		const dir = path.join(iso.env.PI_MAILBOX_DIR, "presence");
		fs.mkdirSync(dir, { recursive: true });
		const beat = new Date(now - 1000).toISOString();
		fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, cwd: "/repo", heartbeatAt: beat }));
		fs.writeFileSync(path.join(dir, "dead.json"), JSON.stringify({ pid: 2147483647, cwd: "/repo", heartbeatAt: beat }));
		fs.writeFileSync(path.join(dir, "nocwd.json"), JSON.stringify({ pid: process.pid, heartbeatAt: beat }));
		fs.writeFileSync(path.join(dir, "bad.json"), "{坏");
		const entries = readPresence({ env: iso.env, now });
		assert.equal(entries.length, 2, "只留字段齐的 alive + dead");
		const alive = entries.find((e) => Number(e.pid) === process.pid);
		const dead = entries.find((e) => Number(e.pid) === 2147483647);
		assert.equal(alive.fresh, true);
		assert.equal(dead.fresh, false, "心跳新但进程不在 ⇒ 不是活会话");
	} finally {
		iso.cleanup();
	}
});

test("livePeersInCwd：排除自己、死 pid 与子代理 run 归档会话", () => {
	const iso = makeIsolation();
	try {
		const now = Date.parse("2026-12-16T00:00:00.000Z");
		const beat = new Date(now - 1000).toISOString();
		const base = { cwd: "/repo", heartbeatAt: beat, fresh: true };
		const peerPid = process.ppid;
		const presence = [
			{ ...base, pid: process.pid },
			{ ...base, pid: 2147483647 },
			{ ...base, pid: peerPid, sessionFile: "/tmp/subagent-artifacts/run-1/run-0/session.jsonl" },
			{ ...base, pid: peerPid },
		];
		assert.equal(livePeersInCwd("/repo", presence, { now }), 1, "只计活着的普通 peer");
	} finally {
		iso.cleanup();
	}
});

function requireBudget() {
	return { readPeerAgentFacts: (awaitImport().readPeerAgentFacts) };
}
import * as budgetModule from "../src/budget.mjs";
function awaitImport() {
	return budgetModule;
}
