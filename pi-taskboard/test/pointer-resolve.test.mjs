// resolvePointerFile 的默认根口径（2026-12-18 lane I）：改走 kit agentDir(env)。
// 行为以测试锁定：PI_CODING_AGENT_DIR 去空白（旧实现不 trim）；回退读 env.HOME（旧实现读 process.env.HOME），
// env.HOME 缺失时 kit 落到 os.homedir()（旧实现落到 "/"）。
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { resolvePointerFile } from "../src/pointer.mjs";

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
