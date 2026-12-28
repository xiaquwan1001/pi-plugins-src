import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_SESSION_HEADER_SCAN_BYTES,
  analyzeHeaderFileBasic,
  discoverHeader,
  rawJsonValueToString,
  scanTopLevelKeys,
} from "../index.mjs";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-jsonl-header-"));
}

function headerOfByteLength(len, id) {
  const prefix = `{"type":"session","version":3,"id":"${id}","cwd":"/old","pad":"`;
  const suffix = `"}`;
  const padLen = len - Buffer.byteLength(prefix + suffix);
  assert.ok(padLen >= 0, `header length ${len} too small for schema`);
  return prefix + "a".repeat(padLen) + suffix;
}

test("discoverHeader skips leading blank/malformed lines and preserves offsets", () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, "leading.jsonl");
    const content = `\n{broken json\n\n{"type":"session","version":3,"id":"lead","cwd":"/old"}\n{"type":"message"}\n`;
    fs.writeFileSync(file, content);
    const disc = discoverHeader(file);
    assert.equal(disc.status, "header");
    assert.equal(disc.header.id, "lead");
    assert.equal(disc.lineStart, content.indexOf('{"type":"session"'));
    assert.equal(disc.hadNewline, true);
    assert.equal(disc.hasTrailingNewline, true);
    assert.equal(content.slice(disc.lineStart, disc.lineEnd).startsWith('{"type":"session"'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("discoverHeader handles CRLF, missing trailing newline, empty/unparsable/scan-limit", () => {
  const dir = tmpDir();
  try {
    const crlf = path.join(dir, "crlf.jsonl");
    fs.writeFileSync(crlf, `{"type":"session","version":3,"id":"c","cwd":"/old"}\r\n{"type":"message"}\r\n`);
    const d = discoverHeader(crlf);
    assert.equal(d.status, "header");
    assert.equal(d.rawLine.toString("utf8").endsWith("\r"), true);

    const noNl = path.join(dir, "no-nl.jsonl");
    fs.writeFileSync(noNl, `{"type":"session","version":3,"id":"n","cwd":"/old"}\n{"type":"message"}`);
    assert.equal(discoverHeader(noNl).hasTrailingNewline, false);

    const empty = path.join(dir, "empty.jsonl");
    fs.writeFileSync(empty, "");
    assert.equal(discoverHeader(empty).status, "empty-file");

    const nonSession = path.join(dir, "msg.jsonl");
    fs.writeFileSync(nonSession, `{"type":"message","id":"m"}\n`);
    assert.equal(discoverHeader(nonSession).status, "unparsable-header");

    const big = path.join(dir, "big.jsonl");
    fs.writeFileSync(big, `{"type":"session","id":"big","cwd":"/old","pad":"${"a".repeat(MAX_SESSION_HEADER_SCAN_BYTES + 100)}"}\n`);
    assert.equal(discoverHeader(big).status, "header-scan-limit");

    const blankOnly = path.join(dir, "blank.jsonl");
    fs.writeFileSync(blankOnly, "\n\n   \n");
    assert.equal(discoverHeader(blankOnly).status, "unparsable-header");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("discoverHeader reads across 4KiB chunks and at the exact 1MiB limit", () => {
  const dir = tmpDir();
  try {
    for (const len of [4095, 4096, 4097, 5000]) {
      const line = headerOfByteLength(len, `h-${len}`);
      const file = path.join(dir, `h-${len}.jsonl`);
      fs.writeFileSync(file, `\n{broken json\n${line}\n{"type":"message"}\n`);
      const disc = discoverHeader(file);
      assert.equal(disc.status, "header");
      assert.equal(disc.rawLine.length, len);
      assert.equal(disc.lineStart, Buffer.byteLength("\n{broken json\n"));
      assert.equal(disc.lineEnd, disc.lineStart + len);
      assert.equal(disc.terminatorEnd, disc.lineEnd + 1);
    }
    for (const trailingNewline of [true, false]) {
      const line = headerOfByteLength(MAX_SESSION_HEADER_SCAN_BYTES, `max-${trailingNewline}`);
      const file = path.join(dir, `max-${trailingNewline}.jsonl`);
      fs.writeFileSync(file, trailingNewline ? `${line}\n` : line);
      const disc = discoverHeader(file);
      assert.equal(disc.status, "header");
      assert.equal(disc.rawLine.length, MAX_SESSION_HEADER_SCAN_BYTES);
      assert.equal(disc.hadNewline, trailingNewline);
    }
    const over = path.join(dir, "over.jsonl");
    fs.writeFileSync(over, `${headerOfByteLength(MAX_SESSION_HEADER_SCAN_BYTES + 1, "over")}\n`);
    assert.equal(discoverHeader(over).status, "header-scan-limit");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scanTopLevelKeys flags duplicate and escaped target keys but ignores escaped other keys", () => {
  const dup = scanTopLevelKeys(Buffer.from(`{"type":"session","id":"d","cwd":"/a","cwd":"/b"}`));
  assert.equal(dup.ambiguous, true);
  assert.ok(dup.ambiguousKeys.includes("cwd:duplicate-key"));
  const escaped = scanTopLevelKeys(Buffer.from(`{"type":"session","id":"e","\\u0063wd":"/a"}`));
  assert.equal(escaped.ambiguous, true);
  assert.ok(escaped.ambiguousKeys.includes("cwd:escaped-key"));
  const otherEscaped = scanTopLevelKeys(Buffer.from(`{"type":"session","id":"e","ti\\u006dle":"x","cwd":"/a"}`));
  assert.equal(otherEscaped.ambiguous, false);
  assert.equal(otherEscaped.fields.cwd.present, true);
  assert.deepEqual(rawJsonValueToString(otherEscaped.fields.cwd), { ok: true, value: "/a" });
  assert.equal(scanTopLevelKeys(Buffer.from(`[1,2]`)), null);
});

test("analyzeHeaderFileBasic reports header metadata without hashes", () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, "basic.jsonl");
    const header = `{"type":"session","version":3,"id":"sess-x","cwd":"/home/u/app","parentSession":"/p.jsonl"}`;
    fs.writeFileSync(file, `${header}\n{"type":"message"}\n`);
    const basic = analyzeHeaderFileBasic(file);
    assert.equal(basic.status, "header");
    assert.equal(basic.sessionId, "sess-x");
    assert.equal(basic.headerCwd, "/home/u/app");
    assert.equal(basic.cwdIsString, true);
    assert.equal(basic.missingHeaderCwd, false);
    assert.equal(basic.parentSession, "/p.jsonl");
    assert.equal(basic.version, 3);
    assert.equal(basic.keyAmbiguous, false);
    assert.equal("hashes" in basic, false);

    const relative = path.join(dir, "relative.jsonl");
    fs.writeFileSync(relative, `{"type":"session","version":3,"id":"rel","cwd":"relative/path"}\n`);
    const rel = analyzeHeaderFileBasic(relative);
    assert.equal(rel.cwdIsString, false);
    assert.equal(rel.missingHeaderCwd, true);
    assert.equal(rel.headerCwd, undefined);

    const dup = path.join(dir, "dup.jsonl");
    fs.writeFileSync(dup, `{"type":"session","version":3,"id":"dup","cwd":"/a","cwd":"/b"}\n`);
    const dupAnalysis = analyzeHeaderFileBasic(dup);
    assert.equal(dupAnalysis.keyAmbiguous, true);
    assert.ok(dupAnalysis.ambiguousKeys.includes("cwd:duplicate-key"));

    assert.throws(() => analyzeHeaderFileBasic(path.join(dir, "missing.jsonl")), { code: "ENOENT" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
