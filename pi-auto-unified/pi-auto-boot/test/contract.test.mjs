// pi-auto-boot/contract 纯 Node 出口：与 hub boot-config.mjs 冻结语义对齐（正/阴控）。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";

import {
  BOOT_INBOX_MAX_BYTES,
  BOOT_INBOX_STALE_MS,
  BOOT_LIST_MAX_BYTES,
  BOOT_SESSIONS_MAX_BYTES,
  HttpError,
  readBootInbox,
  readBootList,
  readBootSessionsCwds,
  saveBootInbox,
  saveBootList,
  validateBootList,
} from "../src/contract.mjs";

const require = createRequire(import.meta.url);

function tmp(prefix = "pi-boot-contract-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
async function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
async function rejectsWith(fn, status, code) {
  await assert.rejects(fn, (err) => {
    assert.ok(err instanceof HttpError, `expected HttpError, got ${err?.name}: ${err?.message}`);
    assert.equal(err.status, status);
    if (code) assert.equal(err.code, code);
    return true;
  });
}

test("常量与 CJS require：纯 Node 零宿主依赖", () => {
  assert.equal(BOOT_LIST_MAX_BYTES, 65536);
  assert.equal(BOOT_SESSIONS_MAX_BYTES, 262144);
  assert.equal(BOOT_INBOX_MAX_BYTES, 262144);
  assert.equal(BOOT_INBOX_STALE_MS, 24 * 60 * 60 * 1000);
  const cjs = require("../src/contract.mjs");
  assert.equal(typeof cjs.readBootList, "function");
  assert.equal(typeof cjs.saveBootInbox, "function");
});

test("readBootList：固定三文件、sessions 只读、坏行进 validation.errors", async () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, "boot-list.txt"), "@at 2099-12-31T09:00\nproj\n");
    fs.writeFileSync(path.join(dir, "boot-aliases.tsv"), "proj /tmp/proj\n");
    fs.writeFileSync(path.join(dir, "boot-sessions.json"), JSON.stringify({ sessions: [{ cwd: "/tmp/a" }, { cwd: "bad" }] }));
    const view = await readBootList({ configDir: dir });
    assert.equal(view.ok, true);
    assert.equal(view.files.list.content, "@at 2099-12-31T09:00\nproj\n");
    assert.equal(view.files.sessions.readOnly, true);
    assert.equal(view.validation.available, true);
    assert.equal(view.validation.ok, true);
    assert.equal(view.validation.sessions[0].cwd, "/tmp/proj");
    assert.deepEqual(readBootSessionsCwds({ configDir: dir }), ["/tmp/a"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readBootList：未知别名/坏别名行进 errors；缺失名单按空名单 ok:true + warning", async () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, "boot-list.txt"), "nope\n");
    fs.writeFileSync(path.join(dir, "boot-aliases.tsv"), "dupe /tmp/a\ndupe /tmp/b\nrelpath\n");
    const view = await readBootList({ configDir: dir });
    assert.equal(view.validation.ok, false);
    assert.ok(view.validation.errors.some((e) => /未知别名/.test(e.message)));
    assert.ok(view.validation.errors.some((e) => /别名重复/.test(e.message)));
    assert.ok(view.validation.errors.some((e) => /绝对路径/.test(e.message)));

    const emptyDir = tmp();
    try {
      const empty = await readBootList({ configDir: emptyDir });
      assert.equal(empty.validation.ok, true);
      assert.ok(empty.validation.warnings.some((w) => /不存在/.test(w.message)));
      assert.equal(empty.validation.exitCode, 0);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("符号链接路径闸：配置目录文件 symlink ⇒ 403 path_not_allowed；写入前拒绝不留半写", async () => {
  const dir = tmp();
  const outside = tmp("pi-boot-outside-");
  try {
    const target = path.join(outside, "evil.txt");
    fs.writeFileSync(target, "x");
    fs.symlinkSync(target, path.join(dir, "boot-list.txt"));
    await rejectsWith(() => readBootList({ configDir: dir }), 403, "path_not_allowed");
    await rejectsWith(() => saveBootList({ configDir: dir, body: { listContent: "proj\n" } }), 403, "path_not_allowed");
    assert.equal(fs.readFileSync(target, "utf8"), "x", "越界目标未被改写");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("saveBootList：保存写盘 + 备份 .bak-* + 同内容不写；validateOnly 只在临时目录试算", async () => {
  const dir = tmp();
  try {
    const first = await saveBootList({
      configDir: dir,
      body: { listContent: "@at 2099-12-31T09:00\nproj\n", aliasesContent: "proj /tmp/proj\n" },
    });
    assert.equal(first.ok, true);
    assert.equal(first.saved, true);
    assert.equal(first.changed, true);
    assert.deepEqual(first.backups, []);
    assert.equal(fs.readFileSync(path.join(dir, "boot-list.txt"), "utf8"), "@at 2099-12-31T09:00\nproj\n");

    const same = await saveBootList({ configDir: dir, body: { listContent: "@at 2099-12-31T09:00\nproj\n" } });
    assert.equal(same.changed, false);
    assert.deepEqual(same.backups, []);

    const changed = await saveBootList({ configDir: dir, body: { listContent: "@at 10:00\nproj\n" } });
    assert.equal(changed.changed, true);
    assert.equal(changed.backups.length, 1);
    assert.ok(changed.backups[0].includes("boot-list.txt.bak-"));
    assert.match(fs.readFileSync(changed.backups[0], "utf8"), /09:00/);

    const before = fs.readFileSync(path.join(dir, "boot-list.txt"), "utf8");
    const trial = await saveBootList({
      configDir: dir,
      body: { listContent: "unknown-proj\n", validateOnly: true },
    });
    assert.equal(trial.saved, false);
    assert.equal(trial.changed, false);
    assert.equal(trial.validation.ok, false);
    assert.equal(fs.readFileSync(path.join(dir, "boot-list.txt"), "utf8"), before, "validateOnly 不改真实文件");
    assert.deepEqual(
      fs.readdirSync(dir).filter((n) => n.includes(".tmp-") || n.includes("validate")),
      [],
      "临时目录不残留",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("saveBootList：校验 errors 不阻止保存；超限 413；未知字段/非字符串 400", async () => {
  const dir = tmp();
  try {
    const saved = await saveBootList({ configDir: dir, body: { listContent: "unknown-proj\n" } });
    assert.equal(saved.changed, true);
    assert.equal(saved.validation.ok, false, "errors 如实返回但不阻止保存");
    assert.equal(fs.readFileSync(path.join(dir, "boot-list.txt"), "utf8"), "unknown-proj\n");

    await rejectsWith(
      () => saveBootList({ configDir: dir, body: { listContent: "x".repeat(BOOT_LIST_MAX_BYTES + 1) } }),
      413,
      "body_too_large",
    );
    await rejectsWith(() => saveBootList({ configDir: dir, body: { extra: 1 } }), 400, "invalid_boot_content");
    await rejectsWith(() => saveBootList({ configDir: dir, body: { listContent: 123 } }), 400, "invalid_boot_content");
    await rejectsWith(() => saveBootList({ configDir: dir, body: {} }), 400, "invalid_boot_content");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("外部校验器不可用/坏输出 ⇒ available:false, ok:null（诚实降级，不伪造成功）", async () => {
  const dir = tmp();
  const scriptDir = tmp("pi-boot-validator-");
  const scriptBad = path.join(scriptDir, "bad.mjs");
  try {
    fs.writeFileSync(path.join(dir, "boot-list.txt"), "proj\n");
    fs.writeFileSync(path.join(dir, "boot-aliases.tsv"), "proj /tmp/proj\n");
    await withEnv({ PI_HUB_BOOT_VALIDATE_BIN: "/nonexistent/validator-bin" }, async () => {
      const v = await validateBootList({ configDir: dir });
      assert.equal(v.available, false);
      assert.equal(v.ok, null);
      assert.equal(v.error.code, "boot_validator_unavailable");
    });
    fs.writeFileSync(scriptBad, "console.log(JSON.stringify({ nope: true }));\n");
    await withEnv({ PI_HUB_BOOT_VALIDATE_BIN: scriptBad }, async () => {
      const v = await validateBootList({ configDir: dir });
      assert.equal(v.available, false);
      assert.equal(v.ok, null);
      assert.match(v.error.message, /shape/);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(scriptDir, { recursive: true, force: true });
  }
});

test("boot inbox：read/save、INBOX stale 判定、内容未变刷新 mtime 保留 changed:false、路径闸", async () => {
  const ws = tmp("pi-boot-ws-");
  const state = tmp("pi-boot-state-");
  const autoStateRoot = path.join(state, "auto");
  try {
    const view0 = await readBootInbox({ rawCwd: ws, knownCwds: [ws], autoStateRoot });
    assert.equal(view0.inbox.exists, false);
    assert.equal(view0.inbox.state, "none");
    assert.equal(view0.pointers.readOnly, true);

    const saved = await saveBootInbox({ rawCwd: ws, knownCwds: [ws], autoStateRoot, body: { content: "今天先做 X" } });
    assert.equal(saved.saved, true);
    assert.equal(saved.changed, true);
    assert.equal(saved.inbox.state, "pending");
    assert.equal(saved.inbox.willInject, true);
    assert.equal(fs.statSync(path.join(ws, ".pi", "boot")).mode & 0o777, 0o700, "boot dir 0700");

    const same = await saveBootInbox({ rawCwd: ws, knownCwds: [ws], autoStateRoot, body: { content: "今天先做 X" } });
    assert.equal(same.changed, false, "内容未变仍刷新 mtime 但不标 changed");
    assert.equal(same.backup, null, "未变不做备份");

    // 24h stale
    const inboxPath = path.join(ws, ".pi", "boot", "INBOX.md");
    const old = new Date(Date.now() - BOOT_INBOX_STALE_MS - 60000);
    fs.utimesSync(inboxPath, old, old);
    const stale = await readBootInbox({ rawCwd: ws, knownCwds: [ws], autoStateRoot });
    assert.equal(stale.inbox.state, "stale");
    assert.equal(stale.inbox.stale, true);
    assert.equal(stale.inbox.willInject, false);

    await rejectsWith(
      () => saveBootInbox({ rawCwd: ws, knownCwds: [ws], autoStateRoot, body: { content: "x".repeat(BOOT_INBOX_MAX_BYTES + 1) } }),
      413,
      "body_too_large",
    );
    await rejectsWith(
      () => saveBootInbox({ rawCwd: ws, knownCwds: [ws], autoStateRoot, body: { pointers: "no" } }),
      400,
      "invalid_boot_content",
    );
    await rejectsWith(
      () => readBootInbox({ rawCwd: ws, knownCwds: ["/tmp/other"], autoStateRoot }),
      404,
      "workspace_not_found",
    );
    await rejectsWith(
      () => readBootInbox({ rawCwd: `${ws}/../${path.basename(ws)}`, knownCwds: [ws], autoStateRoot }),
      400,
      "invalid_path",
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test("boot inbox：.pi 或 .pi/boot 是 symlink ⇒ 403 path_not_allowed（不跟随越界）", async () => {
  const ws = tmp("pi-boot-ws-link-");
  const outside = tmp("pi-boot-ws-outside-");
  try {
    fs.symlinkSync(outside, path.join(ws, ".pi"));
    await rejectsWith(() => readBootInbox({ rawCwd: ws, knownCwds: [ws] }), 403, "path_not_allowed");
    await rejectsWith(
      () => saveBootInbox({ rawCwd: ws, knownCwds: [ws], body: { content: "x" } }),
      403,
      "path_not_allowed",
    );
    assert.equal(fs.existsSync(path.join(outside, "boot", "INBOX.md")), false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
