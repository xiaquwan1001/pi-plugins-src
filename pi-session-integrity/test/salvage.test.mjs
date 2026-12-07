// 抢救「崩溃半行 + 下一次追加」粘连成的一行，以及「绝不阻塞使用」的静态不变量。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspect, restore, salvageFile, salvageLine, shadowDir, sync } from "../core.mjs";

test("salvageLine：从粘连行里救出后面那条完整条目", () => {
  const glued =
    '{"type":"message","id":"half","mess' +
    JSON.stringify({ type: "thinking_level_change", id: "t1", parentId: "e0", timestamp: "2026-12-07T00:00:00.000Z", thinkingLevel: "off" });
  const rescued = salvageLine(glued);
  assert.equal(rescued.type, "thinking_level_change");
  assert.equal(rescued.id, "t1");
});

test("salvageLine：救不了就返回 null（不瞎猜）", () => {
  assert.equal(salvageLine('{"type":"message","id":"half","mess'), null);
  assert.equal(salvageLine("plain text without json"), null);
  assert.equal(salvageLine(""), null);
});

test("inspect：粘连行既算坏行，也算可抢救", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-integrity-"));
  const file = path.join(root, "s", "a.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = { type: "session", version: 3, id: "s", timestamp: "2026-12-07T00:00:00.000Z", cwd: root };
  const ok = { type: "message", id: "e0", parentId: null, timestamp: "2026-12-07T00:00:00.000Z", message: { role: "user", content: "x" } };
  const glued =
    '{"type":"message","id":"half","mess' +
    JSON.stringify({ type: "model_change", id: "m1", parentId: "e0", timestamp: "2026-12-07T00:00:01.000Z", provider: "p", modelId: "m" });
  fs.writeFileSync(file, [header, ok].map((entry) => `${JSON.stringify(entry)}\n`).join("") + `${glued}\n`);
  const info = inspect(file);
  assert.equal(info.badLines, 1);
  assert.equal(info.salvageable, 1);
});

test("restore：粘连行被抢救进重建结果", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-integrity-"));
  const file = path.join(root, "s", "a.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = { type: "session", version: 3, id: "s", timestamp: "2026-12-07T00:00:00.000Z", cwd: root };
  const ok = { type: "message", id: "e0", parentId: null, timestamp: "2026-12-07T00:00:00.000Z", message: { role: "user", content: "x" } };
  const glued =
    '{"type":"message","id":"half","mess' +
    JSON.stringify({ type: "model_change", id: "m1", parentId: "e0", timestamp: "2026-12-07T00:00:01.000Z", provider: "p", modelId: "m" });
  fs.writeFileSync(file, [header, ok].map((entry) => `${JSON.stringify(entry)}\n`).join("") + `${glued}\n`);
  sync(file, { agentDir: path.join(root, "agent") });
  const result = restore(file, { agentDir: path.join(root, "agent") });
  assert.equal(result.entries, 2); // e0 + 抢救出来的 m1
  assert.equal(result.salvaged, 1);
  const written = fs.readFileSync(result.out, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(written.some((entry) => entry.id === "m1"));
  assert.ok(!written.some((entry) => entry.id === "half"));
  assert.ok(fs.existsSync(shadowDir(file, { agentDir: path.join(root, "agent") })));
});

test("不变量：扩展不注册任何阻塞型钩子（input / user_bash / agent_start），也不 cancel 切换", () => {
  const src = fs.readFileSync(new URL("../extensions/session-guard.ts", import.meta.url), "utf8");
  const calls = [...src.matchAll(/pi\.on\(\s*"([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(calls.sort(), [
    "agent_settled",
    "session_before_compact",
    "session_before_switch",
    "session_shutdown",
    "session_start",
  ]);
  assert.ok(!/cancel\s*:|action\s*:\s*"handled"|ctx\.abort\(\)/.test(src), "扩展不应有拦截/取消语义");
  assert.ok(!/"block"/.test(src), "不应有 block 策略");
});

test("salvageFile：默认 dry-run 不落盘；--write 先备份再原子替换；孤儿前缀留证", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-integrity-"));
  const file = path.join(root, "s", "a.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = { type: "session", version: 3, id: "s", timestamp: "2026-12-07T00:00:00.000Z", cwd: root };
  const ok = { type: "message", id: "e0", parentId: null, timestamp: "2026-12-07T00:00:00.000Z", message: { role: "user", content: "x" } };
  const glued =
    '{"type":"message","id":"half","mess' +
    JSON.stringify({ type: "model_change", id: "m1", parentId: "e0", timestamp: "2026-12-07T00:00:01.000Z", provider: "p", modelId: "m" });
  const junk = "\u0000\u0000\u0000\u0000";
  fs.writeFileSync(file, [header, ok].map((entry) => `${JSON.stringify(entry)}\n`).join("") + `${glued}\n${junk}\n`);
  const agentDir = path.join(root, "agent");

  const dry = salvageFile(file, { agentDir });
  assert.equal(dry.recovered, 1);
  assert.equal(dry.skipped, 1); // NUL 行不动
  assert.equal(fs.readFileSync(file, "utf8").includes('{"type":"message","id":"half"'), true, "dry-run 不许改文件");

  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old); // 崩溃残骸（不是活进程正在写）
  const written = salvageFile(file, { agentDir, write: true });
  assert.ok(written.backup && fs.existsSync(written.backup));
  assert.ok(written.orphansPath && fs.existsSync(written.orphansPath));
  assert.ok(fs.readFileSync(written.orphansPath, "utf8").startsWith('{"type":"message","id":"half"'));
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const parsed = lines.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  });
  assert.ok(parsed.some((entry) => entry?.id === "m1"), "抢救出来的条目应在文件里");
  assert.equal(inspect(file).salvageable, 0);
  assert.equal(inspect(file).nulLines, 1, "NUL 行原样保留（不猜、不删）");
});

test("salvageFile --write：刚被写过就拒绝整份替换（--force 才越过）", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-integrity-"));
  const file = path.join(root, "s", "a.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = { type: "session", version: 3, id: "s", timestamp: "2026-12-07T00:00:00.000Z", cwd: root };
  const glued =
    '{"type":"message","id":"half","mess' +
    JSON.stringify({ type: "model_change", id: "m1", parentId: "e0", timestamp: "2026-12-07T00:00:01.000Z", provider: "p", modelId: "m" });
  fs.writeFileSync(file, `${JSON.stringify(header)}\n${glued}\n`);
  const agentDir = path.join(root, "agent");
  const before = fs.readFileSync(file, "utf8");

  const refused = salvageFile(file, { agentDir, write: true });
  assert.equal(refused.recovered, 1);
  assert.equal(refused.fresh, true);
  assert.equal(refused.write, false);
  assert.equal(fs.readFileSync(file, "utf8"), before, "新鲜文件不许被整份替换");

  const forced = salvageFile(file, { agentDir, write: true, force: true });
  assert.ok(forced.backup);
  assert.ok(fs.readFileSync(file, "utf8").includes('"id":"m1"'));
});
