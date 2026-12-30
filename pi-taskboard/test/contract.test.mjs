// `pi-taskboard/contract` 只读契约：给 pi-mailbox 等消费方按会话读「当前认领的任务」。
// 覆盖：真实 taskboard CLI 写出的 doing 租约、sessionId 优先、pid+procStart 防复用、终态/归档不算、
// 缺库/无匹配 fail-open null。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
	TASKBOARD_CONTRACT_API_VERSION,
	listTaskboardClaims,
	readTaskboardClaim,
	taskboardDbFile,
	taskboardStateRoot,
} from "../src/contract.mjs";

const BIN = path.resolve(import.meta.dirname, "../bin/taskboard.mjs");

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "tb-contract-"));
	const repo = path.join(root, "repo");
	fs.mkdirSync(repo, { recursive: true });
	const env = {
		...process.env,
		PI_TASKBOARD_STATE: path.join(root, "state"),
		PI_CODING_AGENT_DIR: path.join(root, "agent"),
		PI_TASKBOARD_MAX_PARALLEL: "10",
	};
	delete env.PI_SESSION_ID;
	const run = (args) => {
		const res = spawnSync(process.execPath, [BIN, ...args], { env, encoding: "utf8" });
		assert.equal(res.status, 0, `taskboard ${args.join(" ")}：${res.stdout}\n${res.stderr}`);
		const lines = res.stdout.trim().split("\n").filter(Boolean);
		return JSON.parse(lines[lines.length - 1]);
	};
	const sleepers = [];
	t.after(() => {
		for (const child of sleepers) {
			try {
				child.kill();
			} catch {
				/* ignore */
			}
		}
		fs.rmSync(root, { recursive: true, force: true });
	});
	return { root, repo, env, run, addPid: () => { const c = spawn("sleep", ["60"], { stdio: "ignore" }); sleepers.push(c); return c.pid; } };
}

test("契约常量与状态根：PI_TASKBOARD_STATE 优先，否则 <agentDir>/state/taskboard", () => {
	assert.equal(TASKBOARD_CONTRACT_API_VERSION, 2);
	assert.equal(taskboardStateRoot({ PI_TASKBOARD_STATE: "/tmp/tb-x" }), "/tmp/tb-x");
	assert.equal(taskboardStateRoot({ PI_TASKBOARD_STATE: "~/tb-y", HOME: "/home/someone" }), "/home/someone/tb-y");
	assert.equal(taskboardStateRoot({ PI_CODING_AGENT_DIR: "/tmp/agent" }), "/tmp/agent/state/taskboard");
});

test("真实任务板 doing 租约：按 sessionId 读到 taskId/title/state/attempt；错会话不命中", (t) => {
	const { env, repo, run } = fixture(t);
	const created = run(["create", "契约标题", "--cwd", repo, "--acceptance", "npm test", "--json"]);
	const taskId = created.task.id;
	run(["claim", taskId, "--cwd", repo, "--session-id", "sid-contract", "--json"]);
	const optsNow = Date.now();
	const claim = readTaskboardClaim({ sessionId: "sid-contract" }, { env, now: optsNow });
	assert.equal(claim.source, "taskboard");
	assert.equal(claim.taskId, taskId);
	assert.equal(claim.title, "契约标题");
	assert.equal(claim.state, "doing");
	assert.equal(claim.attempt, 1);
	assert.equal(claim.sessionId, "sid-contract");
	assert.equal(claim.memberId, null);
	assert.equal(claim.valid, true);
	assert.equal(claim.status, "active");
	assert.equal(claim.matchedBy, "sessionId");
	assert.equal(claim.observedAt, new Date(optsNow).toISOString());
	assert.ok(claim.expiresAt);
	assert.equal(readTaskboardClaim({ sessionId: "sid-other" }, { env }), null);
	assert.equal(taskboardDbFile(env), path.join(taskboardStateRoot(env), "board.db"));
});

test("pid 兜底匹配 + procStart 防 pid 复用；sessionId 命中优先于 pid", (t) => {
	const { root, env, repo, run, addPid } = fixture(t);
	const pid = addPid();
	const created = run(["create", "pid 任务", "--cwd", repo, "--acceptance", "ok", "--json"]);
	const taskId = created.task.id;
	run(["claim", taskId, "--cwd", repo, "--session-id", "sid-pid", "--pid", String(pid), "--json"]);
	// 缺少 procStart 判活依据：不猜，默认不按 PID 命中。
	assert.equal(readTaskboardClaim({ pid }, { env }), null, "缺 procStart 不可确认，不猜 PID 命中");
	const db = new DatabaseSync(taskboardDbFile(env));
	db.prepare("UPDATE leases SET proc_start = ? WHERE task_id = ?").run("12345", taskId);
	db.close();
	assert.equal(readTaskboardClaim({ pid }, { env }), null, "调用方未给 procStart 时不可确认");
	assert.equal(readTaskboardClaim({ pid, procStart: "99999" }, { env }), null, "procStart 不符视为 pid 复用，不猜");
	const byPid = readTaskboardClaim({ pid, procStart: "12345" }, { env });
	assert.equal(byPid.taskId, taskId);
	assert.equal(byPid.pid, pid);
	assert.equal(byPid.matchedBy, "pid");
	assert.equal(readTaskboardClaim({ sessionId: "sid-pid", pid: 999999 }, { env }).taskId, taskId, "sessionId 精确命中优先");
	assert.ok(listTaskboardClaims({ sessionId: "sid-pid" }, { env }).length >= 1);
	assert.ok(root);
});

test("终态任务不再算认领；缺库/无匹配 fail-open []/null", (t) => {
	const { env, repo, run } = fixture(t);
	const created = run(["create", "将完成的任务", "--cwd", repo, "--acceptance", "ok", "--json"]);
	const taskId = created.task.id;
	run(["claim", taskId, "--cwd", repo, "--session-id", "sid-done", "--json"]);
	assert.ok(readTaskboardClaim({ sessionId: "sid-done" }, { env }));
	run(["done", taskId, "--force", "--gate", "pass", "--summary", "完成", "--evidence", "测试通过", "--json"]);
	assert.equal(readTaskboardClaim({ sessionId: "sid-done" }, { env }), null);
	assert.deepEqual(listTaskboardClaims({ sessionId: "sid-done" }, { env }), []);
	assert.equal(readTaskboardClaim({ sessionId: "sid-x" }, { env: { ...env, PI_TASKBOARD_STATE: path.join(env.PI_TASKBOARD_STATE, "absent") } }), null);
	assert.deepEqual(listTaskboardClaims({}, { env }), []);
});
