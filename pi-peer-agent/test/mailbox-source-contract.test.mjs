// mailbox 新会话投递契约（pi-peer-agent CLI `--source mailbox --kickoff <正文> --json`）：
//   - 无 --allow 且无 allow.json ⇒ fail-closed cwd_not_allowed（exit 3，零 hub 请求）；
//   - 带 --allow ⇒ 走当前 hub 通用会话面创建新会话 + 投 kickoff，JSON 单行给 mailbox 解析 sessionId。
import assert from "node:assert/strict";
import { spawn as spawnProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { longBrief, makeIsolation, startFakeHub } from "./helpers.mjs";

const BIN = path.join(import.meta.dirname, "..", "bin", "pi-peer-agent.mjs");

function runCli(args, env) {
	return new Promise((resolve) => {
		const child = spawnProcess(process.execPath, [BIN, ...args], { env, cwd: path.dirname(env.HOME) });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("error", (error) => resolve({ code: -1, stdout, stderr: `${stderr}\n${String(error)}` }));
		child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
	});
}

test("--source mailbox 无 --allow/allow.json ⇒ fail-closed cwd_not_allowed，零请求", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub({ generic: true });
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = path.join(iso.root, "repo");
		fs.mkdirSync(cwd, { recursive: true });
		const res = await runCli(["--cwd", cwd, "--source", "mailbox", "--kickoff", longBrief("mailbox gate"), "--json"], env);
		assert.equal(res.code, 3, `${res.stdout}\n${res.stderr}`);
		const result = JSON.parse(res.stdout.trim());
		assert.equal(result.ok, false);
		assert.equal(result.reason, "cwd_not_allowed");
		assert.equal(hub.requests.length, 0, "来源闸拒收不得碰 hub");
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("--source mailbox --allow 契约：创建新会话并投 kickoff，返回单行 JSON sessionId（mailbox 解析面）", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub({ generic: true });
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = path.join(iso.root, "repo");
		fs.mkdirSync(cwd, { recursive: true });
		const kickoff = longBrief("mailbox spawn contract");
		const res = await runCli(
			["--cwd", cwd, "--source", "mailbox", "--kickoff", kickoff, "--goal", "新会话目标", "--allow", "--json"],
			env,
		);
		assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
		const lines = res.stdout.split("\n").filter(Boolean);
		assert.equal(lines.length, 1, "mailbox-send 依赖 stdout 最后一行是单行 JSON");
		const result = JSON.parse(lines[0]);
		assert.equal(result.ok, true);
		assert.equal(result.sessionId, "sess-1");
		assert.equal(result.kickoff, "posted");
		assert.equal(hub.requests[0].method, "GET");
		const created = hub.requests.find((r) => r.method === "POST" && r.path === "/v1/sessions");
		assert.ok(created, "必须新建平级会话（不是学习/子代理）");
		const prompted = hub.requests.find((r) => r.method === "POST" && /\/v1\/sessions\/[^/]+\/prompt$/.test(r.path));
		assert.ok(prompted, "必须把 kickoff 投给新会话");
		assert.match(prompted.body.text, /新会话目标/);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});
