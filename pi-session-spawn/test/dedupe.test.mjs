// 幂等透传（PLAN §2.4/§4/§8）：v1 的 10 min 幂等**完全归 hub**（`(from, sha256(brief))`）。
// 本包不建第二张表：同一 brief 第二次仍然打到 hub，由 hub 决定回 200 dedupe；本地 ledger 命中不能当成功凭证。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { spawn } from "../src/spawn-api.mjs";
import { closedHubUrl, ledgerFiles, longBrief, makeIsolation, readAudit, startFakeHub } from "./helpers.mjs";

function makeCwd(root) {
	const dir = path.join(root, "project");
	fs.mkdirSync(dir, { recursive: true });
	return fs.realpathSync(dir);
}

test("幂等归 hub：第一次 201 新建，第二次同 brief ⇒ hub 回 200 dedupe + 同一个 id", async () => {
	const iso = makeIsolation();
	// 假 hub 自己当幂等表：同 brief 第二次回 200 + dedupe:true。
	const seen = new Map();
	const hub = await startFakeHub({
		handoff: (body) => {
			const key = `${body.from ?? "unattached"}\n${body.brief}`;
			const hit = seen.get(key);
			if (hit) return { status: 200, body: { id: hit, dedupe: true } };
			seen.set(key, "sess-1");
			return { status: 201, body: { id: "sess-1" } };
		},
	});
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const brief = longBrief("dedupe");
		const now = Date.parse("2026-12-13T10:00:00Z");

		const first = await spawn({ cwd, kickoff: brief, source: "cli", goal: "g" }, { env, now });
		assert.equal(first.ok, true);
		assert.equal(first.dedupe, false);
		assert.equal(first.sessionId, "sess-1");

		const replay = await spawn({ cwd, kickoff: brief, source: "cli", goal: "g" }, { env, now: now + 60_000 });
		assert.equal(replay.ok, true, "幂等命中是成功（旧版「dedupe 未接受就拒」的口径已删）");
		assert.equal(replay.dedupe, true);
		assert.equal(replay.sessionId, "sess-1");
		// 本地没有闸：两次都打了 hub（幂等由 hub 判，不由我们猜）。
		assert.equal(hub.requests.filter((request) => request.method === "POST").length, 2);

		assert.deepEqual(ledgerFiles(env), ["sess-1.json"], "同一个 id 只有一条 ledger（不是按 brief 复制）");
		const audit = readAudit(env);
		assert.equal(audit.length, 2, "两次成功各一行审计");
		assert.equal(audit[1].dedupe, true);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("本地 ledger 有同一 (cwd, brief) 记录但 hub 不可达 ⇒ 失败，不报成功", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	const env = { ...iso.env, PI_HUB_URL: hub.url };
	const cwd = makeCwd(iso.root);
	const brief = longBrief("ledger only");
	try {
		const first = await spawn({ cwd, kickoff: brief, source: "cli" }, { env });
		assert.equal(first.ok, true);
		assert.deepEqual(ledgerFiles(env), ["sess-1.json"]);
	} finally {
		await hub.close();
	}
	try {
		const offline = { ...iso.env, PI_HUB_URL: await closedHubUrl() };
		const replay = await spawn({ cwd, kickoff: brief, source: "cli" }, { env: offline });
		assert.equal(replay.ok, false, "ledger 里的历史记录不是成功凭证");
		assert.equal(replay.reason, "hub_unreachable");
		assert.equal(replay.sessionId, undefined);
	} finally {
		iso.cleanup();
	}
});
