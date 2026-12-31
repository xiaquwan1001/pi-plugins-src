import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspectAutoWakeAdmission as inspect, recordAutoWakeAdmission as record } from "pi-auto-core/state";

function fixture(t) {
	const agentDir = mkdtempSync(join(tmpdir(), "auto-wake-admission-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	return { opts: { agentDir, env: {} }, dir: join(agentDir, "state/auto/wake-admission") };
}

test("negative wake receipts survive reload, isolate sessions and never downgrade an explicit stop", t => {
	const { opts, dir } = fixture(t);
	const target = { sessionId: "one" };
	const set = reason => record({ ...target, reason }, opts);
	assert.equal(inspect(target, opts).state, "allowed");
	assert.equal(set("explicit-success"), true);
	assert.equal(set("not-a-verdict"), false);
	assert.equal(existsSync(dir), false);
	assert.equal(set("terminal-error"), true);
	assert.deepEqual(inspect(target, opts), { state: "paused", reason: "terminal-error" });
	assert.equal(inspect({ sessionId: "other" }, opts).state, "allowed");
	assert.equal(set("explicit-success"), true);
	assert.equal(inspect(target, opts).state, "allowed");
	assert.equal(set("aborted"), true);
	assert.equal(set("session-stopped"), true);
	for (const change of ["explicit-success", "aborted", "terminal-error"]) set(change);
	assert.deepEqual(inspect(target, opts), { state: "stopped", reason: "session-stopped" });
	const files = readdirSync(dir);
	assert.equal(files.length, 1);
	const path = join(dir, files[0]);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { version: 1, sessionId: "one", reason: "session-stopped" });
	if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("no cross-session inference from missing identity, broken, foreign or future receipts", t => {
	const { opts, dir } = fixture(t);
	for (const sessionId of [undefined, "unknown", " "]) {
		assert.equal(record({ sessionId, reason: "aborted" }, opts), false);
		assert.equal(inspect({ sessionId }, opts).state, "unknown");
	}
	const target = { sessionId: "x" };
	record({ ...target, reason: "aborted" }, opts);
	const file = join(dir, readdirSync(dir)[0]);
	for (const data of ["{", JSON.stringify({ version: 1, sessionId: "y", reason: "aborted" }),
		JSON.stringify({ version: 2, ...target, reason: "session-stopped" })]) {
		writeFileSync(file, data);
		assert.equal(inspect(target, opts).state, "unknown");
		assert.equal(readFileSync(file, "utf8"), data);
	}
});
