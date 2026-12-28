import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspectSessionFile, lastNewlineOffset, readTailText, scanTailLines } from "../index.mjs";

function makeSession(entries = 2) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-jsonl-inspect-"));
  const file = path.join(root, "sessions", "proj", "2026-12-07T00-00-00-000Z_test.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = { type: "session", version: 3, id: "sess-1", timestamp: "2026-12-07T00:00:00.000Z", cwd: root };
  const body = [header];
  for (let i = 0; i < entries; i += 1) {
    body.push({ type: "message", id: `e${i}`, parentId: i ? `e${i - 1}` : null, timestamp: "2026-12-07T00:00:00.000Z", message: { role: "user", content: `msg-${i}` } });
  }
  fs.writeFileSync(file, body.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return { root, file };
}

test("inspectSessionFile reports missing, lines, badLines, salvageable, NUL and tailPartial", () => {
  const { root, file } = makeSession(2);
  try {
    assert.deepEqual(inspectSessionFile(path.join(root, "missing.jsonl")), { missing: true });
    let info = inspectSessionFile(file);
    assert.equal(info.missing, false);
    assert.equal(info.lines, 3);
    assert.equal(info.badLines, 0);
    assert.equal(info.tailPartial, false);
    assert.equal(info.tailFresh, false);

    const glued =
      '{"type":"message","id":"half","mess' +
      JSON.stringify({ type: "model_change", id: "m1", parentId: "e0" });
    fs.appendFileSync(file, `${glued}\n`);
    info = inspectSessionFile(file);
    assert.equal(info.badLines, 1);
    assert.equal(info.salvageable, 1);

    fs.appendFileSync(file, "\u0000\u0000\u0000\n");
    info = inspectSessionFile(file);
    assert.equal(info.nulLines, 1);
    assert.equal(info.nulOffsets.length, 3);
    assert.ok(info.nulOffsets[0] > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("inspectSessionFile tailFresh uses injected now/freshMs and scan caps truncate", () => {
  const { root, file } = makeSession(2);
  try {
    fs.appendFileSync(file, '{"type":"message","id":"x","mess');
    const stat = fs.statSync(file);
    let info = inspectSessionFile(file, { now: stat.mtimeMs + 1000, freshMs: 5000 });
    assert.equal(info.tailPartial, true);
    assert.equal(info.tailFresh, true);
    info = inspectSessionFile(file, { now: stat.mtimeMs + 6000, freshMs: 5000 });
    assert.equal(info.tailFresh, false);
    assert.equal(info.tailBytes, Buffer.byteLength('{"type":"message","id":"x","mess'));

    const capped = inspectSessionFile(file, { maxScanBytes: 10 });
    assert.equal(capped.scanned, 10);
    assert.equal(capped.truncatedScan, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("scanTailLines counts malformed/torn tail and stays UTF-8 safe across tiny chunks", () => {
  const { root, file } = makeSession(1);
  try {
    const headerSize = fs.statSync(file).size;
    fs.appendFileSync(file, `${JSON.stringify({ type: "message", id: "e2", text: "中文😀正文".repeat(50) })}\n`);
    const clean = scanTailLines(file, headerSize, { chunkBytes: 8 });
    assert.equal(clean.malformed, 0);
    assert.equal(clean.tornTail, false);
    assert.equal(clean.hasTailBytes, true);

    const torn = makeSession(1);
    try {
      const start = fs.statSync(torn.file).size;
      fs.appendFileSync(torn.file, '{"type":"message","id":"x"');
      const result = scanTailLines(torn.file, start, { chunkBytes: 4 });
      assert.equal(result.tornTail, true);
      assert.equal(result.malformed, 1);
    } finally {
      fs.rmSync(torn.root, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("readTailText returns UTF-8-safe suffix with truncatedHead and byteOffset", () => {
  const { root, file } = makeSession(1);
  try {
    fs.writeFileSync(file, `abc😀def\n`);
    const full = readTailText(file, 1024);
    assert.equal(full.text, `abc😀def\n`);
    assert.equal(full.truncatedHead, false);
    assert.equal(full.byteOffset, 0);
    const tail = readTailText(file, 4);
    assert.equal(tail.truncatedHead, true);
    assert.equal(tail.text.includes("\uFFFD"), false);
    assert.ok(tail.byteOffset > 0);
    assert.equal(Buffer.from(tail.text, "utf8").toString("utf8"), tail.text);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("lastNewlineOffset scans across window boundaries", () => {
  const { root, file } = makeSession(1);
  try {
    const content = `a\n${"x".repeat(100)}\n`;
    fs.writeFileSync(file, content);
    assert.equal(lastNewlineOffset(file, 16), content.lastIndexOf("\n"));
    assert.throws(() => lastNewlineOffset(path.join(root, "nope.jsonl")), { code: "ENOENT" });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
