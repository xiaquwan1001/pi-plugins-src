import test from "node:test";
import assert from "node:assert/strict";

import { appendEvent } from "../src/core/state.mjs";
import { createTask, openDb, reportForTask, taskReportRef } from "../src/core.mjs";
import { tempBoard } from "./helpers.mjs";

function setup(t) {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const created = createTask({ title: "report link", cwd: g.cwd }, { env: g.env });
	assert.equal(created.ok, true);
	const db = openDb({ env: g.env });
	t.after(() => db.close());
	return { g, db, task: created.task };
}

function addSpawned(db, task, { attempt, transport, runId, reportSessionId, detailAttempt = attempt, rowAttempt = attempt }) {
	appendEvent(db, {
		now: Date.now(),
		board: task.board,
		taskId: task.id,
		attempt: rowAttempt,
		event: "dispatch.spawned",
		actor: "test",
		detail: {
			transport,
			runId: runId ?? null,
			...(detailAttempt === undefined ? {} : { attempt: detailAttempt }),
			...(reportSessionId ? { reportSessionId } : {}),
		},
	});
}

test("report: latest subagent dispatch does not fall back to earlier peer", (t) => {
	const { db, task } = setup(t);
	addSpawned(db, task, { attempt: 1, transport: "peer", runId: "sess-peer", reportSessionId: "sess-peer" });
	addSpawned(db, task, { attempt: 2, transport: "subagent", runId: "run-sub" });

	assert.equal(taskReportRef(db, task.id), null);
	assert.equal(reportForTask(db, task.id, { attempt: 2 }), null);
	assert.equal(reportForTask(db, task.id), null, "no-attempt also follows latest dispatch, no fallback");
});

test("report: historical attempt=1 is still resolvable after attempt=2", (t) => {
	const { db, task } = setup(t);
	// 第一条 detail 不带 attempt，验证 detail.attempt ?? row.attempt 回退到行内 attempt。
	addSpawned(db, task, {
		attempt: 1,
		detailAttempt: undefined,
		transport: "peer",
		runId: "sess-one",
		reportSessionId: "sess-one",
	});
	addSpawned(db, task, { attempt: 2, transport: "headless", runId: "sess-two", reportSessionId: "sess-two" });

	const latest = taskReportRef(db, task.id);
	assert.equal(latest?.session, "sess-two");
	assert.equal(latest?.attempt, 2);

	const first = reportForTask(db, task.id, { attempt: 1 });
	assert.equal(first?.session, "sess-one");
	assert.equal(first?.attempt, 1);
	assert.equal(first?.transport, "peer");

	const second = reportForTask(db, task.id, { attempt: 2 });
	assert.equal(second?.session, "sess-two");
	assert.equal(second?.attempt, 2);

	assert.equal(reportForTask(db, task.id)?.session, "sess-two");
});

test("report: attempt mismatch returns null", (t) => {
	const { g, db, task } = setup(t);
	addSpawned(db, task, { attempt: 1, transport: "peer", runId: "sess-one", reportSessionId: "sess-one" });

	assert.equal(reportForTask(db, task.id, { attempt: 2 }), null);
	assert.equal(reportForTask(db, task.id, { attempt: 0 }), null);

	// 无 dispatch.spawned 事件时两种入口都返回 null。
	const empty = createTask({ title: "no dispatch", cwd: g.cwd }, { env: g.env });
	assert.equal(empty.ok, true);
	assert.equal(taskReportRef(db, empty.task.id), null);
	assert.equal(reportForTask(db, empty.task.id, { attempt: 1 }), null);
});
