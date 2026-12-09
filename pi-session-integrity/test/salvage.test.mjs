// 粘连行识别（只报告，不再整份替换）+ 扩展的静态不变量。
// 2026-12-08 拆分：钩子/取消在 `src/guard.mjs`、副本清理在 `src/core-loader.mjs`、命令在 `src/commands.mjs`，
// 装配层 `extensions/session-guard.ts` 不再自己挂钩子 ⇒ 每条不变量按现在的所有者读文件。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspect, salvageLine } from "../core.mjs";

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

test("inspect：粘连行既算坏行，也算「可救出后面那条」", () => {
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

test("不变量：扩展只在会话边界/定时器上观察与登记，不复制历史、不拦输入", () => {
  const src = fs.readFileSync(new URL("../src/guard.mjs", import.meta.url), "utf8");
  const ext = fs.readFileSync(new URL("../extensions/session-guard.ts", import.meta.url), "utf8");
  const hooks = [...src.matchAll(/pi\.on\(\s*"([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(hooks.sort(), [
    "agent_settled",
    "agent_start",
    "session_before_switch",
    "session_compact",
    "session_shutdown",
    "session_start",
  ]);
  assert.ok(!/pi\.on\(\s*"(input|user_bash|tool_call)"/.test(src), "不应接管输入/工具调用");
  assert.ok(!/pi\.on\(/.test(ext), "装配层不自己挂钩子：钩子只允许出现在 src/guard.mjs");
  // 不再有任何影子/副本机制（只允许提到「旧影子库」这个清理对象的路径）
  const commands = fs.readFileSync(new URL("../src/commands.mjs", import.meta.url), "utf8");
  for (const [name, text] of [
    ["session-guard.ts", ext],
    ["src/guard.mjs", src],
    ["src/commands.mjs", commands],
  ]) {
    assert.ok(!/shadowPath|shadowDir|syncAll|\bsync\(/.test(text), `${name} 不应再引用影子副本机制`);
  }
});

test("不变量：只有「切进别人正在写的会话」这一种取消，且写清理由 token 限定", () => {
  const src = fs.readFileSync(new URL("../src/guard.mjs", import.meta.url), "utf8");
  const cancels = [...src.matchAll(/cancel:\s*true/g)].length;
  assert.equal(cancels, 1, "取消只允许出现在 session_before_switch 里");
  const handlerStart = src.indexOf('pi.on("session_before_switch"');
  const handlerEnd = src.indexOf('pi.on("session_shutdown"');
  assert.ok(handlerStart > 0 && handlerEnd > handlerStart, "钩子边界应可定位");
  assert.ok(src.slice(handlerStart, handlerEnd).includes("cancel: true"));
  const before = src.slice(0, handlerStart);
  assert.ok(!/unlinkSync/.test(before), "扩展其它位置不应删用户文件");
  assert.ok(!/fs\.rmSync\(/.test(before), "guard 不应删文件（副本清理已挪到 core-loader）");
  // 只允许清自己写的 runtime 副本（core-<sha1>.mjs）：这份清理现在只在装载器里
  const loader = fs.readFileSync(new URL("../src/core-loader.mjs", import.meta.url), "utf8");
  const rmCalls = [...loader.matchAll(/fs\.rmSync\(/g)].length;
  assert.ok(
    rmCalls <= 1 && /fs\.rmSync\(path\.join\(dir, row\.name\)/.test(loader),
    "只允许清自己写的 runtime 副本（core-<sha1>.mjs）",
  );
});
