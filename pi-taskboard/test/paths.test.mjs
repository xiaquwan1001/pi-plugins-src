// nextMarkerDir 的状态根归 pi-auto-core：`PI_AUTO_AGENT_STATE` 覆盖生效，默认根仍是 `<agentDir>/state/auto/next`。
// 阴控（旧手拼写法 `path.join(agentDir(env), "state", "auto", "next")`）在设了 PI_AUTO_AGENT_STATE 时会落到错误目录。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { nextMarkerFor } from "../src/core/state.mjs";
import { nextMarkerDir } from "../src/paths.mjs";
import { tempBoard } from "./helpers.mjs";

test("nextMarkerDir honors PI_AUTO_AGENT_STATE, negative control proves hand-joined path would differ", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const autoState = path.join(g.dir, "auto-state");
	const env = { ...g.env, PI_AUTO_AGENT_STATE: autoState };
	assert.equal(nextMarkerDir(env), path.join(autoState, "next"));
	const legacyHandJoined = path.join(env.PI_CODING_AGENT_DIR, "state", "auto", "next");
	assert.notEqual(nextMarkerDir(env), legacyHandJoined, "negative control: 旧手拼写法会错");

	// 默认根（未设 PI_AUTO_AGENT_STATE）与旧口径同式：<agentDir>/state/auto/next
	const defaultEnv = { ...g.env };
	delete defaultEnv.PI_AUTO_AGENT_STATE;
	assert.equal(nextMarkerDir(defaultEnv), path.join(defaultEnv.PI_CODING_AGENT_DIR, "state", "auto", "next"));
});

function markerFixture(t) {
	const { dir, cwd, env, cleanup } = tempBoard();
	t.after(cleanup);
	env.PI_AUTO_AGENT_STATE = path.join(dir, "auto");
	const root = nextMarkerDir(env);
	const write = (record, name = "marker.json") => {
		fs.mkdirSync(root, { recursive: true });
		fs.writeFileSync(path.join(root, name), typeof record === "string" ? record : JSON.stringify(record));
	};
	const display = { next: "run tests", todo: "PLAN.md", human: "", at: "2026-12-30T00:00:00Z", sessionId: "s1" };
	const legacy = { ...display, version: 1, cwd, pid: 1234, procStart: "4567" };
	return { write, read: (target = cwd) => nextMarkerFor(target, env), display, legacy };
}

test("nextMarkerFor skips missing, corrupt and foreign markers; v1's nine keys still project to just five", (t) => {
	const { write, read, display, legacy } = markerFixture(t);
	assert.equal(read(), null);
	write("{not-json", "bad.json");
	assert.equal(read(), null);
	write({ ...legacy, cwd: `${legacy.cwd}-other`, taskId: "foreign" }, "other.json");
	assert.equal(read(), null);
	write({ ...legacy, cwd: [legacy.cwd] });
	assert.equal(read(), null, "a non-string cwd must not match through coercion");
	write(display);
	assert.equal(read(process.cwd()), null, "a missing cwd must not default to the CLI working directory");
	write(legacy);
	assert.deepEqual(read(), display);
});

test("nextMarkerFor omits invalid optional fields instead of manufacturing defaults", (t) => {
	const { write, read, display, legacy } = markerFixture(t);
	write({ ...legacy, taskId: "  ", attempt: "2", stage: 3, checkpoints: "[]" });
	assert.deepEqual(read(), display);
	write({ ...legacy, checkpoints: [] });
	assert.deepEqual(read(), { ...display, checkpoints: [] });
});

test("nextMarkerFor allowlists marker and checkpoint fields without dropping valid siblings", (t) => {
	const { write, read, display, legacy } = markerFixture(t);
	const checkpoint = { id: "k1", title: "verify", status: "unverified", evidence: "report.txt" };
	write({
		...legacy, taskId: " t-1 ", attempt: 0, stage: " check ", unknown: "private",
		checkpoints: [
			null, { ...checkpoint, id: " " }, { ...checkpoint, status: "unknown" }, { ...checkpoint, evidence: 42 },
			{ ...checkpoint, unknown: "private", pid: 1234, procStart: "4567" },
		],
	});
	assert.deepEqual(read(), { ...display, taskId: "t-1", attempt: 0, stage: "check", checkpoints: [checkpoint] });
});
