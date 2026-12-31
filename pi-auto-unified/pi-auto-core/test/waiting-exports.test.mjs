import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as root from "pi-auto-core";
import * as waiting from "pi-auto-core/waiting";

const contract = createRequire(import.meta.url)("pi-auto-core/contract");
const names = [
  "pruneWaiting", "readWaitingEntries", "readWaitingEntriesForSession", "removeWaitingEntries",
  "removeWaitingForSession", "writeWaitingEntry", "writeWaitingForSession",
];

test("waiting: only /waiting exposes writes; readers match require(contract)", () => {
  assert.equal(contract.AUTO_API_VERSION, 5);
  assert.equal(contract.WAITING_CONTRACT_VERSION, 3);
  assert.deepEqual(Object.keys(waiting).sort(), names);
  for (const name of names) {
    assert.equal(typeof waiting[name], "function", name);
    for (const api of [root, contract]) {
      if (name.startsWith("read")) assert.equal(waiting[name], api[name], name);
      else assert.ok(!(name in api), name);
    }
  }
});

test("waiting: fresh Node loads both subpaths without Pi or the root barrel", () => {
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { registerHooks, createRequire } from "node:module";
    import assert from "node:assert/strict";
    registerHooks({ resolve(name, context, next) {
      assert.ok(name.startsWith(".") || name.startsWith("node:") || name.startsWith("file:") ||
        ["pi-plugin-kit", "pi-auto-core/contract", "pi-auto-core/waiting"].includes(name), name);
      return next(name, context);
    }});
    const api = await import("pi-auto-core/waiting");
    const legacy = createRequire(import.meta.url)("pi-auto-core/contract");
    assert.equal(typeof api.writeWaitingForSession, "function");
    assert.ok(!("writeWaitingForSession" in legacy));
    for (const name of ["parkedStateOf", "wakeTimesOf", "isStaleParked", "normalizeAutoDetail", "PARKED_GRACE_MS", "OFF_IDLE_MS"]) assert.ok(!(name in legacy));
  `], { cwd: new URL("../", import.meta.url) });
});

for (const online of [false, true]) {
  test("waiting: write → contract read → revoke (online=" + online + ")", t => {
    const dir = mkdtempSync(join(tmpdir(), "waiting-exports-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const opts = { env: { PI_AUTO_AGENT_STATE: dir } };
    const sid = "test-session";
    const pid = online ? process.pid : undefined;
    if (online) writeFileSync(root.statePath(pid, opts), JSON.stringify({ pid, sessionId: sid }));
    const task = { source: "taskboard", ref: "same" };
    const mail = { source: "mailbox", ref: "same" };
    const sources = api => api.readWaitingEntriesForSession(pid, sid, opts).map(e => e.source).sort();
    assert.equal(waiting.writeWaitingForSession(sid, task, opts), true);
    assert.deepEqual(sources(waiting), ["taskboard"]);
    assert.equal(waiting.writeWaitingForSession(sid, mail, opts), true);
    assert.deepEqual(sources(contract), ["mailbox", "taskboard"]);
    if (online) assert.equal(waiting.readWaitingEntries(pid, opts).length, 2);
    assert.equal(waiting.removeWaitingForSession(sid, mail, opts), true);
    assert.deepEqual(sources(waiting), ["taskboard"]);
    assert.equal(waiting.removeWaitingForSession(sid, task, opts), true);
    assert.deepEqual(sources(root), []);
    if (online) assert.deepEqual(contract.readWaitingEntries(pid, opts), []);
  });
}
