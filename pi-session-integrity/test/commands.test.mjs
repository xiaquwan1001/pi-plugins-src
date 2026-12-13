// 命令面契约（2026-12-08 拆分）：6 条命令 × 2 个名字（`/session-integrity*` 与别名 `/session-guard*`）。
// 名字就是对外接口，改名等于换接口 ⇒ 这里逐条锁死；注册本身不得碰 core（否则 import 即扫盘）。
import assert from "node:assert/strict";
import test from "node:test";
import { registerCommands, waitTimeoutMs } from "../src/commands.mjs";

test("registerCommands：命令名/别名逐条不变，注册时不碰 core", () => {
  const registered = [];
  const pi = {
    registerCommand(name, spec) {
      registered.push({ name, ...spec });
    },
  };
  const guard = { config: { beatMs: 1, scanMs: 2, scanMb: 3, softStreak: 2 } };
  registerCommands(pi, { core: {}, guard });

  assert.deepEqual(
    registered.map((row) => row.name),
    [
      "session-integrity",
      "session-guard",
      "session-integrity-check",
      "session-guard-check",
      "session-integrity-fork",
      "session-guard-fork",
      "session-integrity-conflicts",
      "session-guard-conflicts",
      "session-integrity-legacy",
      "session-guard-legacy",
      "session-integrity-audit",
      "session-guard-audit",
    ],
  );
  assert.ok(registered.every((row) => typeof row.handler === "function" && row.description));
});

// ---------------------------------------------------------------- /session-integrity-fork：让位等待有界

function forkHarness({ waitForIdle }) {
  const notices = [];
  const calls = { forks: 0 };
  const commands = new Map();
  const pi = { registerCommand: (name, spec) => commands.set(name, spec) };
  const core = {
    enabled: () => true,
    detectConflicts: () => ({ risk: true, others: [{ pid: 4242 }] }),
    describeOthers: () => "pid 4242（写者）",
  };
  registerCommands(pi, { core, guard: { config: { beatMs: 1, scanMs: 2, scanMb: 3, softStreak: 2 }, claimForWrite() {} } });
  const ctx = {
    sessionManager: { getSessionFile: () => "/tmp/session.jsonl", getLeafId: () => "leaf-1", getSessionId: () => "s" },
    waitForIdle,
    fork: async () => {
      calls.forks++;
      return { cancelled: false };
    },
    ui: { notify: (message, level) => notices.push({ message, level }) },
  };
  return { commands, ctx, notices, calls };
}

/** env 覆盖只在用例里设：`waitTimeoutMs()` 每次调用都读 process.env。 */
async function withWaitEnv(value, fn) {
  const previous = process.env.PI_SESSION_INTEGRITY_WAIT_MS;
  if (value === undefined) delete process.env.PI_SESSION_INTEGRITY_WAIT_MS;
  else process.env.PI_SESSION_INTEGRITY_WAIT_MS = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.PI_SESSION_INTEGRITY_WAIT_MS;
    else process.env.PI_SESSION_INTEGRITY_WAIT_MS = previous;
  }
}

test("fork 等待有界：waitForIdle 永不 settle ⇒ 有界返回、notify(warning)、不 fork", async () => {
  const host = forkHarness({ waitForIdle: () => new Promise(() => {}) });
  await withWaitEnv("20", async () => {
    // 外层 2 s race：实现若退化成无界等待，这条用例红（"hung"）而不是把测试进程拖住。
    const outcome = await Promise.race([
      host.commands.get("session-integrity-fork").handler("", host.ctx).then(() => "returned"),
      new Promise((resolve) => {
        setTimeout(() => resolve("hung"), 2000).unref?.();
      }),
    ]);
    assert.equal(outcome, "returned", "waitForIdle 挂住时命令必须在有界时间内返回");
  });
  assert.equal(host.calls.forks, 0, "超时不许 fork");
  assert.equal(host.notices.at(-1).level, "warning");
  assert.match(host.notices.at(-1).message, /还没 idle/);
  assert.match(host.notices.at(-1).message, /20ms/, "把实际等的上界说清楚");
});

test("fork 等待有界：idle 正常返回时照旧 fork 一次（有界化不改原路径）", async () => {
  const host = forkHarness({ waitForIdle: async () => {} });
  await withWaitEnv("20", async () => {
    await host.commands.get("session-integrity-fork").handler("", host.ctx);
  });
  assert.equal(host.calls.forks, 1);
  assert.ok(host.notices.every((row) => row.level !== "warning"));
});

test("waitTimeoutMs：默认 90 s，空串/非法/<=0 回落默认，合法值原样用", () => {
  assert.equal(waitTimeoutMs({}), 90_000);
  for (const bad of ["", "   ", "abc", "0", "-5", "NaN"]) {
    assert.equal(waitTimeoutMs({ PI_SESSION_INTEGRITY_WAIT_MS: bad }), 90_000, `"${bad}" 应回落默认`);
  }
  assert.equal(waitTimeoutMs({ PI_SESSION_INTEGRITY_WAIT_MS: "1500" }), 1500);
});
