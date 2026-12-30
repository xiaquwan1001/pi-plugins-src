import { test } from "node:test";
import assert from "node:assert/strict";
import { countSessionActivity, countSessionTurns, ownSessionEntries } from "../index.mjs";

const T = "2026-01-01T00:00:01.000Z";
const msg = (id, parentId, message) => ({ type: "message", id, parentId, timestamp: T, message });
const user = (id, parentId) => msg(id, parentId, { role: "user", content: [{ type: "text", text: "q" }] });
const assistant = (id, parentId, { stopReason = "stop", blocks = [], model = "gpt-6.3-astra", provider = "custom.pirten" } = {}) =>
  msg(id, parentId, { role: "assistant", stopReason, model, provider, content: blocks });

test("fork: exclude parent messages, keep boundary and unknown times; ordinary session untouched", () => {
  const old = Date.parse(T) - 1;
  const branch = [
    { ...user("p", null), timestamp: new Date(old).toISOString() },
    msg("a", "p", { role: "assistant", model: "parent", timestamp: old }),
    user("u", "a"),
    { type: "custom_message", customType: "guard" },
  ];
  const own = ownSessionEntries(branch, { timestamp: T, parentSession: "parent.jsonl" });
  assert.deepEqual(own, branch.slice(2));
  assert.equal(countSessionTurns(own).userTurns, 1);
  assert.deepEqual(countSessionTurns(own).modelIds, []);
  assert.equal(ownSessionEntries(branch, { timestamp: T }), branch);
  assert.equal(ownSessionEntries(branch, { parentSession: "p" }), branch);
});

test("countSessionTurns counts user/assistant/valid/tool calls and models", () => {
  const entries = [
    { type: "session", version: 3, id: "s" },
    user("u1", null),
    assistant("a1", "u1", {
      stopReason: "toolUse",
      blocks: [
        { type: "text", text: "x" },
        { type: "toolCall", id: "t1", name: "bash", arguments: {} },
        { type: "toolCall", id: "t2", name: "read", arguments: {} },
      ],
    }),
    msg("tr1", "a1", { role: "toolResult", toolCallId: "t1", content: [] }),
    user("u2", "tr1"),
    assistant("a2", "u2", { stopReason: "error", blocks: [] }),
    assistant("a3", "u2", { stopReason: "stop", model: "other", provider: "p2", blocks: [{ type: "tool_use" }] }),
  ];
  assert.deepEqual(countSessionTurns(entries), {
    userTurns: 2,
    assistantTurns: 3,
    validAssistantTurns: 2,
    toolCalls: 3,
    totalCalls: 6,
    modelIds: ["gpt-6.3-astra", "other"],
    lastModel: "other",
    lastProvider: "p2",
  });
});

test("countSessionActivity adds recorded nested attempts without changing countSessionTurns", () => {
  const calls = [{ name: "read", status: "ok" }, { name: "read", status: "error" }];
  const entries = [
    assistant("a", null, { blocks: [{ type: "toolCall" }, { type: "tool_use" }] }),
    msg("r", "a", { role: "toolResult", nestedCalls: { complete: false, calls }, details: { calls } }),
    msg("f", "r", { role: "toolResult", isError: true, nestedCalls: { calls: [{ status: "error" }] } }),
  ];
  const turns = {
    userTurns: 0, assistantTurns: 1, validAssistantTurns: 1, toolCalls: 2, totalCalls: 3,
    modelIds: ["gpt-6.3-astra"], lastModel: "gpt-6.3-astra", lastProvider: "custom.pirten",
  };
  assert.deepEqual(countSessionTurns(entries), turns);
  assert.deepEqual(countSessionActivity(entries), { ...turns, nestedToolCalls: 3, allToolCalls: 5 });
});

test("countSessionActivity ignores missing, non-array and misplaced nested records", () => {
  const nestedCalls = { calls: [{ name: "read" }] };
  const entries = [
    null, {}, { type: "message" }, { type: "custom", message: { role: "toolResult", nestedCalls } },
    msg("u", null, { role: "user", nestedCalls }),
    msg("a", "u", { role: "assistant", content: "bad", nestedCalls }),
    msg("r", "a", { role: "toolResult", details: nestedCalls }),
    msg("b", "r", { role: "toolResult", nestedCalls: { calls: { length: 7 } } }),
    msg("s", "b", { role: "toolResult", nestedCalls: { calls: "bad" } }),
  ];
  for (const input of [null, {}, entries]) {
    assert.deepEqual(countSessionActivity(input), { ...countSessionTurns(input), nestedToolCalls: 0, allToolCalls: 0 });
  }
});

test("countSessionTurns tolerates empty/non-array/odd entries", () => {
  assert.deepEqual(countSessionTurns(null), {
    userTurns: 0,
    assistantTurns: 0,
    validAssistantTurns: 0,
    toolCalls: 0,
    totalCalls: 0,
    modelIds: [],
    lastModel: null,
    lastProvider: null,
  });
  const counts = countSessionTurns([null, {}, { type: "session" }, { type: "message" }, { type: "message", message: { role: "custom" } }]);
  assert.equal(counts.assistantTurns, 0);
  assert.equal(counts.userTurns, 0);
});
