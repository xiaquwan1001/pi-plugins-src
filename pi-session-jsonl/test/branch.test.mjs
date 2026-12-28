import { test } from "node:test";
import assert from "node:assert/strict";
import { activeBranchEntries, compactionAfter, sessionTailSignals } from "../index.mjs";

const T = "2026-01-01T00:00:01.000Z";
const header = (id = "s") => ({ type: "session", version: 3, id, timestamp: T, cwd: "/tmp/demo" });
const user = (id, parentId, text) => ({ type: "message", id, parentId, timestamp: T, message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (id, parentId, stopReason = "stop") => ({
  type: "message",
  id,
  parentId,
  timestamp: T,
  message: { role: "assistant", stopReason, content: [{ type: "text", text: "x" }] },
});
const compaction = (id, parentId) => ({ type: "compaction", id, parentId, timestamp: T, summary: "sum" });

test("activeBranchEntries follows id/parentId and excludes abandoned siblings", () => {
  const entries = [
    header(),
    user("u1", null, "q"),
    assistant("abandoned", "u1"),
    assistant("leaf", "u1"),
  ];
  assert.deepEqual(
    activeBranchEntries(entries).map((e) => e.id),
    ["u1", "leaf"],
  );
});

test("activeBranchEntries falls back to linear order for v1 entries without ids", () => {
  const entries = [header(), { type: "message", timestamp: T, message: { role: "user", content: "q" } }];
  assert.equal(activeBranchEntries(entries).length, 2);
});

test("activeBranchEntries guards against parentId cycles", () => {
  const entries = [header(), { type: "message", id: "a", parentId: "b" }, { type: "message", id: "b", parentId: "a" }];
  const branch = activeBranchEntries(entries);
  assert.deepEqual(branch.map((e) => e.id), ["a", "b"]);
});

test("compactionAfter returns the last compaction id/timestamp after an index", () => {
  const branch = [user("u1", null, "q"), assistant("a1", "u1"), compaction("c1", "a1"), compaction("c2", "c1")];
  assert.equal(compactionAfter(branch, 1), "c2");
  assert.equal(compactionAfter(branch, 2), "c2");
  assert.equal(compactionAfter(branch, 3), null);
  assert.equal(compactionAfter([{ type: "compaction", timestamp: T }], -1), T);
});

test("sessionTailSignals flags fork, broken branch, unfinished tail and non-clean stop", () => {
  const normal = [header(), user("u1", null, "q"), assistant("a1", "u1")];
  assert.deepEqual(sessionTailSignals(normal, activeBranchEntries(normal)), []);

  const forked = [header(), user("u1", null, "q"), assistant("abandoned", "u1"), assistant("leaf", "u1")];
  assert.ok(sessionTailSignals(forked, activeBranchEntries(forked)).includes("branchForkOrRollback"));

  const broken = [header(), user("u1", null, "q"), assistant("leaf", "missing-parent")];
  assert.ok(sessionTailSignals(broken, activeBranchEntries(broken)).includes("branchBroken"));

  const unfinished = [header(), user("u1", null, "q"), assistant("a1", "u1"), user("u2", "a1", "next")];
  assert.ok(sessionTailSignals(unfinished, activeBranchEntries(unfinished)).includes("unfinishedTail"));

  const aborted = [header(), user("u1", null, "q"), assistant("a1", "u1"), user("u2", "a1", "next"), assistant("a2", "u2", "aborted")];
  assert.ok(sessionTailSignals(aborted, activeBranchEntries(aborted)).includes("tailStopReason=aborted"));
});
