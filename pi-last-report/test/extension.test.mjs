import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import extension from "../extensions/pi-last-report.ts";
import { slugOf } from "../src/last-report.mjs";

const SESSION_ID = "11111111-2222-3333-4444-555555555555";
const SESSION_ID_B = "bbbbbbbb-1111-2222-3333-444444444444";
const OWN_ID = "99999999-8888-7777-6666-555555555555";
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
const thinkingBlock = (text) => ({ type: "thinking", thinking: text });
const toolCallBlock = () => ({ type: "toolCall", id: "tc1", name: "bash", arguments: {} });
const compaction = (id, parentId) => ({ type: "compaction", id, parentId, timestamp: T, summary: "摘要" });

let registered = null;
extension({
  registerTool(def) {
    registered = def;
  },
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lastreport-ext-"));
  const agent = path.join(dir, "agent");
  fs.mkdirSync(path.join(agent, "sessions"), { recursive: true });
  return { dir, agent };
}

function writeSession(agent, slug, fileName, entries, gzip = false) {
  const slugDir = path.join(agent, "sessions", slug);
  fs.mkdirSync(slugDir, { recursive: true });
  const file = path.join(slugDir, fileName);
  const text = `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`;
  fs.writeFileSync(file, gzip ? zlib.gzipSync(text) : text);
  return file;
}

function ctxFor({ cwd, sessionId = OWN_ID, sessionFile = path.join(os.tmpdir(), `own-${OWN_ID}.jsonl`) }) {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => sessionFile,
      getCwd: () => cwd,
    },
  };
}

async function run(agent, dir, params, ctxOpts = {}) {
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  try {
    const ctx = ctxFor({ cwd: dir, ...ctxOpts });
    return await registered.execute("call-1", params, undefined, undefined, ctx);
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
  }
}

const baseEntries = (text = "正式汇报第一行\n第二行") => [
  header(),
  user("u1", null, "q"),
  assistant("a1", "u1", { blocks: [thinkingBlock("内部"), textBlock(text)] }),
];

test("tool is deferred, read-only and named last_report", () => {
  assert.equal(registered.name, "last_report");
  assert.equal(registered.exposure, "deferred");
  assert.equal(registered.annotations.readOnlyHint, true);
  assert.equal(registered.annotations.destructiveHint, false);
});

test("plain content writes only report text, details carry metadata", async () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, baseEntries());
    const r = await run(agent, dir, { session: file });
    assert.equal(r.isError, undefined);
    assert.equal(r.content[0].text, "正式汇报第一行\n第二行");
    assert.equal(r.details.ok, true);
    assert.equal(r.details.sessionId, SESSION_ID);
    assert.equal(r.details.sessionFile, file);
    assert.equal(r.details.entryId, "a1");
    assert.equal(r.details.stopReason, "stop");
    assert.equal(r.details.turnIndex, 1);
    assert.equal(r.details.truncated, false);
    assert.equal(r.details.truncatedStop, false);
    assert.equal(r.details.staleAfterCompaction, false);
    assert.equal(r.details.skippedTail, 0);
    assert.equal(r.details.badLines, 0);
    assert.deepEqual(r.details.warnings, []);
    assert.equal(r.details.textBytes, Buffer.byteLength("正式汇报第一行\n第二行", "utf8"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("toolUse-only fixture is no_report with isError", async () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(),
      user("u1", null, "q"),
      assistant("a1", "u1", { stopReason: "toolUse", blocks: [toolCallBlock()] }),
    ]);
    const r = await run(agent, dir, { session: file });
    assert.equal(r.isError, true);
    assert.equal(r.details.ok, false);
    assert.equal(r.details.reason, "no_report");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("error-only tail without earlier stop is no_report", async () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(),
      user("u1", null, "q"),
      assistant("a1", "u1", { stopReason: "error", blocks: [] }),
    ]);
    const r = await run(agent, dir, { session: file });
    assert.equal(r.isError, true);
    assert.equal(r.details.reason, "no_report");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid params are rejected before IO", async () => {
  const { dir, agent } = setup();
  try {
    for (const params of [{ pick: 0 }, { pick: "abc" }, { truncate: "middle" }, { maxBytes: -1 }, { maxBytes: 1.5 }]) {
      const r = await run(agent, dir, params);
      assert.equal(r.isError, true, JSON.stringify(params));
      assert.equal(r.details.reason, "invalid_params");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("session not found and ambiguous prefix", async () => {
  const { dir, agent } = setup();
  try {
    writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, baseEntries("甲"));
    writeSession(agent, "--tmp-demo--", `2026-01-02T00-00-00-000Z_${SESSION_ID_B}.jsonl`, baseEntries("乙"));
    const missing = await run(agent, dir, { session: "deadbeef" });
    assert.equal(missing.isError, true);
    assert.equal(missing.details.reason, "session_not_found");
    const ambiguous = await run(agent, dir, { session: "2026-01" });
    assert.equal(ambiguous.isError, true);
    assert.equal(ambiguous.details.reason, "session_ambiguous");
    assert.equal(ambiguous.details.candidates.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("maxBytes truncates on UTF-8 boundaries for head and tail", async () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, baseEntries("A😀B"));
    const head = await run(agent, dir, { session: file, maxBytes: 2 });
    assert.equal(head.details.truncated, true);
    assert.equal(head.details.textBytes, 6);
    assert.equal(head.details.text, "A\n…[truncated 5 bytes]");
    assert.equal(head.content[0].text.includes("\uFFFD"), false);
    assert.ok(head.details.warnings.includes("truncatedBytes=5"));
    assert.match(head.content[0].text, /pi-last-report warnings:/);

    const tail = await run(agent, dir, { session: file, maxBytes: 2, truncate: "tail" });
    assert.equal(tail.details.truncated, true);
    assert.equal(tail.details.text, "…[truncated 5 bytes]\nB");
    assert.equal(tail.details.text.includes("\uFFFD"), false);

    const unlimited = await run(agent, dir, { session: file, maxBytes: 0 });
    assert.equal(unlimited.details.truncated, false);
    assert.equal(unlimited.details.text, "A😀B");
    assert.equal(unlimited.content[0].text, "A😀B");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("length warning default vs strict rejection", async () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(),
      user("u1", null, "q"),
      assistant("a1", "u1", { stopReason: "length", blocks: [textBlock("截断正文")] }),
    ]);
    const loose = await run(agent, dir, { session: file });
    assert.equal(loose.isError, undefined);
    assert.equal(loose.details.truncatedStop, true);
    assert.ok(loose.details.warnings.includes("stopReason=length"));
    assert.match(loose.content[0].text, /stopReason=length/);
    const strict = await run(agent, dir, { session: file, strict: true });
    assert.equal(strict.isError, true);
    assert.equal(strict.details.reason, "only_degraded");
    const combined = await run(agent, dir, { session: file, strict: true, allowDegraded: true });
    assert.equal(combined.isError, true);
    assert.equal(combined.details.reason, "only_degraded");
    assert.doesNotMatch(combined.content[0].text, /截断正文/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("compaction staleness warning vs strict rejection", async () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(),
      user("u1", null, "q"),
      assistant("a1", "u1", { blocks: [textBlock("压缩前汇报")] }),
      compaction("c1", "a1"),
    ]);
    const loose = await run(agent, dir, { session: file });
    assert.equal(loose.details.staleAfterCompaction, true);
    assert.equal(loose.details.compactionAt, "c1");
    assert.match(loose.content[0].text, /staleAfterCompaction/);
    const strict = await run(agent, dir, { session: file, strict: true });
    assert.equal(strict.isError, true);
    assert.equal(strict.details.reason, "stale_after_compaction");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("allowDegraded outputs degraded text and marks details", async () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(),
      user("u1", null, "q"),
      assistant("a1", "u1", { stopReason: "aborted", blocks: [textBlock("降级正文")] }),
    ]);
    const denied = await run(agent, dir, { session: file });
    assert.equal(denied.isError, true);
    assert.equal(denied.details.reason, "only_degraded");
    const allowed = await run(agent, dir, { session: file, allowDegraded: true });
    assert.equal(allowed.isError, undefined);
    assert.equal(allowed.details.degraded, true);
    assert.equal(allowed.details.text, "降级正文");
    assert.ok(allowed.details.warnings.includes("degraded:aborted"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid session header maps to io_error", async () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      user("u1", null, "not a session header"),
    ]);
    const r = await run(agent, dir, { session: file });
    assert.equal(r.isError, true);
    assert.equal(r.details.reason, "io_error");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pick selects the Nth formal report from the end", async () => {
  const { dir, agent } = setup();
  try {
    const file = writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(),
      user("u1", null, "q"),
      assistant("a1", "u1", { blocks: [textBlock("第一轮")] }),
      assistant("a2", "a1", { blocks: [textBlock("第二轮")] }),
    ]);
    const r = await run(agent, dir, { session: file, pick: 2 });
    assert.equal(r.details.text, "第一轮");
    assert.equal(r.details.entryId, "a1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("tail incomplete hint is appended for partial line, abort and fork", async () => {
  const { dir, agent } = setup();
  try {
    const slugDir = path.join(agent, "sessions", "--tmp-demo--");
    fs.mkdirSync(slugDir, { recursive: true });
    const partialFile = path.join(slugDir, `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`);
    fs.writeFileSync(
      partialFile,
      [
        JSON.stringify(header()),
        JSON.stringify(user("u1", null, "q")),
        JSON.stringify(assistant("a1", "u1", { blocks: [textBlock("旧汇报")] })),
        '{"type":"message","id":"tail"',
      ].join("\n") + "\n",
    );
    const partial = await run(agent, dir, { session: partialFile });
    assert.equal(partial.details.tailMayBeIncomplete, true);
    assert.ok(partial.details.tailSignals.includes("incompleteTail"));
    assert.match(partial.content[0].text, /旧汇报/);
    assert.match(partial.content[0].text, /pi-last-report hint:/);
    assert.match(partial.content[0].text, /incompleteTail/);

    const abortFile = writeSession(agent, "--tmp-demo--", `2026-01-02T00-00-00-000Z_${SESSION_ID_B}.jsonl`, [
      header(SESSION_ID_B),
      user("u1", null, "q"),
      assistant("a1", "u1", { blocks: [textBlock("更早汇报")] }),
      user("u2", "a1", "继续"),
      assistant("a2", "u2", { stopReason: "aborted", blocks: [] }),
    ]);
    const aborted = await run(agent, dir, { session: abortFile });
    assert.equal(aborted.details.tailMayBeIncomplete, true);
    assert.ok(aborted.details.tailSignals.includes("tailStopReason=aborted"));
    assert.match(aborted.content[0].text, /最新信息可能不在这条汇报里/);

    const forkFile = writeSession(agent, "--tmp-demo--", `2026-01-03T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(),
      user("u1", null, "q"),
      assistant("abandoned", "u1", { blocks: [textBlock("旧分支汇报")] }),
      assistant("leaf", "u1", { blocks: [textBlock("当前分支汇报")] }),
    ]);
    const forked = await run(agent, dir, { session: forkFile });
    assert.equal(forked.details.tailMayBeIncomplete, true);
    assert.ok(forked.details.tailSignals.includes("branchForkOrRollback"));
    assert.match(forked.content[0].text, /branchForkOrRollback/);

    const clean = await run(agent, dir, {
      session: writeSession(agent, "--tmp-demo--", `2026-01-04T00-00-00-000Z_${SESSION_ID}.jsonl`, baseEntries("完整")),
    });
    assert.equal(clean.details.tailMayBeIncomplete, false);
    assert.deepEqual(clean.details.tailSignals, []);
    assert.equal(clean.content[0].text, "完整");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cwd picks the latest session in slug dir; .jsonl.gz is transparent", async () => {
  const { dir, agent } = setup();
  try {
    const project = path.join(dir, "project");
    fs.mkdirSync(project, { recursive: true });
    const slug = slugOf(project);
    const oldFile = writeSession(agent, slug, `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, baseEntries("旧会话"));
    const newFile = writeSession(agent, slug, `2026-01-02T00-00-00-000Z_${SESSION_ID_B}.jsonl.gz`, baseEntries("新会话"), true);
    fs.utimesSync(oldFile, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    fs.utimesSync(newFile, new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));
    const explicit = await run(agent, dir, { cwd: project });
    assert.equal(explicit.details.text, "新会话");
    const implicit = await run(agent, dir, {}, { cwd: project });
    assert.equal(implicit.details.text, "新会话");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("self session is never returned: id, path, header id and cwd latest", async () => {
  const { dir, agent } = setup();
  try {
    const project = path.join(dir, "project");
    fs.mkdirSync(project, { recursive: true });
    const slug = slugOf(project);
    const ownFile = writeSession(agent, slug, `2026-01-03T00-00-00-000Z_${OWN_ID}.jsonl`, [
      header(OWN_ID),
      assistant("a1", null, { blocks: [textBlock("自己的汇报")] }),
    ]);
    // 显式 id 前缀命中自己
    const byId = await run(agent, dir, { session: "99999999" }, { sessionId: OWN_ID, sessionFile: ownFile });
    assert.equal(byId.isError, true);
    assert.equal(byId.details.reason, "self_session");
    // 显式路径命中自己
    const byPath = await run(agent, dir, { session: ownFile }, { sessionId: OWN_ID, sessionFile: ownFile });
    assert.equal(byPath.isError, true);
    assert.equal(byPath.details.reason, "self_session");
    // cwd 最新只有自己 → self_session
    const onlySelf = await run(agent, dir, { cwd: project }, { sessionId: OWN_ID, sessionFile: ownFile });
    assert.equal(onlySelf.isError, true);
    assert.equal(onlySelf.details.reason, "self_session");
    // 有别的会话时，cwd 最新跳过自己取更早的别的会话
    const otherFile = writeSession(agent, slug, `2026-01-02T00-00-00-000Z_${SESSION_ID_B}.jsonl`, baseEntries("别人的汇报"));
    fs.utimesSync(otherFile, new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));
    fs.utimesSync(ownFile, new Date("2026-01-03T00:00:00Z"), new Date("2026-01-03T00:00:00Z"));
    const other = await run(agent, dir, { cwd: project }, { sessionId: OWN_ID, sessionFile: ownFile });
    assert.equal(other.isError, undefined);
    assert.equal(other.details.text, "别人的汇报");
    // 文件名不是 ownId 但头部 id 是 → 头部兜底拒绝
    const spoof = writeSession(agent, slug, `2026-01-04T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(OWN_ID),
      assistant("a1", null, { blocks: [textBlock("伪装")] }),
    ]);
    const byHeader = await run(agent, dir, { session: spoof }, { sessionId: OWN_ID, sessionFile: ownFile });
    assert.equal(byHeader.isError, true);
    assert.equal(byHeader.details.reason, "self_session");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bad lines are counted and warned without crashing", async () => {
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
    const r = await run(agent, dir, { session: file });
    assert.equal(r.isError, undefined);
    assert.equal(r.details.text, "好正文");
    assert.equal(r.details.badLines, 2);
    assert.ok(r.details.warnings.includes("badLines=2"));
    assert.match(r.content[0].text, /badLines=2/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
