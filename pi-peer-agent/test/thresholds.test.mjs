// 默认不限制（0 = 无限）；坏 env 回落默认；显式 env 才启用上限。
import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULTS, buildChildEnv, buildLabels, callerDepth, clampGoal, nextDepth, thresholds } from "../src/env.mjs";

test("A12 坏 env 回落默认", () => {
	const bad = thresholds({
		PI_SPAWN_MAX_DEPTH: "abc",
		PI_SPAWN_MAX_PEERS_PER_CWD: "",
		PI_SPAWN_MAX_PER_HOUR: "-3",
	});
	assert.equal(bad.maxDepth, DEFAULTS.maxDepth);
	assert.equal(bad.maxPeersPerCwd, DEFAULTS.maxPeersPerCwd);
	assert.equal(bad.maxPerHour, DEFAULTS.maxPerHour);
	assert.equal(thresholds({ PI_SPAWN_MAX_PER_HOUR: "abc" }).maxPerHour, 0);
	assert.equal(thresholds({ PI_SPAWN_MAX_PER_HOUR: "0" }).maxPerHour, 0, "0 = 不限制（默认口径）");
	assert.equal(thresholds({}).maxPerHour, 0);
});

test("A12 合法 env 覆盖生效；幂等窗口不再是本包的旋钮（归 hub）", () => {
	const good = thresholds({
		PI_SPAWN_MAX_DEPTH: "4",
		PI_SPAWN_MAX_PEERS_PER_CWD: "1",
		PI_SPAWN_MAX_PER_HOUR: "9",
		// 旧版有 PI_SPAWN_DEDUPE_MS；v1 的幂等归 hub，这个 env 现在没有读者，也不该出现返回值里。
		PI_SPAWN_DEDUPE_MS: "0",
	});
	assert.equal(good.maxDepth, 4);
	assert.equal(good.maxPeersPerCwd, 1);
	assert.equal(good.maxPerHour, 9);
	assert.equal("dedupeWindowMs" in good, false);
});

test("A12 depth：env 继承坏值当 0，与显式参数取大者，服务自己 +1", () => {
	assert.equal(callerDepth({}), 0);
	assert.equal(callerDepth({ PI_SESSION_SPAWN_DEPTH: "abc" }), 0);
	assert.equal(callerDepth({ PI_SESSION_SPAWN_DEPTH: "2" }), 2);
	assert.equal(nextDepth({ PI_SESSION_SPAWN_DEPTH: "1" }), 2);
	assert.equal(nextDepth({ PI_SESSION_SPAWN_DEPTH: "-1" }), 1);
	// provenance 参数（进程外调用方拿不到 env）：取大者，坏值当 0。
	assert.equal(nextDepth({}, 1), 2);
	assert.equal(nextDepth({ PI_SESSION_SPAWN_DEPTH: "1" }, 0), 2);
	assert.equal(nextDepth({ PI_SESSION_SPAWN_DEPTH: "0" }, 2), 3);
	assert.equal(nextDepth({}, -5), 1);
	assert.equal(nextDepth({}, Number.NaN), 1);
});

test("A12 goal / labels 的裁剪口径", () => {
	assert.equal(clampGoal("  hi  "), "hi");
	assert.equal(clampGoal("x".repeat(300)).length, 200);
	assert.equal(clampGoal("   "), undefined);
	assert.deepEqual(buildLabels({ labels: ["a", "a", "b", "c", "d"], maxLabels: 4 }), ["a", "b", "c", "d"]);
	assert.deepEqual(
		buildLabels({ role: "r", labels: ["x"], cwd: "/p/proj", parent: "0123456789", maxLabels: 4 }),
		["role:r", "project:proj", "spawned-by:01234567", "x"],
	);
	const env = buildChildEnv({ source: "cli", depth: 2, parent: "cli", goal: undefined });
	assert.equal(env.PI_SESSION_SPAWN_GOAL, "");
	assert.equal(env.PI_SESSION_SPAWN_PARENT, "cli");
	const bootEnv = buildChildEnv({ source: "cli", depth: 1, boot: true });
	assert.equal(bootEnv.PI_BOOT, "1", "通用 boot 开关位");
	assert.equal(bootEnv.PI_HUB_BOOT, "1", "兼容旧名一起给");
	// v1 不调用它（hub handoff 没有 env 通道）：形状留给 P2，这里只钉住坐标不漂移。
});
