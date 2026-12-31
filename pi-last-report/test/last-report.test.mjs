import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  LAST_REPORT_API_VERSION,
  activeBranchEntries,
  parseEntries,
  readSessionEntries,
  resolveSession,
  selectLastReport,
  slugOf,
  truncateUtf8,
} from "../src/last-report.mjs";

const SESSION_ID = "11111111-2222-3333-4444-555555555555";
const SESSION_ID_B = "bbbbbbbb-1111-2222-3333-444444444444";
const SESSION_ID_C = "cccccccc-1111-2222-3333-444444444444";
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
const assistant = (id, parentId, { stopReason = "stop", blocks = [], model = "m1", provider = "p1" } = {}) => ({
  type: "message",
  id,
  parentId,
  timestamp: T,
  message: { role: "assistant", stopReason, model, provider, content: blocks },
});
const textBlock = (text) => ({ type: "text", text });
const thinkingBlock = (thinking) => ({ type: "thinking", thinking });
const toolCallBlock = () => ({ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "true" } });
const compaction = (id, parentId) => ({ type: "compaction", id, parentId, timestamp: T, summary: "压缩摘要" });

function tempAgent() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lastreport-core-"));
  const agent = path.join(dir, "agent");
  fs.mkdirSync(path.join(agent, "sessions"), { recursive: true });
  return { dir, agent, env: { HOME: dir, PI_CODING_AGENT_DIR: agent } };
}

function writeSession(agent, slug, fileName, entries) {
  const slugDir = path.join(agent, "sessions", slug);
  fs.mkdirSync(slugDir, { recursive: true });
  const file = path.join(slugDir, fileName);
  fs.writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  return file;
}

test("API version is 2", () => {
  assert.equal(LAST_REPORT_API_VERSION, 2);
});

test("positive: takes stop text and excludes thinking", () => {
  const result = selectLastReport([
    header(),
    user("u1", null, "问"),
    assistant("a1", "u1", {
      blocks: [thinkingBlock("内心思考"), textBlock("正式汇报正文")],
    }),
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.text, "正式汇报正文");
  assert.equal(result.entryId, "a1");
  assert.equal(result.model, "m1");
  assert.equal(result.provider, "p1");
  assert.equal(result.stopReason, "stop");
  assert.equal(result.turnIndex, 1);
  assert.equal(result.textBytes, Buffer.byteLength("正式汇报正文", "utf8"));
  assert.equal(result.truncatedStop, false);
  assert.equal(result.skippedTail, 0);
  assert.deepEqual(result.warnings, []);
});

test("pick N selects the Nth formal report from the end", () => {
  const entries = [
    header(),
    user("u1", null, "q"),
    assistant("a1", "u1", { blocks: [textBlock("第一轮汇报")] }),
    assistant("a2", "a1", { blocks: [textBlock("第二轮汇报")] }),
    assistant("a3", "a2", { blocks: [textBlock("第三轮汇报")] }),
  ];
  assert.equal(selectLastReport(entries).text, "第三轮汇报");
  assert.equal(selectLastReport(entries, { pick: 2 }).text, "第二轮汇报");
  assert.equal(selectLastReport(entries, { pick: 3 }).text, "第一轮汇报");
  const outOfRange = selectLastReport(entries, { pick: 4 });
  assert.equal(outOfRange.ok, false);
  assert.equal(outOfRange.reason, "no_report");
});

test("pick past formal reports never switches to the degraded pool", () => {
  const entries = [
    header(),
    assistant("a1", null, { blocks: [textBlock("正式")] }),
    assistant("a2", "a1", { stopReason: "toolUse", blocks: [textBlock("进度")] }),
    assistant("a3", "a2", { stopReason: "error", blocks: [textBlock("异常")] }),
  ];
  for (const allowDegraded of [true, false]) {
    const result = selectLastReport(entries, { pick: 2, allowDegraded });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "no_report");
    assert.equal(result.candidates, 1);
  }
});

test("strict cannot expose pre-compaction text, even without v1 compaction metadata", () => {
  for (const stopReason of ["stop", "toolUse"]) {
    const entries = [
      { type: "session", version: 1 },
      { type: "message", message: { role: "assistant", stopReason, content: [textBlock("旧正文")] } },
      { type: "compaction" },
    ];
    const result = selectLastReport(entries, { strict: true, allowDegraded: true });
    assert.equal(result.reason, "stale_after_compaction");
    assert.equal(result.text, undefined);
    assert.ok(result.warnings.includes("staleAfterCompaction"));
  }
});

test("strict fallback skips length, preserves degraded pick and still rejects stale text", () => {
  const opts = { strict: true, allowDegraded: true };
  const entries = [
    header(),
    assistant("a1", null, { stopReason: "aborted", blocks: [textBlock("中断")] }),
    assistant("a2", "a1", { stopReason: "toolUse", blocks: [textBlock("进度")] }),
    assistant("a3", "a2", { stopReason: "length", blocks: [textBlock("截断")] }),
  ];
  const result = selectLastReport(entries, opts);
  assert.equal(result.entryId, "a2");
  assert.equal(result.degraded, true);
  assert.deepEqual(result.warnings, ["degraded:toolUse", "skippedTail=1"]);
  assert.equal(selectLastReport(entries, { ...opts, pick: 2 }).entryId, "a1");
  const stale = selectLastReport([...entries, compaction("c", "a3")], opts);
  assert.equal(stale.reason, "stale_after_compaction");
  assert.ok(stale.warnings.includes("staleAfterCompaction"));
  assert.equal(stale.text, undefined);
});

test("never selects compaction/branch_summary/custom_message/system/toolResult", () => {
  const entries = [
    header(),
    user("u1", null, "q"),
    { type: "message", id: "s1", parentId: "u1", timestamp: T, message: { role: "system", content: "系统" } },
    {
      type: "message",
      id: "tr1",
      parentId: "s1",
      timestamp: T,
      message: { role: "toolResult", content: [{ type: "text", text: "工具结果" }] },
    },
    { type: "branch_summary", id: "bs1", parentId: "tr1", timestamp: T, summary: "分支摘要" },
    { type: "custom_message", id: "cm1", parentId: "bs1", timestamp: T, content: "扩展注入" },
    assistant("a1", "cm1", { blocks: [textBlock("真正的汇报")] }),
  ];
  const result = selectLastReport(entries);
  assert.equal(result.ok, true);
  assert.equal(result.text, "真正的汇报");
  assert.equal(result.entryId, "a1");
});

test("backtracks past error/aborted/toolUse tail and reports skippedTail", () => {
  const entries = [
    header(),
    user("u1", null, "q"),
    assistant("a1", "u1", { blocks: [textBlock("更早的正式汇报")] }),
    assistant("a2", "a1", { stopReason: "error", blocks: [] }),
    assistant("a3", "a2", { stopReason: "aborted", blocks: [] }),
    assistant("a4", "a3", {
      stopReason: "toolUse",
      blocks: [thinkingBlock("还在想"), toolCallBlock(), textBlock("工具轮附带文字")],
    }),
  ];
  const result = selectLastReport(entries);
  assert.equal(result.ok, true);
  assert.equal(result.text, "更早的正式汇报");
  assert.equal(result.entryId, "a1");
  assert.equal(result.skippedTail, 3);
  assert.deepEqual(result.skippedStopReasons, ["error", "aborted", "toolUse"]);
  assert.ok(result.warnings.includes("skippedTail=3"));
});

test("toolUse with text only is not a report unless allowDegraded", () => {
  const entries = [
    header(),
    user("u1", null, "q"),
    assistant("a1", "u1", { stopReason: "toolUse", blocks: [toolCallBlock(), textBlock("工具轮文字")] }),
  ];
  const strictOut = selectLastReport(entries);
  assert.equal(strictOut.ok, false);
  assert.equal(strictOut.reason, "only_degraded");
  assert.equal(strictOut.candidates, 1);
  const degraded = selectLastReport(entries, { allowDegraded: true });
  assert.equal(degraded.ok, true);
  assert.equal(degraded.text, "工具轮文字");
  assert.equal(degraded.degraded, true);
  assert.ok(degraded.warnings.includes("degraded:toolUse"));
});

test("aborted with attached text is not mistaken for a formal report", () => {
  const entries = [
    header(),
    user("u1", null, "q"),
    assistant("a1", "u1", { stopReason: "aborted", blocks: [textBlock("中断前吐出的半截")] }),
  ];
  const result = selectLastReport(entries);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "only_degraded");
});

test("error empty tail without earlier stop is no_report", () => {
  const entries = [header(), user("u1", null, "q"), assistant("a1", "u1", { stopReason: "error", blocks: [] })];
  const result = selectLastReport(entries);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no_report");
});

test("stopReason=length is accepted with warning by default, rejected under strict", () => {
  const entries = [
    header(),
    user("u1", null, "q"),
    assistant("a1", "u1", { stopReason: "length", blocks: [textBlock("被截断的正文")] }),
  ];
  const result = selectLastReport(entries);
  assert.equal(result.ok, true);
  assert.equal(result.truncatedStop, true);
  assert.ok(result.warnings.includes("stopReason=length"));
  const strictOut = selectLastReport(entries, { strict: true });
  assert.equal(strictOut.ok, false);
});

test("compaction after report marks staleAfterCompaction and strict rejects", () => {
  const entries = [
    header(),
    user("u1", null, "q"),
    assistant("a1", "u1", { blocks: [textBlock("压缩前的汇报")] }),
    compaction("c1", "a1"),
  ];
  const result = selectLastReport(entries);
  assert.equal(result.ok, true);
  assert.equal(result.text, "压缩前的汇报");
  assert.equal(result.staleAfterCompaction, true);
  assert.equal(result.compactionAt, "c1");
  assert.ok(result.warnings.includes("staleAfterCompaction"));
  const strictOut = selectLastReport(entries, { strict: true });
  assert.equal(strictOut.ok, false);
  assert.equal(strictOut.reason, "stale_after_compaction");
});

test("active branch excludes abandoned sibling with a report", () => {
  const entries = [
    header(),
    user("u1", null, "q"),
    assistant("abandoned", "u1", { blocks: [textBlock("被放弃分支的汇报")] }),
    assistant("leaf", "u1", { stopReason: "toolUse", blocks: [toolCallBlock()] }),
  ];
  const branch = activeBranchEntries(entries);
  assert.deepEqual(
    branch.map((e) => e.id),
    ["u1", "leaf"],
  );
  const result = selectLastReport(entries);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no_report");
});

test("tail signals: normal session is clean, aborted/unfinished/fork tails are flagged", () => {
  const normal = selectLastReport([
    header(),
    user("u1", null, "q"),
    assistant("a1", "u1", { blocks: [textBlock("完整汇报")] }),
  ]);
  assert.deepEqual(normal.tailSignals, []);

  const aborted = selectLastReport([
    header(),
    user("u1", null, "q"),
    assistant("a1", "u1", { blocks: [textBlock("更早汇报")] }),
    user("u2", "a1", "继续"),
    assistant("a2", "u2", { stopReason: "aborted", blocks: [] }),
  ]);
  assert.ok(aborted.tailSignals.includes("tailStopReason=aborted"));

  const unfinished = selectLastReport([
    header(),
    user("u1", null, "q"),
    assistant("a1", "u1", { blocks: [textBlock("更早汇报")] }),
    user("u2", "a1", "还没回复"),
  ]);
  assert.ok(unfinished.tailSignals.includes("unfinishedTail"));

  const forked = selectLastReport([
    header(),
    user("u1", null, "q"),
    assistant("abandoned", "u1", { blocks: [textBlock("旧分支")] }),
    assistant("leaf", "u1", { blocks: [textBlock("当前分支")] }),
  ]);
  assert.ok(forked.tailSignals.includes("branchForkOrRollback"));
});

test("tail signals: dangling parent marks branchBroken", () => {
  const result = selectLastReport([
    header(),
    user("u1", null, "q"),
    assistant("leaf", "missing-parent", { blocks: [textBlock("孤立尾节点")] }),
  ]);
  assert.ok(result.tailSignals.includes("branchBroken"));
});

test("v1 linear format without id/parentId still works", () => {
  const entries = [
    header(),
    { type: "message", timestamp: T, message: { role: "user", content: "q" } },
    {
      type: "message",
      timestamp: T,
      message: { role: "assistant", stopReason: "stop", content: [textBlock("v1 汇报")] },
    },
  ];
  assert.equal(activeBranchEntries(entries).length, 3);
  const result = selectLastReport(entries);
  assert.equal(result.ok, true);
  assert.equal(result.text, "v1 汇报");
});

test("whitespace-only text block is not a report", () => {
  const entries = [
    header(),
    user("u1", null, "q"),
    assistant("a1", "u1", { blocks: [thinkingBlock("思考"), textBlock("   \n\t ")] }),
  ];
  const result = selectLastReport(entries);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no_report");
});

test("parseEntries skips bad lines and trailing partial line without throwing", () => {
  const lines = [
    JSON.stringify(header()),
    JSON.stringify(user("u1", null, "q")),
    "{not valid json",
    JSON.stringify(assistant("a1", "u1", { blocks: [textBlock("仍然能取到")] })),
    '{"type":"message","id":"tail","parentId":"a1"',
  ];
  const parsed = parseEntries(lines.join("\n"));
  assert.equal(parsed.badLines, 2);
  assert.equal(parsed.entries.length, 3);
  assert.equal(parsed.incompleteTail, true);
  const result = selectLastReport(parsed.entries);
  assert.equal(result.ok, true);
  assert.equal(result.text, "仍然能取到");
});

test("slugOf converts a path to the sessions directory slug", () => {
  assert.equal(slugOf("/tmp/demo"), "--tmp-demo--");
  assert.equal(slugOf("/tmp/demo/"), "--tmp-demo--");
  assert.equal(slugOf("tmp/demo"), "--tmp-demo--");
});

test("resolveSession explicit path supports .jsonl.gz transparently", () => {
  const { dir, agent, env } = tempAgent();
  try {
    const entries = [
      header(),
      user("u1", null, "q"),
      assistant("a1", "u1", { blocks: [textBlock("压缩文件里的汇报")] }),
    ];
    const slugDir = path.join(agent, "sessions", "--tmp-demo--");
    fs.mkdirSync(slugDir, { recursive: true });
    const file = path.join(slugDir, `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl.gz`);
    fs.writeFileSync(file, zlib.gzipSync(`${entries.map((e) => JSON.stringify(e)).join("\n")}\n`));
    const resolved = resolveSession({ session: file, env });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.sessionId, SESSION_ID);
    const parsed = readSessionEntries(resolved.file);
    assert.equal(selectLastReport(parsed.entries).text, "压缩文件里的汇报");
    const missing = resolveSession({ session: path.join(slugDir, "nope.jsonl"), env });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, "session_not_found");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSession --session prefix: unique, ambiguous, not found", () => {
  const { dir, agent, env } = tempAgent();
  try {
    writeSession(agent, "--tmp-demo--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(SESSION_ID),
      assistant("a1", null, { blocks: [textBlock("甲")] }),
    ]);
    writeSession(agent, "--tmp-demo--", `2026-01-02T00-00-00-000Z_${SESSION_ID_B}.jsonl`, [
      header(SESSION_ID_B),
      assistant("a1", null, { blocks: [textBlock("乙")] }),
    ]);
    const unique = resolveSession({ session: "11111111", env });
    assert.equal(unique.ok, true);
    assert.equal(unique.sessionId, SESSION_ID);
    const ambiguous = resolveSession({ session: "2026-01", env });
    assert.equal(ambiguous.ok, false);
    assert.equal(ambiguous.reason, "session_ambiguous");
    assert.equal(ambiguous.candidates.length, 2);
    const missing = resolveSession({ session: "deadbeef", env });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, "session_not_found");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSession --cwd picks latest direct session and ignores subagent artifacts", () => {
  const { dir, agent, env } = tempAgent();
  try {
    const oldFile = writeSession(agent, "--tmp-project--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(SESSION_ID),
    ]);
    const newFile = writeSession(agent, "--tmp-project--", `2026-01-02T00-00-00-000Z_${SESSION_ID_B}.jsonl`, [
      header(SESSION_ID_B),
    ]);
    fs.utimesSync(oldFile, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    fs.utimesSync(newFile, new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));
    const subDir = path.join(agent, "sessions", "--tmp-project--", "subagent-artifacts", "run-1");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(
      path.join(subDir, `2026-01-03T00-00-00-000Z_${SESSION_ID_C}.jsonl`),
      `${JSON.stringify(header(SESSION_ID_C))}\n`,
    );
    const resolved = resolveSession({ cwd: "/tmp/project", env });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.file, newFile);
    const excluded = resolveSession({ session: "cccccccc", env });
    assert.equal(excluded.ok, false);
    assert.equal(excluded.reason, "session_not_found");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSession excludes self: explicit path/id and cwd latest fallback", () => {
  const { dir, agent, env } = tempAgent();
  try {
    const other = writeSession(agent, "--tmp-project--", `2026-01-01T00-00-00-000Z_${SESSION_ID_B}.jsonl`, [
      header(SESSION_ID_B),
    ]);
    const own = writeSession(agent, "--tmp-project--", `2026-01-02T00-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(SESSION_ID),
    ]);
    fs.utimesSync(other, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    fs.utimesSync(own, new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));
    const exclude = { excludeSessionIds: [SESSION_ID], excludeFiles: [own] };
    const byPath = resolveSession({ session: own, env, ...exclude });
    assert.equal(byPath.ok, false);
    assert.equal(byPath.reason, "self_session");
    const byId = resolveSession({ session: "11111111", env, ...exclude });
    assert.equal(byId.ok, false);
    assert.equal(byId.reason, "self_session");
    const byCwd = resolveSession({ cwd: "/tmp/project", env, ...exclude });
    assert.equal(byCwd.ok, true);
    assert.equal(byCwd.file, other);
    const onlySelf = resolveSession({ cwd: "/tmp/project", env, excludeSessionIds: [SESSION_ID], excludeFiles: [other, own] });
    assert.equal(onlySelf.ok, false);
    assert.equal(onlySelf.reason, "self_session");
    // 无 identity env 回退：PI_SESSION_FILE/PI_SESSION_ID 不再决定目标
    const fromEnv = resolveSession({ env: { ...env, PI_SESSION_FILE: other, PI_SESSION_ID: SESSION_ID_B } });
    assert.equal(fromEnv.ok, false);
    assert.equal(fromEnv.reason, "session_not_found");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("truncateUtf8 keeps UTF-8 boundaries for head/tail and unlimited", () => {
  assert.deepEqual(truncateUtf8("A😀B", 0), { text: "A😀B", truncated: false, dropped: 0 });
  const head = truncateUtf8("A😀B", 2, "head");
  assert.equal(head.text, "A\n…[truncated 5 bytes]");
  assert.equal(head.truncated, true);
  assert.equal(head.dropped, 5);
  const tail = truncateUtf8("A😀B", 2, "tail");
  assert.equal(tail.text, "…[truncated 5 bytes]\nB");
  assert.equal(tail.truncated, true);
  assert.equal(tail.text.includes("\uFFFD"), false);
  const short = truncateUtf8("abc", 10);
  assert.deepEqual(short, { text: "abc", truncated: false, dropped: 0 });
});
