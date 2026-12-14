// 复核 P1-1 的回归锚点：会话拉起来了但**落账写失败**时，结果必须如实带 `persisted:false`
// 与 `warning`（不能像以前那样 ok:true / stderr 空 / 零落账 —— 那会让小时配额静默漏账）。
//
// 触发方式：把 `<agentDir>/state/session-spawn` 先建成一个**普通文件**（不是目录），
// 于是 ledger 的原子写与 audit 的 mkdir 都失败；hub 仍返回 201。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { spawn } from "../src/spawn-api.mjs";
import { longBrief, makeIsolation, startFakeHub } from "./helpers.mjs";

test("P1-1 落账写失败：ok:true 但 persisted:false + warning（不静默）", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const stateDir = path.join(env.PI_CODING_AGENT_DIR, "state");
		fs.mkdirSync(stateDir, { recursive: true });
		fs.writeFileSync(path.join(stateDir, "session-spawn"), "not a directory\n");
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));

		const result = await spawn({ cwd, kickoff: longBrief("spawn then fail to persist"), source: "cli" }, { env });
		assert.equal(result.ok, true, "会话已经拉起来了，不能因为落账失败就报 spawn 失败");
		assert.match(result.sessionId, /\S/);
		assert.equal(result.persisted, false);
		assert.match(String(result.warning), /state write failed/);
		assert.ok(hub.requests.length >= 1);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("P1-1 正路：落账成功时 persisted:true 且没有 warning", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const result = await spawn({ cwd, kickoff: longBrief("spawn and persist"), source: "cli" }, { env });
		assert.equal(result.ok, true);
		assert.equal(result.persisted, true);
		assert.equal(result.warning, undefined);
		assert.ok(fs.existsSync(path.join(env.PI_CODING_AGENT_DIR, "state", "session-spawn", "spawns", `${result.sessionId}.json`)));
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("复核 P2-3：PI_SPAWN_MAX_DEPTH=0 是合法「关掉」取值", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url, PI_SPAWN_MAX_DEPTH: "0" };
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const result = await spawn({ cwd, kickoff: longBrief("depth zero"), source: "cli" }, { env });
		assert.equal(result.ok, false);
		assert.equal(result.reason, "depth_exceeded");
		assert.equal(hub.requests.length, 0, "深度闸在传输之前");
	} finally {
		await hub.close();
		iso.cleanup();
	}
});
