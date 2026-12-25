// resolvePointerFile 的默认根口径（2026-12-18 lane I）：改走 kit agentDir(env)。
// 行为以测试锁定：PI_CODING_AGENT_DIR 去空白（旧实现不 trim）；回退读 env.HOME（旧实现读 process.env.HOME），
// env.HOME 缺失时 kit 落到 os.homedir()（旧实现落到 "/"）。
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { isPiNativePointerTarget, resolvePointerFile, statePointerFile } from "../src/pointer.mjs";

test("resolvePointerFile：默认根走 kit agentDir(env)，PI_CODING_AGENT_DIR 去空白", () => {
	const got = resolvePointerFile(null, { env: { PI_CODING_AGENT_DIR: "  /tmp/agent-x  " } });
	assert.equal(got, path.join("/tmp/agent-x", "state", "taskboard", "POINTER.md"));
});

test("resolvePointerFile：未设 PI_CODING_AGENT_DIR 时回退 env.HOME，PI_TASKBOARD_STATE 仍最优先", () => {
	const home = resolvePointerFile(null, { env: { HOME: "  /tmp/home-x  " } });
	assert.equal(home, path.join("/tmp/home-x", ".pi/agent/state/taskboard/POINTER.md"));

	const state = resolvePointerFile(null, {
		env: { PI_TASKBOARD_STATE: "  /tmp/state-x  ", PI_CODING_AGENT_DIR: "/ignored" },
	});
	assert.equal(state, path.join("/tmp/state-x", "POINTER.md"));
});

test("pointer 位置：项目 .pi/ 目标重定向到插件状态根；plugin agentDir/stateRoot 不算项目 .pi", () => {
	const env = { PI_TASKBOARD_STATE: "  /tmp/state-x  ", PI_CODING_AGENT_DIR: "/tmp/agent-x" };
	const legacy = "/home/me/project/.pi/taskboard-pointer.md";
	assert.equal(isPiNativePointerTarget(legacy, { env }), true);
	assert.equal(statePointerFile({ env, board: "b1" }), path.join("/tmp/state-x", "pointers", "b1.md"));
	assert.equal(statePointerFile({ env }), path.join("/tmp/state-x", "POINTER.md"));

	assert.equal(
		resolvePointerFile(null, { env, board: "b1", file: legacy }),
		path.join("/tmp/state-x", "pointers", "b1.md"),
		"显式 --file 指向项目 .pi 时改写到该 board 的状态根位置",
	);
	assert.equal(
		resolvePointerFile(null, { env, file: legacy }),
		path.join("/tmp/state-x", "POINTER.md"),
		"无 board 时回退全局状态指针",
	);

	assert.equal(isPiNativePointerTarget("/tmp/state-x/pointers/b1.md", { env }), false);
	assert.equal(isPiNativePointerTarget("/tmp/agent-x/state/taskboard/POINTER.md", { env }), false);
	assert.equal(isPiNativePointerTarget("/home/me/project/docs/POINTER.md", { env }), false);
});
