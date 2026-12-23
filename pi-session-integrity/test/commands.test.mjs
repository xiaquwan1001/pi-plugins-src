// 命令面契约（2026-12-08 拆分）：5 条命令 × 2 个名字（`/session-integrity*` 与别名 `/session-guard*`）。
// 名字就是对外接口，改名等于换接口 ⇒ 这里逐条锁死；注册本身不得碰 core（否则 import 即扫盘）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
      "session-integrity-audit",
      "session-guard-audit",
    ],
  );
  assert.ok(registered.every((row) => typeof row.handler === "function" && row.description));
});

// ---------------------------------------------- 旧影子库并入 status / -check（不再有独立 legacy 命令）

function legacyHarness({ legacy, scan } = {}) {
  const notices = [];
  const commands = new Map();
  const pi = { registerCommand: (name, spec) => commands.set(name, spec) };
  const core = {
    enabled: () => true,
    readClaim: () => null,
    listClaims: () => [],
    listConflicts: () => ({ sessions: 0, snapshots: 0, bytes: 0 }),
    legacyHistory: () => legacy ?? { exists: false },
    legacyShadowActivity: () => ({ active: false }),
    electOwner: () => ({ owner: null, pointer: null, followers: [] }),
    claimPath: (file) => `/tmp/${path.basename(file)}.claim`,
    claimTtlMs: () => 45_000,
    inspect: () => ({ missing: false, size: 20, lines: 1, badLines: 0, nulLines: 0, tailPartial: false, lastWriteMs: Date.now() }),
    openWriters: () => [],
    describeOthers: () => "无",
  };
  const guard = {
    config: { beatMs: 1, scanMs: 2, scanMb: 3, softStreak: 2 },
    state: () => ({ amOwner: false, viewer: false, lastRoleFollow: false, episode: null }),
    scan: () => scan ?? { growth: false, truncated: false, detection: { risk: false, others: [], legacy: { active: false } } },
  };
  registerCommands(pi, { core, guard });
  const ctx = {
    sessionManager: { getSessionFile: () => "/tmp/session.jsonl", getLeafId: () => "leaf-1" },
    ui: { notify: (message, level) => notices.push({ message, level }) },
  };
  return { commands, ctx, notices };
}

test("status：旧影子库并入状态行（不再提 /session-integrity-legacy）", async () => {
  const withLegacy = legacyHarness({ legacy: { exists: true, dirs: 2, bytes: 1536, root: "/tmp/session-history" } });
  await withLegacy.commands.get("session-integrity").handler("", withLegacy.ctx);
  const message = withLegacy.notices.at(-1).message;
  assert.match(message, /旧影子库.*2 个目录.*1\.5 KB/, "状态行保留旧影子库占用");
  assert.match(message, /pi-session-integrity legacy --purge/, "清理提示指向 CLI");
  assert.doesNotMatch(message, /\/session-integrity-legacy/, "不能再指向已移除的命令");

  const withoutLegacy = legacyHarness();
  await withoutLegacy.commands.get("session-integrity").handler("", withoutLegacy.ctx);
  assert.match(withoutLegacy.notices.at(-1).message, /旧影子库.*无/);
});

test("-check 体检：旧影子库并入输出行", async () => {
  const host = legacyHarness({ legacy: { exists: true, dirs: 3, bytes: 2048 } });
  await host.commands.get("session-integrity-check").handler("", host.ctx);
  assert.match(host.notices.at(-1).message, /旧影子库.*3 个目录.*2\.0 KB/);
  const empty = legacyHarness();
  await empty.commands.get("session-integrity-check").handler("", empty.ctx);
  assert.match(empty.notices.at(-1).message, /旧影子库.*无/);
});

// ---------------------------------------------------------------- CLI 子命令面（9→8，legacy 保留为 1.0 前别名）

const CLI = new URL("../bin/pi-session-integrity.mjs", import.meta.url).pathname;

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
}

test("CLI 用法：只列 8 个子命令，旧影子库清理以 legacy 兼容别名保留到 1.0", () => {
  const usage = runCli([]);
  assert.equal(usage.status, 1, "缺子命令退出码 1");
  const listed = usage.stdout
    .split("\n")
    .map((line) => /^ {2}([a-z]+)\b/.exec(line)?.[1])
    .filter(Boolean);
  assert.deepEqual(listed, ["status", "scan", "claims", "owner", "conflicts", "audit", "inspect", "repair"]);
  assert.match(usage.stdout, /兼容别名.*legacy/, "legacy 仍作为兼容别名被说明");
});

test("CLI legacy 别名：盘点与 --purge 照旧可用", () => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-integrity-cli-"));
  try {
    const empty = runCli(["legacy", "--agent-dir", agentDir]);
    assert.equal(empty.status, 0);
    assert.match(empty.stdout, /没有旧影子库/);

    const legacyDir = path.join(agentDir, "session-history", "abc123");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "shadow.jsonl"), "x".repeat(100));
    const dry = runCli(["legacy", "--agent-dir", agentDir]);
    assert.equal(dry.status, 0);
    assert.match(dry.stdout, /1 个目录/);
    assert.ok(fs.existsSync(legacyDir), "不加 --purge 不许删");

    const purged = runCli(["legacy", "--purge", "--agent-dir", agentDir]);
    assert.equal(purged.status, 0);
    assert.match(purged.stdout, /已删除旧影子库/);
    assert.equal(fs.existsSync(path.join(agentDir, "session-history")), false);
  } finally {
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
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
