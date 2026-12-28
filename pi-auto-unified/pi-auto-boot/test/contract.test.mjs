// pi-auto-boot/contract 纯 Node 出口：只保留 INBOX/pointers 能力（boot-list/aliases 相关导出已随 hub GUI 退场删除）。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";

import {
  BOOT_INBOX_MAX_BYTES,
  BOOT_INBOX_STALE_MS,
  HttpError,
  readBootInbox,
  resolveConfigDir,
  saveBootInbox,
} from "../src/contract.mjs";

const require = createRequire(import.meta.url);

function tmp(prefix = "pi-boot-contract-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
async function rejectsWith(fn, status, code) {
  await assert.rejects(fn, (err) => {
    assert.ok(err instanceof HttpError, `expected HttpError, got ${err?.name}: ${err?.message}`);
    assert.equal(err.status, status);
    if (code) assert.equal(err.code, code);
    return true;
  });
}
function consumedDirFor(cwd, autoRoot) {
  const slug = cwd.replace(/^[/\\]+/, "").replace(/[^A-Za-z0-9._-]+/g, "_") || "root";
  const tag = createHash("sha256").update(cwd).digest("hex").slice(0, 8);
  return path.join(autoRoot, "boot-consumed", `${slug}-${tag}`);
}

test("常量与 CJS require：纯 Node 零宿主依赖；boot-list/aliases 相关导出已移除", () => {
  assert.equal(BOOT_INBOX_MAX_BYTES, 262144);
  assert.equal(BOOT_INBOX_STALE_MS, 24 * 60 * 60 * 1000);
  const cjs = require("../src/contract.mjs");
  assert.equal(typeof cjs.readBootInbox, "function");
  assert.equal(typeof cjs.saveBootInbox, "function");
  assert.equal(typeof cjs.HttpError, "function");
  assert.equal(typeof cjs.resolveConfigDir, "function");
  for (const removed of [
    "BOOT_LIST_MAX_BYTES",
    "BOOT_SESSIONS_MAX_BYTES",
    "BOOT_LIST_MAX_BYTES",
    "readBootList",
    "saveBootList",
    "validateBootList",
    "readBootSessionsCwds",
  ]) {
    assert.equal(removed in cjs, false, `${removed} 应已随 boot-list GUI 退场删除`);
  }
});

test("resolveConfigDir：显式 PI_HUB_CONFIG_DIR 优先，否则 ~/.config/pi-hub", () => {
  assert.equal(resolveConfigDir({ PI_HUB_CONFIG_DIR: "  /tmp/hub-cfg  ", HOME: "/home/u" }), "/tmp/hub-cfg");
  assert.equal(resolveConfigDir({ HOME: "/home/u" }), "/home/u/.config/pi-hub");
});

test("boot inbox：read/save、INBOX stale 判定、内容未变刷新 mtime 保留 changed:false", async () => {
  const ws = tmp("pi-boot-ws-");
  const realWs = fs.realpathSync(ws);
  const state = tmp("pi-boot-state-");
  const autoStateRoot = path.join(state, "auto");
  try {
    const view0 = await readBootInbox({ rawCwd: realWs, knownCwds: [realWs], autoStateRoot });
    assert.equal(view0.inbox.exists, false);
    assert.equal(view0.inbox.state, "none");
    assert.equal(view0.pointers.readOnly, true);
    assert.equal(view0.pointers.exists, false);
    assert.equal(view0.consumption.mapped, true);
    assert.equal(view0.consumption.archiveCount, 0);

    const saved = await saveBootInbox({ rawCwd: realWs, knownCwds: [realWs], autoStateRoot, body: { content: "今天先做 X" } });
    assert.equal(saved.saved, true);
    assert.equal(saved.changed, true);
    assert.equal(saved.backup, null);
    assert.equal(saved.inbox.state, "pending");
    assert.equal(saved.inbox.willInject, true);
    assert.equal(fs.statSync(path.join(realWs, ".pi", "boot")).mode & 0o777, 0o700, "boot dir 0700");
    const inboxPath = path.join(realWs, ".pi", "boot", "INBOX.md");
    assert.equal(fs.statSync(inboxPath).mode & 0o777, 0o600, "INBOX 0600（原子写模式）");
    assert.deepEqual(
      fs.readdirSync(path.join(realWs, ".pi", "boot")).filter((n) => n.includes(".tmp-")),
      [],
      "原子写不残留 tmp",
    );

    const same = await saveBootInbox({ rawCwd: realWs, knownCwds: [realWs], autoStateRoot, body: { content: "今天先做 X" } });
    assert.equal(same.changed, false, "内容未变仍刷新 mtime 但不标 changed");
    assert.equal(same.backup, null, "未变不做备份");

    const old = new Date(Date.now() - 5_000);
    fs.utimesSync(inboxPath, old, old);
    const refreshed = await saveBootInbox({ rawCwd: realWs, knownCwds: [realWs], autoStateRoot, body: { content: "今天先做 X" } });
    assert.equal(refreshed.changed, false);
    assert.ok(refreshed.inbox.mtimeMs > old.getTime(), "同内容保存也刷新 mtime（重新激活一次性指令）");

    // 24h stale
    const staleUntil = new Date(Date.now() - BOOT_INBOX_STALE_MS - 60_000);
    fs.utimesSync(inboxPath, staleUntil, staleUntil);
    const stale = await readBootInbox({ rawCwd: realWs, knownCwds: [realWs], autoStateRoot });
    assert.equal(stale.inbox.state, "stale");
    assert.equal(stale.inbox.stale, true);
    assert.equal(stale.inbox.willInject, false);

    await rejectsWith(
      () => saveBootInbox({ rawCwd: realWs, knownCwds: [realWs], autoStateRoot, body: { content: "x".repeat(BOOT_INBOX_MAX_BYTES + 1) } }),
      413,
      "body_too_large",
    );
    await rejectsWith(
      () => saveBootInbox({ rawCwd: realWs, knownCwds: [realWs], autoStateRoot, body: { pointers: "no" } }),
      400,
      "invalid_boot_content",
    );
    await rejectsWith(
      () => saveBootInbox({ rawCwd: realWs, knownCwds: [realWs], autoStateRoot, body: null }),
      400,
      "invalid_boot_content",
    );
    await rejectsWith(
      () => readBootInbox({ rawCwd: realWs, knownCwds: ["/tmp/other"], autoStateRoot }),
      404,
      "workspace_not_found",
    );
    await rejectsWith(
      () => readBootInbox({ rawCwd: `${realWs}/../${path.basename(realWs)}`, knownCwds: [realWs], autoStateRoot }),
      400,
      "invalid_path",
    );
    await rejectsWith(
      () => readBootInbox({ rawCwd: "relative/path", knownCwds: [realWs], autoStateRoot }),
      400,
      "invalid_path",
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test("boot inbox：备份 .bak-*、pointers 只读（save 不动 pointers）", async () => {
  const ws = tmp("pi-boot-ws-backup-");
  const realWs = fs.realpathSync(ws);
  const state = tmp("pi-boot-state-backup-");
  const autoStateRoot = path.join(state, "auto");
  try {
    await saveBootInbox({ rawCwd: realWs, knownCwds: [realWs], autoStateRoot, body: { content: "第一版" } });
    const changed = await saveBootInbox({ rawCwd: realWs, knownCwds: [realWs], autoStateRoot, body: { content: "第二版" } });
    assert.equal(changed.changed, true);
    assert.equal(typeof changed.backup, "string");
    assert.ok(changed.backup.includes("INBOX.md.bak-"));
    assert.equal(fs.readFileSync(changed.backup, "utf8"), "第一版");
    assert.equal(fs.statSync(changed.backup).mode & 0o777, 0o600, "备份 0600");

    const pointersPath = path.join(realWs, ".pi", "boot", "pointers");
    fs.writeFileSync(pointersPath, "AGENTS.md:30\n", { mode: 0o644 });
    const view = await readBootInbox({ rawCwd: realWs, knownCwds: [realWs], autoStateRoot });
    assert.equal(view.pointers.exists, true);
    assert.equal(view.pointers.content, "AGENTS.md:30\n");
    assert.equal(view.pointers.readOnly, true);

    await saveBootInbox({ rawCwd: realWs, knownCwds: [realWs], autoStateRoot, body: { content: "第三版" } });
    assert.equal(fs.readFileSync(pointersPath, "utf8"), "AGENTS.md:30\n", "saveBootInbox 不改 pointers");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test("boot inbox：消费归档 consumption（consumed 状态、最新归档时间；cwd realpath 不等时 mapped:false）", async () => {
  const ws = tmp("pi-boot-ws-consumed-");
  const realWs = fs.realpathSync(ws);
  const state = tmp("pi-boot-state-consumed-");
  const autoStateRoot = path.join(state, "auto");
  const linkParent = tmp("pi-boot-linkparent-");
  const linkWs = path.join(linkParent, "ws-link");
  try {
    fs.symlinkSync(realWs, linkWs);
    const dir = consumedDirFor(realWs, autoStateRoot);
    fs.mkdirSync(dir, { recursive: true });
    const archive = "2026-01-02T03-04-05-678Z-INBOX.md";
    fs.writeFileSync(path.join(dir, archive), "旧指令");
    fs.writeFileSync(path.join(dir, "ignore.txt"), "non-archive");

    const view = await readBootInbox({ rawCwd: realWs, knownCwds: [realWs], autoStateRoot });
    assert.equal(view.inbox.exists, false);
    assert.equal(view.inbox.state, "consumed");
    assert.equal(view.consumption.mapped, true);
    assert.equal(view.consumption.archiveCount, 1);
    assert.equal(view.consumption.latestArchive, archive);
    assert.equal(view.consumption.latestConsumedAt, "2026-01-02T03:04:05.678Z");

    const viaLink = await readBootInbox({ rawCwd: linkWs, knownCwds: [realWs], autoStateRoot });
    assert.equal(viaLink.consumption.mapped, false, "requested path != realpath 时不做消费归档映射");
    assert.equal(viaLink.inbox.state, "unknown");
    assert.match(viaLink.inbox.reason, /realpath differs/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
    fs.rmSync(linkParent, { recursive: true, force: true });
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

  const ws2 = tmp("pi-boot-ws-bootlink-");
  const outside2 = tmp("pi-boot-ws-outside2-");
  try {
    fs.mkdirSync(path.join(ws2, ".pi"));
    fs.symlinkSync(outside2, path.join(ws2, ".pi", "boot"));
    await rejectsWith(() => readBootInbox({ rawCwd: ws2, knownCwds: [ws2] }), 403, "path_not_allowed");
    await rejectsWith(
      () => saveBootInbox({ rawCwd: ws2, knownCwds: [ws2], body: { content: "x" } }),
      403,
      "path_not_allowed",
    );
    assert.equal(fs.existsSync(path.join(outside2, "INBOX.md")), false);
  } finally {
    fs.rmSync(ws2, { recursive: true, force: true });
    fs.rmSync(outside2, { recursive: true, force: true });
  }
});

test("boot inbox：INBOX.md / pointers 文件本身是 symlink ⇒ 403 path_not_allowed；写入不留半写", async () => {
  const ws = tmp("pi-boot-ws-inboxlink-");
  const outside = tmp("pi-boot-ws-outside3-");
  try {
    const target = path.join(outside, "evil.txt");
    fs.writeFileSync(target, "x");
    fs.mkdirSync(path.join(ws, ".pi", "boot"), { recursive: true });
    fs.symlinkSync(target, path.join(ws, ".pi", "boot", "INBOX.md"));
    await rejectsWith(() => readBootInbox({ rawCwd: ws, knownCwds: [ws] }), 403, "path_not_allowed");
    await rejectsWith(
      () => saveBootInbox({ rawCwd: ws, knownCwds: [ws], body: { content: "proj\n" } }),
      403,
      "path_not_allowed",
    );
    assert.equal(fs.readFileSync(target, "utf8"), "x", "越界目标未被改写");

    const wsPtr = tmp("pi-boot-ws-ptrlink-");
    try {
      const outsidePtr = path.join(outside, "evil-pointers");
      fs.writeFileSync(outsidePtr, "secret:1\n");
      fs.mkdirSync(path.join(wsPtr, ".pi", "boot"), { recursive: true });
      fs.symlinkSync(outsidePtr, path.join(wsPtr, ".pi", "boot", "pointers"));
      await rejectsWith(() => readBootInbox({ rawCwd: wsPtr, knownCwds: [wsPtr] }), 403, "path_not_allowed");
    } finally {
      fs.rmSync(wsPtr, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
