// canonicalSessionPath：薄委托 kit canonPath，但**空串/非字符串**分支保留历史语义（path.resolve）。
// 只在临时目录里动盘，不碰真实会话。
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { canonicalSessionPath } from "../core.mjs";

test("canonicalSessionPath：存在文件 → realpath；不存在 → path.resolve（与 kit canonPath 同式）", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-si-canon-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "session.jsonl");
  writeFileSync(file, "");
  const link = join(dir, "link.jsonl");
  symlinkSync(file, link);
  assert.equal(canonicalSessionPath(file), realpathSync(file));
  assert.equal(canonicalSessionPath(link), realpathSync(file), "符号链接解析到真实文件");
  const missing = join(dir, "nope", "..", "nope.jsonl");
  assert.equal(canonicalSessionPath(missing), resolve(missing), "不存在 ⇒ path.resolve");
});

test("canonicalSessionPath：空串保持历史行为 path.resolve(\"\") = cwd（不返回 \"\"）", () => {
  assert.equal(canonicalSessionPath(""), resolve(""));
  assert.equal(canonicalSessionPath(""), process.cwd());
});

test("canonicalSessionPath：非字符串沿用 path.resolve 抛错（不静态转成空串）", () => {
  assert.throws(() => canonicalSessionPath(undefined), TypeError);
});
