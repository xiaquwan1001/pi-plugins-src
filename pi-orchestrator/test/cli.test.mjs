import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { main } from "../src/cli.mjs";
import { listTasks, readResult, readTask, writeTask } from "../src/ledger.mjs";
import { makeIsolation, makeTmpCwd } from "./helpers.mjs";

test("CLI 正路：goal add -> plan -> task list/show -> result submit -> tick -> status（--json 单行）", async () => {
	const iso = makeIsolation();
	try {
		const cwd = makeTmpCwd(iso);
		const env = iso.env;
		const now = Date.parse("2026-12-15T10:00:00.000Z");
		const deps = { env, now, cwd };
		const goalInput = JSON.stringify({ objective: "ship M0", cwd, constraints: ["no push"], acceptance: ["tests green"] });
		const add = await main(["goal", "add", "--file", "-", "--json"], { ...deps, stdinText: goalInput });
		assert.equal(add.code, 0, add.stderr);
		assert.equal(add.stdout.trim().split("\n").length, 1, "stdout 必须只有一行");
		const added = JSON.parse(add.stdout);
		assert.equal(added.ok, true);
		assert.equal(added.protocolVersion, 1);
		const goalId = added.data.goalId;
		assert.match(goalId, /^g-\d{8}-[a-z0-9]{8}$/);

		const show = await main(["goal", "show", goalId, "--json"], deps);
		assert.equal(show.code, 0);
		assert.equal(JSON.parse(show.stdout).data.goal.goalId, goalId);

		const dag = JSON.stringify({
			tasks: [
				{ id: "t01", title: "research", kind: "subagent", role: "researcher", brief: "Research A and B.", acceptance: ["cite sources"] },
				{ id: "t02", title: "implement", kind: "subagent", role: "worker", deps: ["t01"], brief: "Implement based on t01." },
			],
		});
		const plan = await main(["plan", "--goal", goalId, "--file", "-", "--json"], { ...deps, stdinText: dag });
		assert.equal(plan.code, 0, plan.stdout);
		const planned = JSON.parse(plan.stdout);
		assert.equal(planned.data.created.length, 2);
		assert.equal(fs.existsSync(path.join(iso.root, "agent", "state", "orchestrator", "briefs", `${goalId}-t01.md`)), true);

		const list = await main(["task", "list", "--goal", goalId, "--json"], deps);
		assert.equal(list.code, 0);
		assert.equal(JSON.parse(list.stdout).data.tasks.length, 2);

		const taskId = `${goalId}-t01`;
		const taskShow = await main(["task", "show", taskId], deps);
		assert.equal(taskShow.code, 0);
		assert.match(taskShow.stdout, /kind=subagent/);

		// 未派发时 submit 是 stale-attempt（exit 3）
		const stale = await main(["result", "submit", "--task", taskId, "--attempt", "1", "--summary", "x", "--json"], deps);
		assert.equal(stale.code, 3);
		assert.equal(JSON.parse(stale.stdout).reason, "stale-attempt");

		// 模拟已派发 attempt=1
		const t = readTask(taskId, { env });
		t.state = "delivered";
		t.dispatch = { attempt: 1, idempotencyKey: `${taskId}:a1`, deliverAs: "followUp", sentAt: new Date(now).toISOString() };
		t.timestamps.deliveredAt = new Date(now).toISOString();
		assert.equal(writeTask(t, { env }), true);
		const submit = await main(["result", "submit", "--task", taskId, "--attempt", "1", "--file", "-", "--json"], {
			...deps,
			stdinText: JSON.stringify({ status: "done", summary: "t01 finished", checks: { gate: "pass" } }),
		});
		assert.equal(submit.code, 0, submit.stdout);
		assert.equal(JSON.parse(submit.stdout).data.taskId, taskId);
		assert.equal(readResult(taskId, { env }).summary, "t01 finished");

		// 重复提交保首次（exit 3 duplicate）
		const dup = await main(["result", "submit", "--task", taskId, "--attempt", "1", "--summary", "again", "--json"], deps);
		assert.equal(dup.code, 3);
		assert.equal(JSON.parse(dup.stdout).reason, "duplicate");
		assert.equal(readResult(taskId, { env }).summary, "t01 finished");

		const badJson = await main(["result", "submit", "--task", taskId, "--attempt", "1", "--file", "-", "--json"], { ...deps, stdinText: "{not json" });
		assert.equal(badJson.code, 2);

		const tick = await main(["tick", "--goal", goalId, "--json"], deps);
		assert.equal(tick.code, 0, tick.stdout);
		const ticked = JSON.parse(tick.stdout);
		assert.equal(ticked.ok, true);
		assert.equal(readTask(taskId, { env }).state, "done");
		assert.ok(ticked.data.warnings.includes("dispatch-requires-tool"));
		assert.equal(ticked.data.digests.length, 1);
		assert.equal(ticked.data.digests[0].seq, 1);

		const status = await main(["status", "--goal", goalId, "--json"], deps);
		assert.equal(status.code, 0);
		const st = JSON.parse(status.stdout);
		assert.equal(st.data.goals.length, 1);
		assert.equal(st.data.goals[0].counts.done, 1);
		assert.equal(st.data.goals[0].counts.queued, 1);

		const digest = await main(["digest", "build", "--goal", goalId, "--json"], deps);
		assert.equal(digest.code, 0);
		const digestSeq = JSON.parse(digest.stdout).data.seq;
		assert.equal(digestSeq, 2);
		const mark = await main(["digest", "mark", "--goal", goalId, "--seq", String(digestSeq), "--delivered", "--json"], deps);
		assert.equal(mark.code, 0);
		assert.ok(JSON.parse(mark.stdout).data.deliveredAt);

		const recover = await main(["recover", "--goal", goalId, "--json"], deps);
		assert.equal(recover.code, 0);
		const recoverData = JSON.parse(recover.stdout).data;
		assert.equal(recoverData.fixed.some((x) => x.taskId === `${goalId}-t02`), false);
		assert.equal(readTask(`${goalId}-t02`, { env }).state, "queued");
	} finally {
		iso.cleanup();
	}
});

test("CLI 退出码：未知命令/缺参 2，实体不存在 3，--json 失败单行，bin 子进程可用", async () => {
	const iso = makeIsolation();
	try {
		const env = iso.env;
		const bad = await main(["nonsense", "--json"], { env });
		assert.equal(bad.code, 2);
		const parsed = JSON.parse(bad.stdout);
		assert.equal(parsed.ok, false);
		assert.equal(parsed.exitCode, 2);
		const missing = await main(["goal", "show", "g-20261215-aaaaaaaa", "--json"], { env });
		assert.equal(missing.code, 3);
		assert.equal(JSON.parse(missing.stdout).reason, "goal-not-found");
		const noGoal = await main(["plan", "--goal", "g-20261215-aaaaaaaa", "--file", "-", "--json"], { env, stdinText: "{\"tasks\":[]}" });
		assert.equal(noGoal.code, 3);
		const badAttempt = await main(["result", "submit", "--task", "x", "--attempt", "abc", "--summary", "s", "--json"], { env });
		assert.equal(badAttempt.code, 2);

		const BIN = path.join(import.meta.dirname, "..", "bin", "pi-orch.mjs");
		const version = spawnSync(process.execPath, [BIN, "--version"], { env, encoding: "utf8" });
		assert.equal(version.status, 0);
		assert.match(version.stdout, /pi-orch 0\.1\.0/);
		const status = spawnSync(process.execPath, [BIN, "status", "--json"], { env, encoding: "utf8" });
		assert.equal(status.status, 0, status.stderr);
		assert.equal(status.stdout.trim().split("\n").length, 1);
		const s = JSON.parse(status.stdout);
		assert.equal(s.ok, true);
	} finally {
		iso.cleanup();
	}
});
