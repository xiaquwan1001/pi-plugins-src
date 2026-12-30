import assert from "node:assert/strict";
import test from "node:test";

import {
	CHECKPOINT_OPTIONAL_FIELDS,
	CHECKPOINT_STATUSES,
	parseCheckpoint,
	parseMarkerExtras,
	projectNextMarker,
} from "pi-auto-core/next-marker";

const good = { id: "c1", title: "test", status: "done" };
const trim = { optionalStrings: "trim" };

test("checkpoint vocabulary and required fields are identical under both optional-string policies", () => {
	assert.deepEqual(CHECKPOINT_STATUSES, ["pending", "doing", "done", "failed", "unverified"]);
	assert.deepEqual(CHECKPOINT_OPTIONAL_FIELDS, ["evidence", "commit", "verifiedBy", "at"]);
	for (const options of [undefined, trim]) {
		for (const status of CHECKPOINT_STATUSES) {
			assert.deepEqual(parseCheckpoint({ id: " c1 ", title: " test ", status, unknown: 1 }, options), {
				checkpoint: { ...good, status },
			});
		}
		for (const [item, invalid] of [
			[null, "object"], [[], "object"], [{ ...good, id: " " }, "id"], [{ ...good, title: 1 }, "title"],
			[{ ...good, status: " done " }, "status"], [{ ...good, status: "unknown" }, "status"],
		]) {
			assert.deepEqual(parseCheckpoint(item, options), { invalid });
		}
	}
});

test("optional fields: reject the first type error or drop only that field and trim the rest", () => {
	for (const field of CHECKPOINT_OPTIONAL_FIELDS) {
		const bad = { ...good, [field]: 42 };
		assert.deepEqual(parseCheckpoint(bad), { invalid: field });
		assert.deepEqual(parseCheckpoint(bad, trim), { checkpoint: good });
	}
	const item = Object.freeze({ ...good, evidence: " log ", commit: "  ", verifiedBy: " ci ", at: " then " });
	assert.deepEqual(parseCheckpoint(item), { checkpoint: item });
	assert.deepEqual(parseCheckpoint(item, trim), { checkpoint: { ...good, evidence: "log", verifiedBy: "ci", at: "then" } });
});

test("projection never forwards process identity or unknown fields; a bad sibling does not hide evidence", () => {
	const display = { next: "verify", todo: "", human: "", at: "then", sessionId: "s" };
	const disk = { ...display, version: 1, cwd: "/project", pid: 42, procStart: "123", private: true };
	assert.deepEqual(projectNextMarker(disk), display);
	const extras = { taskId: "t-1", attempt: -0.5, stage: "build" };
	const raw = {
		...disk, taskId: " t-1 ", attempt: -0.5, stage: " build ",
		checkpoints: [{ ...good, id: " " }, { ...good, status: "bad" }, { ...good, evidence: 42 }, { ...good, private: true }],
	};
	assert.deepEqual(projectNextMarker(raw), { ...display, ...extras, checkpoints: [good] });
	assert.deepEqual(parseMarkerExtras(raw, trim), { ...extras, checkpoints: [good, good] });
});

test("missing or malformed extras stay absent; explicit empty arrays survive", () => {
	for (const options of [undefined, trim]) {
		assert.deepEqual(parseMarkerExtras({}, options), {});
		assert.deepEqual(parseMarkerExtras({ checkpoints: [] }, options), { checkpoints: [] });
		assert.deepEqual(parseMarkerExtras({ checkpoints: [null] }, options), { checkpoints: [] });
		for (const attempt of ["0", Infinity, NaN]) {
			assert.deepEqual(parseMarkerExtras({ taskId: " ", stage: 1, attempt, checkpoints: "[]" }, options), {});
		}
	}
});
