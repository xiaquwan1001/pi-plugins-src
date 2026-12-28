import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reduceSessionSummary } from "../index.mjs";

const SESSION_ID = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
const T = "2026-01-01T00:00:01.000Z";

function makeSession({ id = SESSION_ID, includeProjectInstructions = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-jsonl-summary-"));
  const fileId = id || SESSION_ID;
  const file = path.join(root, "sessions", "proj", `2026-01-01T00-00-00-000Z_${fileId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const entries = [
    { type: "session", version: 3, id, timestamp: T, cwd: "/tmp/demo" },
    { type: "message", timestamp: T, message: { role: "user", content: [{ type: "text", text: "first question" }] } },
    { type: "message", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "first answer" }] } },
    { type: "message", timestamp: "2026-01-01T00:00:03.000Z", message: { role: "user", content: "latest question" } },
    { type: "message", timestamp: "2026-01-01T00:00:04.000Z", message: { role: "assistant", content: [{ type: "text", text: "latest answer" }] } },
    ...(includeProjectInstructions
      ? [{ type: "message", timestamp: "2026-01-01T00:00:05.000Z", message: { role: "user", content: "<project_instructions>ignore me</project_instructions>" } }]
      : []),
  ];
  fs.writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  return { root, file };
}

test("reduceSessionSummary stream and tail paths agree on fields", async () => {
  const { root, file } = makeSession();
  try {
    const streamed = await reduceSessionSummary(file, { maxBytes: Infinity });
    assert.equal(streamed.sessionId, SESSION_ID);
    assert.equal(streamed.cwd, "/tmp/demo");
    assert.equal(streamed.firstUser, "first question");
    assert.equal(streamed.lastUser, "latest question");
    assert.equal(streamed.lastAssistant, "latest answer");
    assert.equal(streamed.lastActivity, "2026-01-01T00:00:04.000Z");
    assert.equal(streamed.messages, 4);

    const tailed = await reduceSessionSummary(file, { maxBytes: 1, tailBytes: 1024 * 1024 });
    assert.deepEqual(tailed, streamed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("reduceSessionSummary tail window drops truncated head line and keeps later messages", async () => {
  const { root, file } = makeSession();
  try {
    const tailed = await reduceSessionSummary(file, {
      maxBytes: 1,
      tailBytes: fs.statSync(file).size - 1,
    });
    assert.equal(tailed.lastUser, "latest question");
    assert.equal(tailed.lastAssistant, "latest answer");
    assert.ok(tailed.messages >= 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("reduceSessionSummary leaves project_instructions filtering to caller", async () => {
  const { root, file } = makeSession({ includeProjectInstructions: true });
  try {
    const raw = await reduceSessionSummary(file);
    assert.ok(String(raw.lastUser).startsWith("<project_instructions"));
    const skipped = await reduceSessionSummary(file, {
      skipUserText: (text) => text.trimStart().startsWith("<project_instructions"),
    });
    assert.equal(skipped.lastUser, "latest question");
    assert.equal(skipped.firstUser, "first question");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("reduceSessionSummary falls back to filename sessionId and returns null on read failure", async () => {
  const { root, file } = makeSession({ id: "" });
  try {
    const summary = await reduceSessionSummary(file);
    assert.equal(summary.sessionId, SESSION_ID);
    assert.equal(await reduceSessionSummary(path.join(root, "missing.jsonl")), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
