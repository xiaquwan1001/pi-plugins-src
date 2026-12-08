// 命令面契约（2026-12-08 拆分）：6 条命令 × 2 个名字（`/session-integrity*` 与别名 `/session-guard*`）。
// 名字就是对外接口，改名等于换接口 ⇒ 这里逐条锁死；注册本身不得碰 core（否则 import 即扫盘）。
import assert from "node:assert/strict";
import test from "node:test";
import { registerCommands } from "../src/commands.mjs";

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
