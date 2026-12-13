// A2 阴性控制（PLAN §7 A2）：hub 不可达 ⇒ `hub_unreachable`，且**零写盘**
// （`state/session-spawn/` 整个目录都不出现：ledger 与 audit 都不新增）。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { spawn } from "../src/spawn-api.mjs";
import { closedHubUrl, makeIsolation } from "./helpers.mjs";

test("A2 hub 不可达：明确失败且零写盘", async () => {
	const iso = makeIsolation();
	try {
		const env = { ...iso.env, PI_HUB_URL: await closedHubUrl() };
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const result = await spawn({ cwd, kickoff: "nobody home", source: "cli" }, { env });
		assert.equal(result.ok, false);
		assert.equal(result.reason, "hub_unreachable");
		assert.equal(result.retryable, true);
		assert.equal(fs.existsSync(path.join(env.PI_CODING_AGENT_DIR, "state", "session-spawn")), false);
	} finally {
		iso.cleanup();
	}
});

test("A2b 传输报 no-transport：明确失败，同样零写盘", async () => {
	const iso = makeIsolation();
	try {
		const env = { ...iso.env };
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const transport = {
			id: "hub",
			probe: () => ({ available: false, reason: "no-transport", message: "hub is not configured" }),
			spawn: () => {
				throw new Error("transport.spawn must not be called when probe says unavailable");
			},
		};
		const result = await spawn({ cwd, kickoff: "nobody home", source: "cli" }, { env, transport });
		assert.equal(result.ok, false);
		assert.equal(result.reason, "no-transport");
		assert.equal(fs.existsSync(path.join(env.PI_CODING_AGENT_DIR, "state", "session-spawn")), false);
	} finally {
		iso.cleanup();
	}
});
