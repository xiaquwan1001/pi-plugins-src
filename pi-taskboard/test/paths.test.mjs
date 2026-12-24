// nextMarkerDir 的状态根归 pi-auto-core：`PI_AUTO_AGENT_STATE` 覆盖生效，默认根仍是 `<agentDir>/state/auto/next`。
// 阴控（旧手拼写法 `path.join(agentDir(env), "state", "auto", "next")`）在设了 PI_AUTO_AGENT_STATE 时会落到错误目录。
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { nextMarkerDir } from "../src/paths.mjs";
import { tempBoard } from "./helpers.mjs";

test("nextMarkerDir honors PI_AUTO_AGENT_STATE, negative control proves hand-joined path would differ", (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const autoState = path.join(g.dir, "auto-state");
	const env = { ...g.env, PI_AUTO_AGENT_STATE: autoState };
	assert.equal(nextMarkerDir(env), path.join(autoState, "next"));
	const legacyHandJoined = path.join(env.PI_CODING_AGENT_DIR, "state", "auto", "next");
	assert.notEqual(nextMarkerDir(env), legacyHandJoined, "negative control: 旧手拼写法会错");

	// 默认根（未设 PI_AUTO_AGENT_STATE）与旧口径同式：<agentDir>/state/auto/next
	const defaultEnv = { ...g.env };
	delete defaultEnv.PI_AUTO_AGENT_STATE;
	assert.equal(nextMarkerDir(defaultEnv), path.join(defaultEnv.PI_CODING_AGENT_DIR, "state", "auto", "next"));
});
