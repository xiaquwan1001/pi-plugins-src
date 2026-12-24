import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { slugOf } from "../src/last-report.mjs";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "lastreport.mjs");
const SESSION_ID = "11111111-2222-3333-4444-555555555555";
const SESSION_ID_B = "bbbbbbbb-1111-2222-3333-444444444444";
const T = "2026-01-01T00:00:01.000Z";

const header = (id = SESSION_ID) => ({
  type: "session",
  version: 3,
  id,
  timestamp: "2026-01-01T00:00:00.000Z",
  cwd: "/tmp/demo",
});
const user = (id, parentId, text) => ({
  type: "message",
  id,
  parentId,
  timestamp: T,
  message: { role: "user", content: [{ type: "text", text }] },
});
const assistant = (id, parentId, { stopReason = "stop", blocks = [] } = {}) => ({
  type: "message",
  id,
  parentId,
  timestamp: T,
  message: { role: "assistant", stopReason, model: "m1", provider: "p1", content: blocks },
});
const textBlock = (text) => ({ type: "text", text });
const toolCallBlock = () => ({ type: "toolCall", id: "tc1", name: "bash", arguments: {} });
const compaction = (id, parentId) => ({ type: "compaction", id, parentId, timestamp: T, summary: "摘要" });

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lastreport-cli-"));
  const agent = path.join(dir, "agent");
  fs.mkdirSync(path.join(agent, "sessions"), { recursive: true });
  return { dir, agent };
}

function envFor(agent, dir, extra = {}) {
  const env = {
    ...process.env,
    HOME: dir,
    PI_CODING_AGENT_DIR: agent,
    ...extra,
  };
  if (!("PI_SESSION_FILE" in extra)) delete env.PI_SESSION_FILE;
  if (!("PI_SESSION_ID" in extra)) delete env.PI_SESSION_ID;
  return env;
}

function writeSession(agent, slug, fileName, entries) {
  const slugDir = path.join(agent, "sessions", slug);
  fs.mkdirSync(slugDir, { recursive: true });
  const file = path.join(slugDir, fileName);
  fs.writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  return file;
}

function runCli(args, { agent, dir, extraEnv = {}, cwd } = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    timeout: 15000,
    env: envFor(agent, dir, extraEnv),
    cwd,
  });
}

const baseEntries = (text = "正式汇报第一行\n第二行") => [
  header(),
  user("u1", null, "q"),
  assistant("a1", "u1", { blocks: [{ type: "thinking", thinking: "内部" }, textBlock(text)] }),
];

test("CLI plain output writes only report text to stdout", () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, baseEntries());
    const r = runCli(["--session", file], { agent, dir });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "正式汇报第一行\n第二行\n");
    assert.equal(r.stderr, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI --json returns structured fields", () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, baseEntries());
    const r = runCli(["--session", file, "--json"], { agent, dir });
    assert.equal(r.status, 0);
    const data = JSON.parse(r.stdout);
    assert.equal(data.ok, true);
    assert.equal(data.text, "正式汇报第一行\n第二行");
    assert.equal(data.sessionId, SESSION_ID);
    assert.equal(data.sessionFile, file);
    assert.equal(data.entryId, "a1");
    assert.equal(data.stopReason, "stop");
    assert.equal(data.turnIndex, 1);
    assert.equal(data.truncated, false);
    assert.equal(data.truncatedStop, false);
    assert.equal(data.staleAfterCompaction, false);
    assert.equal(data.skippedTail, 0);
    assert.equal(data.badLines, 0);
    assert.deepEqual(data.warnings, []);
    assert.equal(data.textBytes, Buffer.byteLength("正式汇报第一行\n第二行", "utf8"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI toolUse-only fixture exits 3 with empty stdout", () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(),
      user("u1", null, "q"),
      assistant("a1", "u1", { stopReason: "toolUse", blocks: [toolCallBlock()] }),
    ]);
    const plain = runCli(["--session", file], { agent, dir });
    assert.equal(plain.status, 3);
    assert.equal(plain.stdout, "");
    assert.match(plain.stderr, /no_report/);
    const asJson = runCli(["--session", file, "--json"], { agent, dir });
    assert.equal(asJson.status, 3);
    const data = JSON.parse(asJson.stdout);
    assert.equal(data.ok, false);
    assert.equal(data.reason, "no_report");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI error-only tail without earlier stop exits 3", () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(),
      user("u1", null, "q"),
      assistant("a1", "u1", { stopReason: "error", blocks: [] }),
    ]);
    const r = runCli(["--session", file], { agent, dir });
    assert.equal(r.status, 3);
    assert.equal(r.stdout, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI usage errors exit 2", () => {
  const { dir, agent } = setup();
  try {
    for (const args of [["--nope"], ["--pick", "0"], ["--pick", "abc"], ["--truncate", "middle"], ["--max-bytes", "-1"]]) {
      const r = runCli(args, { agent, dir });
      assert.equal(r.status, 2, `args=${args.join(" ")}`);
      assert.equal(r.stdout, "");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI session not found and ambiguous prefix exit 4", () => {
  const { dir, agent } = setup();
  try {
    writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, baseEntries("甲"));
    writeSession(agent, "--tmp-demo--", `2026-01-02T00-00-00-000Z_${SESSION_ID_B}.jsonl`, baseEntries("乙"));
    const missing = runCli(["--session", "deadbeef", "--json"], { agent, dir });
    assert.equal(missing.status, 4);
    assert.equal(JSON.parse(missing.stdout).reason, "session_not_found");
    const ambiguous = runCli(["--session", "2026-01", "--json"], { agent, dir });
    assert.equal(ambiguous.status, 4);
    const data = JSON.parse(ambiguous.stdout);
    assert.equal(data.reason, "session_ambiguous");
    assert.equal(data.candidates.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI --max-bytes truncates on UTF-8 boundaries for head and tail", () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, baseEntries("A😀B"));
    const head = runCli(["--session", file, "--json", "--max-bytes", "2"], { agent, dir });
    assert.equal(head.status, 0);
    const headData = JSON.parse(head.stdout);
    assert.equal(headData.truncated, true);
    assert.equal(headData.textBytes, 6);
    assert.equal(headData.text, "A\n…[truncated 5 bytes]");
    assert.equal(headData.text.includes("\uFFFD"), false);

    const tail = runCli(["--session", file, "--json", "--max-bytes", "2", "--truncate", "tail"], { agent, dir });
    assert.equal(tail.status, 0);
    const tailData = JSON.parse(tail.stdout);
    assert.equal(tailData.truncated, true);
    assert.equal(tailData.text, "…[truncated 5 bytes]\nB");
    assert.equal(tailData.text.includes("\uFFFD"), false);

    const unlimited = runCli(["--session", file, "--json", "--max-bytes", "0"], { agent, dir });
    assert.equal(unlimited.status, 0);
    const unlimitedData = JSON.parse(unlimited.stdout);
    assert.equal(unlimitedData.truncated, false);
    assert.equal(unlimitedData.text, "A😀B");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI length warning default vs --strict exit 3", () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(),
      user("u1", null, "q"),
      assistant("a1", "u1", { stopReason: "length", blocks: [textBlock("截断正文")] }),
    ]);
    const loose = runCli(["--session", file, "--json"], { agent, dir });
    assert.equal(loose.status, 0);
    const data = JSON.parse(loose.stdout);
    assert.equal(data.truncatedStop, true);
    assert.ok(data.warnings.includes("stopReason=length"));
    assert.match(loose.stderr, /stopReason=length/);
    const strict = runCli(["--session", file, "--strict"], { agent, dir });
    assert.equal(strict.status, 3);
    assert.equal(strict.stdout, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI compaction staleness warning vs --strict exit 3", () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(),
      user("u1", null, "q"),
      assistant("a1", "u1", { blocks: [textBlock("压缩前汇报")] }),
      compaction("c1", "a1"),
    ]);
    const loose = runCli(["--session", file, "--json"], { agent, dir });
    assert.equal(loose.status, 0);
    const data = JSON.parse(loose.stdout);
    assert.equal(data.staleAfterCompaction, true);
    assert.equal(data.compactionAt, "c1");
    assert.match(loose.stderr, /staleAfterCompaction/);
    const strict = runCli(["--session", file, "--strict"], { agent, dir });
    assert.equal(strict.status, 3);
    assert.equal(strict.stdout, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI --allow-degraded outputs degraded text and marks JSON", () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(),
      user("u1", null, "q"),
      assistant("a1", "u1", { stopReason: "aborted", blocks: [textBlock("降级正文")] }),
    ]);
    const denied = runCli(["--session", file], { agent, dir });
    assert.equal(denied.status, 3);
    assert.equal(denied.stdout, "");
    const allowed = runCli(["--session", file, "--allow-degraded", "--json"], { agent, dir });
    assert.equal(allowed.status, 0);
    const data = JSON.parse(allowed.stdout);
    assert.equal(data.ok, true);
    assert.equal(data.degraded, true);
    assert.equal(data.text, "降级正文");
    assert.ok(data.warnings.includes("degraded:aborted"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI invalid session header exits 1", () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      user("u1", null, "not a session header"),
    ]);
    const r = runCli(["--session", file, "--json"], { agent, dir });
    assert.equal(r.status, 1);
    const data = JSON.parse(r.stdout);
    assert.equal(data.ok, false);
    assert.equal(data.reason, "io_error");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI --pick selects earlier formal report", () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(),
      user("u1", null, "q"),
      assistant("a1", "u1", { blocks: [textBlock("第一轮")] }),
      assistant("a2", "a1", { blocks: [textBlock("第二轮")] }),
    ]);
    const r = runCli(["--session", file, "--pick", "2", "--json"], { agent, dir });
    assert.equal(r.status, 0);
    const data = JSON.parse(r.stdout);
    assert.equal(data.text, "第一轮");
    assert.equal(data.entryId, "a1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI --cwd and default cwd resolve the latest session in the slug directory", () => {
  const { dir, agent } = setup();
  try {
    const project = path.join(dir, "project");
    fs.mkdirSync(project, { recursive: true });
    const slug = slugOf(project);
    const oldFile = writeSession(agent, slug, `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, baseEntries("旧会话"));
    const newFile = writeSession(agent, slug, `2026-01-02T00-00-00-000Z_${SESSION_ID_B}.jsonl`, baseEntries("新会话"));
    fs.utimesSync(oldFile, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    fs.utimesSync(newFile, new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));
    const explicit = runCli(["--cwd", project, "--json"], { agent, dir });
    assert.equal(explicit.status, 0);
    assert.equal(JSON.parse(explicit.stdout).text, "新会话");
    const implicit = runCli(["--json"], { agent, dir, cwd: project });
    assert.equal(implicit.status, 0);
    assert.equal(JSON.parse(implicit.stdout).text, "新会话");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI bad line is counted and warned without crashing", () => {
  const { dir, agent } = setup();
  try {
    const slugDir = path.join(agent, "sessions", "--tmp-demo--");
    fs.mkdirSync(slugDir, { recursive: true });
    const file = path.join(slugDir, `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`);
    const lines = [
      JSON.stringify(header()),
      JSON.stringify(user("u1", null, "q")),
      "{broken line",
      JSON.stringify(assistant("a1", "u1", { blocks: [textBlock("好正文")] })),
      '{"partial":',
    ];
    fs.writeFileSync(file, `${lines.join("\n")}\n`);
    const r = runCli(["--session", file, "--json"], { agent, dir });
    assert.equal(r.status, 0);
    const data = JSON.parse(r.stdout);
    assert.equal(data.text, "好正文");
    assert.equal(data.badLines, 2);
    assert.ok(data.warnings.includes("badLines=2"));
    assert.match(r.stderr, /badLines=2/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
