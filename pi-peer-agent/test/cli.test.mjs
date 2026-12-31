// CLI 契约（PLAN §2.2）：退出码分层 0/2/3/4、`--json` 的 stdout 只有一行、`--capability/--list` 只读。
// 子进程只拿到隔离 env（绝不继承真实 hub/agentDir）。
import assert from "node:assert/strict";
import { spawn as spawnProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { closedHubUrl, longBrief, makeIsolation, startFakeHub } from "./helpers.mjs";

const BIN = path.join(import.meta.dirname, "..", "bin", "pi-peer-agent.mjs");

/**
 * @param {string[]} args
 * @param {Record<string,string>} env
 * @returns {Promise<{code:number, stdout:string, stderr:string}>}
 */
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

function makeCwd(root) {
	const dir = path.join(root, "project");
	fs.mkdirSync(dir, { recursive: true });
	return fs.realpathSync(dir);
}

test("CLI --model passes a qualified ID through to the Hub, never drops invalid values", async t => {
	const iso = makeIsolation();
	t.after(iso.cleanup);
	const hub = await startFakeHub({ create: body => ({ status: 201, body: { session: { id: "cli", model: body.model } } }) });
	t.after(hub.close);
	const env = { ...iso.env, PI_HUB_URL: hub.url };
	const args = ["--cwd", makeCwd(iso.root), "--kickoff", longBrief(), "--json", "--model"];
	for (const invalid of [[], [""], ["bare"], ["p/one", "--model", "p/two"]]) {
		assert.equal((await runCli([...args, ...invalid], env)).code, 2);
	}
	assert.equal(hub.requests.length, 0);
	const result = await runCli([...args, "p/org/vision"], env);
	assert.equal(result.code, 0, result.stderr);
	assert.equal(JSON.parse(result.stdout).model, "p/org/vision");
	assert.equal(hub.requests[1].body.model, "p/org/vision");
});

test("CLI 正路：--json 只有一行 JSON，退出 0，body 收到文件指针、全文落盘", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const brief = longBrief("cli lane");
		const run = await runCli(["--cwd", cwd, "--kickoff", brief, "--goal", "g", "--from", "parent-7", "--json"], env);
		assert.equal(run.code, 0, run.stderr);
		assert.equal(run.stderr, "");
		const lines = run.stdout.split("\n").filter(Boolean);
		assert.equal(lines.length, 1, `stdout must be exactly one line: ${run.stdout}`);
		const result = JSON.parse(lines[0]);
		assert.equal(result.ok, true);
		assert.equal(result.transport, "hub");
		assert.equal(result.sessionId, "sess-1");

		const posted = hub.requests.find((request) => request.path.endsWith("/prompt"));
		assert.match(posted.body.text, /^【交接进度文件】/m, "首轮 prompt 是文件指针，不是预注入全文");
		assert.equal(posted.body.text.includes(brief), false, "brief 正文不进首轮 token");
		const pointer = posted.body.text.match(/^  (.+)$/m)?.[1];
		assert.ok(pointer && fs.existsSync(pointer), "指针必须指向真的文件");
		assert.ok(fs.readFileSync(pointer, "utf8").includes(brief), "全文在盘上");
		assert.equal(result.briefFile, pointer);
		assert.equal(result.kickoffMode, "pointer");
		assert.match(posted.body.text, /来自会话 parent-7/);
		assert.equal(posted.body.kind, undefined);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("CLI 用法错：缺 --cwd / 未知选项 / 两种 kickoff / 坏 source / 坏 depth ⇒ exit 2", async () => {
	const iso = makeIsolation();
	try {
		const ok = { ...iso.env };
		for (const args of [
			["--kickoff", longBrief()],
			["--cwd", iso.root, "--kickoff", longBrief(), "--nope"],
			["--cwd", iso.root, "--kickoff", longBrief(), "--kickoff-file", "/tmp/x"],
			["--cwd", iso.root, "--kickoff", longBrief(), "--source", "bogus"],
			["--cwd", iso.root],
			["--cwd", iso.root, "--kickoff", longBrief(), "--depth", "abc"],
			["--cwd", iso.root, "--kickoff", longBrief(), "--dedupe-key", "k"],
		]) {
			const run = await runCli(args, ok);
			assert.equal(run.code, 2, `${args.join(" ")} => ${run.code} ${run.stderr}`);
		}
	} finally {
		iso.cleanup();
	}
});

test("CLI v1 不支持的参数（--name/--boot/--role/--labels/--work-scope）⇒ exit 2 且文案指到 PLAN §10 P2", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		for (const args of [
			["--name", "n"],
			["--boot"],
			["--role", "r"],
			["--labels", "a,b"],
			["--work-scope", "src/**"],
			["--accept-dedupe"],
		]) {
			const run = await runCli(["--cwd", cwd, "--kickoff", longBrief(), ...args], env);
			assert.equal(run.code, 2, `${args.join(" ")} => ${run.code} ${run.stderr}`);
			assert.match(run.stderr, /PLAN §10 P2/, run.stderr);
		}
		assert.equal(hub.requests.length, 0, "用法错不该碰 hub");
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("CLI 环境不可用：hub 不可达 ⇒ exit 4 且 --json 仍是一行", async () => {
	const iso = makeIsolation();
	try {
		const env = { ...iso.env, PI_HUB_URL: await closedHubUrl() };
		const cwd = makeCwd(iso.root);
		const run = await runCli(["--cwd", cwd, "--kickoff", longBrief(), "--json"], env);
		assert.equal(run.code, 4, run.stderr);
		const lines = run.stdout.split("\n").filter(Boolean);
		assert.equal(lines.length, 1);
		const result = JSON.parse(lines[0]);
		assert.equal(result.ok, false);
		assert.equal(result.reason, "hub_unreachable");
	} finally {
		iso.cleanup();
	}
});

test("CLI 幂等归 hub：第二次命中 hub 的 200 ⇒ exit 0 + dedupe:true", async () => {
	const iso = makeIsolation();
	const seen = new Set();
	const hub = await startFakeHub({
		create: (body) => {
			if (seen.has(body.clientRequestId)) return { status: 200, body: { id: "sess-1", dedupe: true } };
			seen.add(body.clientRequestId);
			return { status: 201, body: { id: "sess-1" } };
		},
	});
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const args = ["--cwd", cwd, "--kickoff", longBrief("same brief"), "--json"];

		const first = await runCli(args, env);
		assert.equal(first.code, 0, first.stderr);
		assert.equal(JSON.parse(first.stdout.trim()).dedupe, false);

		const second = await runCli(args, env);
		assert.equal(second.code, 0, second.stderr);
		const secondJson = JSON.parse(second.stdout.trim());
		assert.equal(secondJson.ok, true);
		assert.equal(secondJson.dedupe, true);
		assert.equal(secondJson.sessionId, "sess-1");
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("CLI --dry-run：exit 0 且零请求、零落账", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const run = await runCli(["--cwd", cwd, "--kickoff", longBrief("plan"), "--dry-run", "--json"], env);
		assert.equal(run.code, 0, run.stderr);
		const result = JSON.parse(run.stdout.trim());
		assert.equal(result.ok, true);
		assert.equal(result.dryRun, true);
		assert.equal(result.plan, "spawn");
		assert.equal(hub.requests.length, 0);
		assert.equal(fs.existsSync(path.join(env.PI_CODING_AGENT_DIR, "state", "session-spawn")), false);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("CLI --capability / --list：只读 JSON，exit 0", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const cap = await runCli(["--capability", "--json"], env);
		assert.equal(cap.code, 0, cap.stderr);
		const capability = JSON.parse(cap.stdout.trim());
		assert.equal(capability.available, true);
		assert.equal(capability.envInjection, false);
		assert.deepEqual(capability.live, { cwdPeers: 0, hubsessions: 0 });

		const before = await runCli(["--list", "--json"], env);
		assert.equal(before.code, 0, before.stderr);
		assert.deepEqual(JSON.parse(before.stdout.trim()), []);

		const spawned = await runCli(["--cwd", cwd, "--kickoff", longBrief("listed"), "--json"], env);
		assert.equal(spawned.code, 0, spawned.stderr);

		const after = await runCli(["--list", "--json"], env);
		const rows = JSON.parse(after.stdout.trim());
		assert.equal(rows.length, 1);
		assert.equal(rows[0].sessionId, "sess-1");
		assert.equal(rows[0].cwd, cwd);
		assert.equal(rows[0].live, false);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("CLI --peers：无 peer 返回 []，与其他模式互斥，不探 hub、不写 state", async (t) => {
	const iso = makeIsolation();
	t.after(iso.cleanup);
	const hub = await startFakeHub();
	t.after(() => hub.close());
	const env = { ...iso.env, PI_HUB_URL: hub.url };
	const empty = await runCli(["--peers", "--json"], env);
	assert.deepEqual(empty, { code: 0, stdout: "[]\n", stderr: "" });
	for (const args of [["--list"], ["--capability"], ["--cwd", iso.root, "--kickoff", longBrief()]]) {
		assert.equal((await runCli(["--peers", ...args], env)).code, 2);
	}
	assert.equal(hub.requests.length, 0);
	assert.deepEqual(fs.readdirSync(env.PI_CODING_AGENT_DIR), []);
	assert.deepEqual(fs.readdirSync(env.PI_MAILBOX_DIR), []);
});

test("CLI --kickoff-file：内容归档成文件，body.brief 发指针", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const file = path.join(iso.root, "kickoff.md");
		const content = `${longBrief("from a file")}\n\n验收：npm test`;
		fs.writeFileSync(file, content);
		const run = await runCli(["--cwd", cwd, "--kickoff-file", file, "--json"], env);
		assert.equal(run.code, 0, run.stderr);
		const posted = hub.requests.find((request) => request.path.endsWith("/prompt"));
		assert.match(posted.body.text, /^【交接进度文件】/m);
		const pointer = posted.body.text.match(/^  (.+)$/m)?.[1];
		assert.ok(pointer && fs.existsSync(pointer));
		assert.ok(fs.readFileSync(pointer, "utf8").includes(content));
		assert.equal(posted.body.goal, undefined);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});
