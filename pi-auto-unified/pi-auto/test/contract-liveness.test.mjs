// pi-auto-core/contract 判活契约（pi-auto-unattended/contract 已退役）：纯 Node、可 require、fail-open、sessionId/pid 身份核对、pending 计数。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";

import { writeWaitingEntry } from "pi-auto-core/waiting";
import * as contract from "pi-auto-core/contract";

const require = createRequire(import.meta.url);

/** 当前进程的真实 procStart（与契约实现同式：/proc/<pid>/stat 第 22 字段）。 */
function procStartOf(pid) {
	const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
	const close = raw.lastIndexOf(")");
	return raw.slice(close + 2).split(" ")[19];
}

function withRoot(fn) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auto-contract-"));
	const env = { ...process.env, PI_AUTO_AGENT_STATE: tmp, PI_CODING_AGENT_DIR: path.join(tmp, "agent") };
	const prev = process.env.PI_AUTO_AGENT_STATE;
	const prevAgent = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_AUTO_AGENT_STATE = tmp;
	process.env.PI_CODING_AGENT_DIR = env.PI_CODING_AGENT_DIR;
	try {
		return fn(tmp, env);
	} finally {
		if (prev === undefined) delete process.env.PI_AUTO_AGENT_STATE;
		else process.env.PI_AUTO_AGENT_STATE = prev;
		if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgent;
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

function writeState(root, pid, state) {
	fs.mkdirSync(root, { recursive: true });
	fs.writeFileSync(path.join(root, `session-${pid}.json`), JSON.stringify({ pid, ...state }));
}

function writeTimers(root, pid, entries, { procStart = procStartOf(pid) } = {}) {
	fs.mkdirSync(path.join(root, "timers"), { recursive: true });
	fs.writeFileSync(path.join(root, "timers", `${pid}.json`), JSON.stringify({ v: 2, pid, procStart, entries }));
}

function writeBg(root, pid, entries, { procStart = procStartOf(pid) } = {}) {
	fs.mkdirSync(path.join(root, "bg"), { recursive: true });
	fs.writeFileSync(path.join(root, "bg", `${pid}.json`), JSON.stringify({ v: 2, pid, procStart, entries }));
}

const PID = process.pid;
const PS = procStartOf(PID);
const baseState = { cwd: "/w", sessionId: "s1", keepAlive: false, phase: "idle", updatedAt: new Date().toISOString(), procStart: PS };

test("契约出口与版本：AUTO_API_VERSION=5，可被 CJS require() 加载", () => {
	assert.equal(contract.AUTO_API_VERSION, 5);
	assert.equal(contract.CONTRACT_VERSION, contract.AUTO_API_VERSION);
	for (const name of ["autoRoot", "statePath", "timersPath", "bgIndexPath", "readAutoState", "describeSession", "sessionParked"]) {
		assert.equal(typeof contract[name], "function", `缺出口 ${name}`);
	}
	const cjs = require("pi-auto-core/contract");
	assert.equal(cjs.AUTO_API_VERSION, 5);
	assert.equal(typeof cjs.describeSession, "function");
});

test("无状态 / 无 pid / 坏 JSON ⇒ fail-open（found:false, parked:false）", () => {
	withRoot((root) => {
		assert.deepEqual(
			{ found: false, parked: false, problem: "no-pid" },
			pick(contract.describeSession({ pid: null })),
		);
		assert.deepEqual({ found: false, parked: false, problem: "no-state" }, pick(contract.describeSession({ pid: PID })));
		fs.writeFileSync(path.join(root, `session-${PID}.json`), "{not json");
		assert.deepEqual({ found: false, parked: false, problem: "no-state" }, pick(contract.describeSession({ pid: PID })));
		// 死 pid（不存在）⇒ 不认
		assert.equal(contract.describeSession({ pid: 2 ** 22 + 12345 }).found, false);
	});
});

test("procStart 不符（pid 复用）⇒ 不认这份状态", () => {
	withRoot((root) => {
		writeState(root, PID, { ...baseState, keepAlive: true, procStart: "999999999" });
		const got = contract.describeSession({ pid: PID, sessionId: "s1" });
		assert.equal(got.found, false);
		assert.equal(got.parked, false);
		assert.equal(got.problem, "no-state");
	});
});

test("keepAlive=true 即使无任何等待件也 parked；关掉且无 pending 则不 parked", () => {
	withRoot((root) => {
		writeState(root, PID, { ...baseState, keepAlive: true });
		const on = contract.describeSession({ pid: PID, sessionId: "s1", cwd: "/w" });
		assert.equal(on.parked, true);
		assert.deepEqual(on.reasons, ["keepAlive"]);
		assert.equal(contract.sessionParked({ pid: PID, sessionId: "s1" }), true);

		writeState(root, PID, { ...baseState, keepAlive: false });
		const off = contract.describeSession({ pid: PID, sessionId: "s1" });
		assert.equal(off.parked, false);
		assert.deepEqual(off.reasons, []);
	});
});

test("sessionId 算身份：同 pid 换了会话（/new、/handoff）旧状态不算新会话", () => {
	withRoot((root) => {
		writeState(root, PID, { ...baseState, sessionId: "s2", keepAlive: true });
		const got = contract.describeSession({ pid: PID, sessionId: "s1" });
		assert.equal(got.found, false);
		assert.equal(got.parked, false);
		assert.equal(got.problem, "session-mismatch");
		// cwd 不一致同理
		writeState(root, PID, { ...baseState, sessionId: "s1", keepAlive: true });
		assert.equal(contract.describeSession({ pid: PID, sessionId: "s1", cwd: "/other" }).problem, "cwd-mismatch");
	});
});

test("计时器：本会话的（含已 overdue 仍挂着的）算 pending；别的会话/v1 无 sessionId 的不算；shared 算", () => {
	withRoot((root) => {
		writeState(root, PID, baseState);
		const now = Date.now();
		writeTimers(root, PID, [
			{ id: "t-own-future", dueAt: now + 60_000, sessionId: "s1" },
			{ id: "t-own-overdue", dueAt: now - 3_600_000, sessionId: "s1" },
			{ id: "t-other", dueAt: now + 60_000, sessionId: "s2" },
			{ id: "t-shared", dueAt: now + 60_000, sessionId: "s9", origin: "shared" },
			{ id: "t-legacy", dueAt: now + 60_000 }, // v1 无 sessionId：不算
		]);
		const got = contract.describeSession({ pid: PID, sessionId: "s1", now });
		assert.equal(got.parked, true);
		assert.equal(got.pendingTimers, 3);
		assert.deepEqual(got.reasons, ["timer"]);
	});
});

test("后台命令：未结单（含 deadline 已过）算 pending；settledAt 留档不算；别的会话/无 sessionId 不算", () => {
	withRoot((root) => {
		writeState(root, PID, baseState);
		const now = Date.now();
		writeBg(root, PID, [
			{ id: "b-run", pid: 4321, sessionId: "s1", startedAt: new Date(now - 1000).toISOString() },
			{ id: "b-deadline-passed", pid: 4322, sessionId: "s1", deadlineAt: new Date(now - 1000).toISOString() },
			{ id: "b-settled", pid: 4323, sessionId: "s1", settledAt: new Date(now - 1000).toISOString() },
			{ id: "b-other", pid: 4324, sessionId: "s2" },
			{ id: "b-legacy", pid: 4325 },
			{ id: "b-shared", pid: 4326, sessionId: "s9", origin: "shared" },
		]);
		const got = contract.describeSession({ pid: PID, sessionId: "s1", now });
		assert.equal(got.parked, true);
		assert.equal(got.pendingBg, 3);
		assert.deepEqual(got.reasons, ["bg"]);
	});
});

test("timers/bg 文件 procStart 不符（pid 复用残留）⇒ 不计入 pending", () => {
	withRoot((root) => {
		writeState(root, PID, baseState);
		writeTimers(root, PID, [{ id: "t1", dueAt: Date.now() + 60_000, sessionId: "s1" }], { procStart: "111111" });
		writeBg(root, PID, [{ id: "b1", pid: 4321, sessionId: "s1" }], { procStart: "111111" });
		const got = contract.describeSession({ pid: PID, sessionId: "s1" });
		assert.equal(got.parked, false);
		assert.equal(got.pendingTimers, 0);
		assert.equal(got.pendingBg, 0);
	});
});

test("env/agentDir 覆盖：PI_AUTO_AGENT_STATE 优先；缺省落 <agentDir>/state/auto", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auto-contract-root-"));
	try {
		const agentDir = path.join(tmp, "agent");
		assert.equal(contract.autoRoot({ env: {}, agentDir }), path.join(agentDir, "state", "auto"));
		assert.equal(contract.autoRoot({ env: { PI_AUTO_AGENT_STATE: path.join(tmp, "x") }, agentDir }), path.join(tmp, "x"));
		assert.equal(contract.statePath(7, { env: {}, agentDir }), path.join(agentDir, "state", "auto", "session-7.json"));
		assert.equal(contract.timersPath(7, { env: {}, agentDir }), path.join(agentDir, "state", "auto", "timers", "7.json"));
		assert.equal(contract.bgIndexPath(7, { env: {}, agentDir }), path.join(agentDir, "state", "auto", "bg", "7.json"));
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("只读：describeSession 前后目录里不长新文件、不改 mtime", () => {
	withRoot((root) => {
		writeState(root, PID, { ...baseState, keepAlive: true });
		const before = fs.readdirSync(root).sort();
		contract.describeSession({ pid: PID, sessionId: "s1" });
		contract.sessionParked({ pid: PID, sessionId: "s1" });
		assert.deepEqual(fs.readdirSync(root).sort(), before);
	});
});


test("v2 additive：v1 字段全保留 + 新字段三枚都在（形状断言）", () => {
	withRoot((root) => {
		writeState(root, PID, { ...baseState, keepAlive: true });
		const got = contract.describeSession({ pid: PID, sessionId: "s1" });
		for (const key of [
			"found", "parked", "keepAlive", "phase", "idleDueAt", "pendingTimers", "pendingBg", "reasons", "problem",
			"pendingWork", "inactive", "nextWakeAt",
		]) {
			assert.ok(key in got, `缺字段 ${key}`);
		}
		assert.equal(got.pendingWork, false);
		assert.equal(got.inactive, false);
		assert.equal(got.nextWakeAt, null);
		// fail-open 形状同样带 v2 字段：inactive=true（keepAlive=false && pendingWork=false）
		const failed = contract.describeSession({ pid: null });
		assert.equal(failed.pendingWork, false);
		assert.equal(failed.inactive, true);
		assert.equal(failed.nextWakeAt, null);
		assert.equal(failed.problem, "no-pid");
	});
});

test("v2 真值表：pendingWork = timers||bg；inactive = !keepAlive && !pendingWork；parked 仍 = keepAlive||pendingWork", () => {
	withRoot((root) => {
		const now = Date.now();
		const cases = [
			{ label: "off 且无等待件", keepAlive: false, timer: false, bg: false, parked: false, pendingWork: false, inactive: true },
			{ label: "off 有 timer", keepAlive: false, timer: true, bg: false, parked: true, pendingWork: true, inactive: false },
			{ label: "off 有 bg", keepAlive: false, timer: false, bg: true, parked: true, pendingWork: true, inactive: false },
			{ label: "on 无等待件", keepAlive: true, timer: false, bg: false, parked: true, pendingWork: false, inactive: false },
			{ label: "on 有等待件", keepAlive: true, timer: true, bg: true, parked: true, pendingWork: true, inactive: false },
		];
		for (const c of cases) {
			writeState(root, PID, { ...baseState, keepAlive: c.keepAlive });
			fs.rmSync(path.join(root, "timers"), { recursive: true, force: true });
			fs.rmSync(path.join(root, "bg"), { recursive: true, force: true });
			if (c.timer) writeTimers(root, PID, [{ id: "t1", dueAt: now + 60_000, sessionId: "s1" }]);
			if (c.bg) writeBg(root, PID, [{ id: "b1", pid: 4321, sessionId: "s1", startedAt: new Date(now).toISOString() }]);
			const got = contract.describeSession({ pid: PID, sessionId: "s1", now });
			assert.equal(got.parked, c.parked, `${c.label}: parked`);
			assert.equal(got.pendingWork, c.pendingWork, `${c.label}: pendingWork`);
			assert.equal(got.inactive, c.inactive, `${c.label}: inactive`);
		}
	});
});

test("v2 nextWakeAt：idleDueAt / 最早 pending timer dueAt / 最早未结单 bg deadline 三者最早（ISO）；无候选 null", () => {
	withRoot((root) => {
		const now = Date.now();
		// 1) 只有 idleDueAt
		writeState(root, PID, { ...baseState, idleDueAt: new Date(now + 900_000).toISOString() });
		assert.equal(contract.describeSession({ pid: PID, sessionId: "s1" }).nextWakeAt, new Date(now + 900_000).toISOString());

		// 2) 三源并存：timer 最早（+120s）< idleDueAt(+900s) < bg deadline(+3600s)
		writeTimers(root, PID, [{ id: "t1", dueAt: now + 120_000, sessionId: "s1" }]);
		writeBg(root, PID, [{ id: "b1", pid: 4321, sessionId: "s1", startedAt: new Date(now).toISOString() }]); // 默认 6h
		assert.equal(contract.describeSession({ pid: PID, sessionId: "s1", now }).nextWakeAt, new Date(now + 120_000).toISOString());

		// 3) timer 换成更晚（+1800s）⇒ bg 的 deadline（explicit +60s）最前
		writeTimers(root, PID, [{ id: "t1", dueAt: now + 1_800_000, sessionId: "s1" }]);
		writeBg(root, PID, [{ id: "b1", pid: 4321, sessionId: "s1", deadlineAt: new Date(now + 60_000).toISOString() }]);
		assert.equal(contract.describeSession({ pid: PID, sessionId: "s1", now }).nextWakeAt, new Date(now + 60_000).toISOString());

		// 4) 阴控：settledAt 的 bg、别的会话的 timer 都不参与 nextWakeAt
		writeTimers(root, PID, [{ id: "t-other", dueAt: now + 1_000, sessionId: "s2" }]);
		writeBg(root, PID, [{ id: "b-settled", pid: 4322, sessionId: "s1", deadlineAt: new Date(now + 500).toISOString(), settledAt: new Date(now).toISOString() }]);
		writeState(root, PID, { ...baseState, idleDueAt: null });
		assert.equal(contract.describeSession({ pid: PID, sessionId: "s1", now }).nextWakeAt, null);

		// 5) bg 只有 startedAt+timeoutMs（无 deadlineAt）⇒ 同 bgDeadlineAt 式
		writeTimers(root, PID, []);
		writeBg(root, PID, [{ id: "b2", pid: 4323, sessionId: "s1", startedAt: new Date(now).toISOString(), timeoutMs: 30_000 }]);
		assert.equal(contract.describeSession({ pid: PID, sessionId: "s1", now }).nextWakeAt, new Date(now + 30_000).toISOString());
	});
});

test("v3 waiting 跨包转出：有效 expectWake 驱动 parked/inactive/nextWakeAt，坏 waiting 件 fail-open", () => {
	withRoot((root) => {
		writeState(root, PID, baseState);
		const now = Date.now();
		const deadline = new Date(now + 30_000).toISOString();
		assert.equal(writeWaitingEntry({ pid: PID, sessionId: "s1", source: "mailbox", since: new Date(now).toISOString(), deadline, ref: "m1" }), true);
		const got = contract.describeSession({ pid: PID, sessionId: "s1", now });
		assert.equal(got.waiting, true);
		assert.deepEqual(got.expectWake.map((e) => e.source), ["mailbox"]);
		assert.equal(got.parked, true);
		assert.ok(got.reasons.includes("waiting"));
		assert.equal(got.inactive, false);
		assert.equal(got.nextWakeAt, deadline);
		// v2 字段语义不变
		assert.equal(got.pendingWork, false);
		fs.writeFileSync(contract.waitingPath(PID), "{bad");
		const bad = contract.describeSession({ pid: PID, sessionId: "s1", now });
		assert.equal(bad.waiting, false);
		assert.deepEqual(bad.expectWake, []);
	});
});

function pick(result) {
	return { found: result.found, parked: result.parked, problem: result.problem };
}
