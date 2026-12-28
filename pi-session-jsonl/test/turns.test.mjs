import { test } from "node:test";
import assert from "node:assert/strict";
import { countSessionTurns, ownSessionEntries } from "../index.mjs";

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
  const counts = countSessionTurns(entries);
  assert.deepEqual(
    {
      userTurns: counts.userTurns,
      assistantTurns: counts.assistantTurns,
      validAssistantTurns: counts.validAssistantTurns,
      toolCalls: counts.toolCalls,
      totalCalls: counts.totalCalls,
      modelIds: counts.modelIds,
      lastModel: counts.lastModel,
      lastProvider: counts.lastProvider,
    },
    {
      userTurns: 2,
      assistantTurns: 3,
      validAssistantTurns: 2,
      toolCalls: 3,
      totalCalls: 6,
      modelIds: ["gpt-6.3-astra", "other"],
      lastModel: "other",
      lastProvider: "p2",
    },
  );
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
