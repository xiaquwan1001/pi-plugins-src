import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  SESSION_JSONL_API_VERSION,
  extractMessageText,
  parseEntries,
  readSessionEntries,
  salvageLine,
  textOfContent,
  truncateUtf8,
} from "../index.mjs";

const SESSION_ID = "11111111-2222-3333-4444-555555555555";
const header = (id = SESSION_ID) => ({ type: "session", version: 3, id, cwd: "/tmp/demo" });

test("API version is 1", () => {
  assert.equal(SESSION_JSONL_API_VERSION, 1);
});

test("parseEntries skips bad lines, empty lines and partial tail without throwing", () => {
  const lines = [
    JSON.stringify(header()),
    "",
    JSON.stringify({ type: "message", id: "m1" }),
    "{not valid json",
    "[]",
    JSON.stringify({ type: "message", id: "m2" }),
    '{"type":"message","id":"tail"',
  ];
  const parsed = parseEntries(lines.join("\n"));
  assert.equal(parsed.badLines, 3);
  assert.equal(parsed.entries.length, 3);
  assert.equal(parsed.incompleteTail, true);
  assert.equal("salvageable" in parsed, false);
});

test("parseEntries opts.salvage counts salvageable glued lines", () => {
  const glued =
    '{"type":"message","id":"half","mess' +
    JSON.stringify({ type: "thinking_level_change", id: "t1", parentId: "e0" });
  const parsed = parseEntries(`${JSON.stringify(header())}\n${glued}\n`, { salvage: true });
  assert.equal(parsed.badLines, 1);
  assert.equal(parsed.salvageable, 1);
  assert.equal(parsed.entries.length, 1);
});

test("salvageLine rescues trailing complete entry or returns null", () => {
  const glued =
    '{"type":"message","id":"half","mess' +
    JSON.stringify({ type: "thinking_level_change", id: "t1", parentId: "e0", thinkingLevel: "off" });
  const rescued = salvageLine(glued);
  assert.equal(rescued.type, "thinking_level_change");
  assert.equal(rescued.id, "t1");
  assert.equal(salvageLine('{"type":"message","id":"half","mess'), null);
  assert.equal(salvageLine("plain text without json"), null);
  assert.equal(salvageLine(""), null);
});

test("textOfContent / extractMessageText join text blocks and ignore other blocks", () => {
  assert.equal(textOfContent("plain"), "plain");
  assert.equal(
    textOfContent([
      { type: "thinking", thinking: "inner" },
      { type: "text", text: "first" },
      "raw",
      { type: "text", text: "second" },
    ]),
    "first\nraw\nsecond",
  );
  assert.equal(textOfContent(null), "");
  assert.equal(extractMessageText({ content: [{ type: "text", text: "report" }] }), "report");
  assert.equal(extractMessageText(null), "");
});

test("truncateUtf8 keeps UTF-8 boundaries for head/tail and unlimited", () => {
  assert.deepEqual(truncateUtf8("A😀B", 0), { text: "A😀B", truncated: false, dropped: 0 });
  const head = truncateUtf8("A😀B", 2, "head");
  assert.equal(head.text, "A\n…[truncated 5 bytes]");
  assert.equal(head.truncated, true);
  assert.equal(head.dropped, 5);
  const tail = truncateUtf8("A😀B", 2, "tail");
  assert.equal(tail.text, "…[truncated 5 bytes]\nB");
  assert.equal(tail.text.includes("\uFFFD"), false);
  assert.deepEqual(truncateUtf8("abc", 10), { text: "abc", truncated: false, dropped: 0 });
});

test("readSessionEntries is transparent for .jsonl.gz and validates header by default", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-jsonl-parse-"));
  try {
    const good = path.join(dir, `${SESSION_ID}.jsonl.gz`);
    const body = `${JSON.stringify(header())}\n${JSON.stringify({ type: "message", id: "m1" })}\n`;
    fs.writeFileSync(good, zlib.gzipSync(body));
    const parsed = readSessionEntries(good);
    assert.equal(parsed.entries.length, 2);
    assert.equal(parsed.entries[0].type, "session");

    const noHeader = path.join(dir, "no-header.jsonl");
    fs.writeFileSync(noHeader, `${JSON.stringify({ type: "message", id: "m1" })}\n`);
    assert.throws(() => readSessionEntries(noHeader), /invalid session header/);
    const relaxed = readSessionEntries(noHeader, { requireHeader: false });
    assert.equal(relaxed.entries.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
