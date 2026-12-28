import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SESSION_FILE_RE,
  listSessionFiles,
  sessionBucketName,
  sessionIdFromFile,
  sessionsRoot,
} from "../index.mjs";

test("SESSION_FILE_RE and sessionBucketName/sessionIdFromFile/sessionsRoot match layout rules", () => {
  assert.equal(SESSION_FILE_RE.test("a.jsonl"), true);
  assert.equal(SESSION_FILE_RE.test("a.jsonl.gz"), true);
  assert.equal(SESSION_FILE_RE.test("a.json"), false);
  assert.equal(sessionBucketName("/tmp/demo"), "--tmp-demo--");
  assert.equal(sessionBucketName("/tmp/demo/"), "--tmp-demo--");
  assert.equal(sessionBucketName("tmp/demo"), "--tmp-demo--");
  assert.equal(sessionBucketName("/tmp/win:drive"), "--tmp-win-drive--");
  assert.equal(sessionIdFromFile("/s/2026-01-01T00-00-00-000Z_abc-123.jsonl"), "abc-123");
  assert.equal(sessionIdFromFile("/s/2026-01-01T00-00-00-000Z_abc-123.jsonl.gz"), "abc-123");
  assert.equal(sessionIdFromFile("/s/plain.jsonl"), "plain");
  assert.equal(sessionsRoot("/home/u/.pi/agent"), path.join("/home/u/.pi/agent", "sessions"));
});

test("listSessionFiles applies exclusions, depth, gz option and header probe", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-jsonl-layout-"));
  try {
    const bucket = path.join(root, "sessions", "--tmp-demo--");
    const sub = path.join(bucket, "subagent-artifacts", "run-1");
    const runDir = path.join(bucket, "run-2");
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    const headerLine = `${JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/tmp/demo" })}\n`;
    const sessionFile = path.join(bucket, "2026-01-01_s1.jsonl");
    const sessionGz = path.join(bucket, "2026-01-02_s2.jsonl.gz");
    fs.writeFileSync(sessionFile, headerLine);
    fs.writeFileSync(sessionGz, headerLine);
    fs.writeFileSync(path.join(sub, "2026-01-03_s3.jsonl"), headerLine);
    fs.writeFileSync(path.join(runDir, "2026-01-04_s4.jsonl"), headerLine);
    fs.writeFileSync(path.join(bucket, "not-a-session.jsonl"), `${JSON.stringify({ type: "message" })}\n`);

    const base = listSessionFiles(path.join(root, "sessions"));
    assert.ok(base.includes(sessionFile));
    assert.ok(base.includes(path.join(bucket, "not-a-session.jsonl")));
    assert.ok(!base.includes(sessionGz));
    assert.ok(!base.some((f) => f.includes("subagent-artifacts")));
    assert.ok(base.some((f) => f.includes("run-2")));

    const withGzAndRunExcluded = listSessionFiles(path.join(root, "sessions"), {
      includeGz: true,
      excludedDirPrefixes: ["run-"],
      maxDepth: 4,
    });
    assert.ok(withGzAndRunExcluded.includes(sessionGz));
    assert.ok(!withGzAndRunExcluded.some((f) => f.includes("run-2")));

    const probed = listSessionFiles(path.join(root, "sessions"), { headerProbe: true });
    assert.ok(probed.includes(sessionFile));
    assert.ok(probed.some((f) => f.includes("run-2")));
    assert.ok(!probed.includes(path.join(bucket, "not-a-session.jsonl")));

    const shallow = listSessionFiles(path.join(root, "sessions"), { maxDepth: 1 });
    assert.ok(shallow.includes(sessionFile), "bucket sits at depth 1; its direct files are included");
    assert.ok(!shallow.some((f) => f.includes("run-2")), "nested dir below maxDepth is not descended");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
