// 扩展装配面：provider 全局符号 / tool / 命令的注册与「子进程只注册 provider」的边界。
// 用假 host 记录注册，用 dry-run 避免任何网络与落账。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";

import extension from "../extensions/pi-peer-agent.ts";
import { SPAWN_API_VERSION, SPAWN_PROVIDER_KEY, SPAWN_PROVIDER_VERSION, lookupSpawnProvider, resolveSpawnProvider } from "../src/spawn-api.mjs";
import { makeIsolation } from "./helpers.mjs";

const ENV_KEYS = [
	"HOME",
	"PI_CODING_AGENT_DIR",
	"PI_MAILBOX_DIR",
	"PI_AUTO_AGENT_STATE",
	// 本用例套件自己就可能是子代理宿主：判据清理要覆盖 pi-plugin-kit `inChildProcess()` 的全部标记。
	"PI_SUBAGENT_CHILD",
	"PI_SUBAGENT_DEPTH",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_ASYNC_NATIVE_RUNNER",
	"PI_FABRIC_DEPTH",
	"PI_FABRIC_AGENT_NAME",
	"PI_SESSION_SPAWN_PEER_NOTICE",
];

async function withEnv(overrides, fn) {
	const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
	for (const key of ENV_KEYS) delete process.env[key];
	for (const [key, value] of Object.entries(overrides)) process.env[key] = value;
	try {
		return await fn();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

function createHost() {
	const tools = {};
	const commands = {};
	const events = {};
	const notes = [];
	const api = {
		registerTool: (definition) => (tools[definition.name] = definition),
		registerCommand: (name, definition) => (commands[name] = definition),
		on: (event, handler) => ((events[event] ??= []).push(handler), undefined),
	};
	return { api, tools, commands, events, notes };
}

/**
 * 起一个**已 reparent** 的活进程，模拟真实的平级会话（`/peers` 的过滤判据排除本进程后代，
 * 直接 spawn 的子进程会被当成子代理 runner；这里让中间进程 detach 出孙进程后退出）。
 */
function orphanLiveProc() {
	const script =
		"const{spawn}=require('node:child_process');" +
		"const c=spawn(process.execPath,['-e','setTimeout(()=>{},120000)'],{stdio:'ignore',detached:true});" +
		"console.log(c.pid);c.unref();";
	const pid = Number(execFileSync(process.execPath, ["-e", script], { encoding: "utf8" }).trim());
	const deadline = Date.now() + 3000;
	while (Date.now() < deadline) {
		try {
			const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
			if (Number(fields[1]) !== process.pid) break;
		} catch {
			break;
		}
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
	}
	return { pid, kill: () => { try { process.kill(pid, "SIGKILL"); } catch { /* 已退出 */ } } };
}

test("provider 查不到 vs 版本不认：reason 分开报（阴性控制：version=2 必须是 version-mismatch）", () => {
	const target = {};
	const missing = resolveSpawnProvider(target);
	assert.equal(missing.ok, false);
	assert.equal(missing.reason, "no-provider");
	assert.equal(lookupSpawnProvider(target), undefined);

	target[SPAWN_PROVIDER_KEY] = { version: 2 };
	const mismatched = resolveSpawnProvider(target);
	assert.equal(mismatched.ok, false, "版本 2 不能被当成可用的 provider");
	assert.equal(mismatched.reason, `version-mismatch:2:${SPAWN_API_VERSION}`, "别退化成 no-provider");
	assert.match(mismatched.message, /provider v2/);
	assert.match(mismatched.message, new RegExp(`v${SPAWN_API_VERSION}`));
	assert.equal(lookupSpawnProvider(target), undefined, "兼容封装仍返回 undefined");

	target[SPAWN_PROVIDER_KEY] = { version: SPAWN_API_VERSION };
	assert.equal(resolveSpawnProvider(target).ok, true);
	assert.equal(lookupSpawnProvider(target)?.version, SPAWN_API_VERSION);
	assert.equal(SPAWN_PROVIDER_VERSION, SPAWN_API_VERSION, "旧名 alias 必须与新名同值");
});

test("扩展注册：provider(version 1) + tool spawn_peer_session + 命令 /spawn", async () => {
	const iso = makeIsolation();
	try {
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		await withEnv(
			{ HOME: iso.env.HOME, PI_CODING_AGENT_DIR: iso.env.PI_CODING_AGENT_DIR, PI_MAILBOX_DIR: iso.env.PI_MAILBOX_DIR, PI_AUTO_AGENT_STATE: iso.env.PI_AUTO_AGENT_STATE },
			async () => {
				const host = createHost();
				extension(host.api);
				assert.equal(globalThis[SPAWN_PROVIDER_KEY]?.version, 1);
				assert.equal(lookupSpawnProvider()?.version, 1);
				assert.ok(host.tools.spawn_peer_session);
				assert.match(host.tools.spawn_peer_session.description, /pi-peer-agent --peers.*last_report/);
				assert.ok(host.commands.spawn);
				assert.ok(host.commands.peers, "/peers 只读查询命令应注册（非子进程）");

				const ctx = {
					cwd,
					mode: "tui",
					sessionManager: { getSessionId: () => "parent-session-1", getCwd: () => cwd },
					ui: { notify: (message, kind) => host.notes.push({ message, kind }) },
				};
				// tool dry-run：走判定链，不碰传输、不写盘。
				const toolResult = await host.tools.spawn_peer_session.execute(
					"call-1",
					{ kickoff: "dry tool kickoff", dryRun: true, model: "fixture/org/vision" },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(toolResult.isError, undefined);
				assert.equal(toolResult.details.ok, true);
				assert.equal(toolResult.details.plan, "spawn");
				assert.equal(toolResult.details.model, "fixture/org/vision");
				assert.match(toolResult.content[0].text, /dry-run/);

				// v1 兑现不了的参数：tool 面回 invalid_input（不静默忽略）。
				const rejected = await host.tools.spawn_peer_session.execute(
					"call-2",
					{ kickoff: "dry tool kickoff", name: "wanted-a-name" },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(rejected.isError, true);
				assert.equal(rejected.details.ok, false);
				assert.equal(rejected.details.reason, "invalid_input");
				assert.match(rejected.content[0].text, /PLAN §10 P2/);

				// 命令面：同样 dry-run，输出一条 notify。
				await host.commands.spawn.handler(`--kickoff "command kickoff" --model=fixture/vision --dry-run`, ctx);
				assert.equal(host.notes.length, 1);
				assert.equal(host.notes[0].kind, "info");
				assert.match(host.notes[0].message, /dry-run.*model=fixture\/vision/);
				assert.equal(fs.existsSync(path.join(iso.env.PI_CODING_AGENT_DIR, "state", "session-spawn")), false);

				// 命令面的被禁 flag：一条 error notify，不触发 spawn。
				await host.commands.spawn.handler(`--kickoff "command kickoff" --labels a,b`, ctx);
				assert.equal(host.notes.length, 2);
				assert.equal(host.notes[1].kind, "error");
				assert.match(host.notes[1].message, /PLAN §10 P2/);

				await host.commands.spawn.handler(`--kickoff "test" --model --dry-run`, ctx);
				assert.equal(host.notes[2].kind, "error");
				// session_shutdown 摘掉 provider。
				for (const handler of host.events.session_shutdown ?? []) await handler({}, ctx);
				assert.equal(lookupSpawnProvider(), undefined);
			},
		);
	} finally {
		iso.cleanup();
	}
});

test("/peers：只读列出同 cwd 活平级会话（pid/sessionId/busy/cwd/startedAt + 可选 spawn ledger）", async () => {
	const iso = makeIsolation();
	const peer = orphanLiveProc();
	const other = orphanLiveProc();
	try {
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const otherCwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "other-")));
		const startedAt = "2026-12-18T10:00:00.000Z";
		const presenceDir = path.join(iso.env.PI_MAILBOX_DIR, "presence");
		fs.mkdirSync(presenceDir, { recursive: true });
		const writePresence = (entry) => {
			const payload = { heartbeatAt: new Date().toISOString(), startedAt, ...entry };
			fs.writeFileSync(path.join(presenceDir, `${entry.pid}.json`), `${JSON.stringify(payload)}\n`);
		};
		writePresence({ pid: peer.pid, cwd, sessionId: "sess-peer", busy: false });
		writePresence({ pid: other.pid, cwd: otherCwd, sessionId: "sess-other", busy: true });
		writePresence({ pid: process.pid, cwd, sessionId: "sess-self", busy: true });

		// 可选 spawn ledger：同 sessionId 的 peer 会带上 spawned 信息。
		const spawnsDir = path.join(iso.env.PI_CODING_AGENT_DIR, "state", "session-spawn", "spawns");
		fs.mkdirSync(spawnsDir, { recursive: true });
		fs.writeFileSync(
			path.join(spawnsDir, "sess-peer.json"),
			`${JSON.stringify({ sessionId: "sess-peer", cwd, at: Date.parse(startedAt), source: "tool", goal: "ship it", depth: 1, transport: "hub", kickoff: "posted" })}\n`,
		);

		await withEnv(
			{ HOME: iso.env.HOME, PI_CODING_AGENT_DIR: iso.env.PI_CODING_AGENT_DIR, PI_MAILBOX_DIR: iso.env.PI_MAILBOX_DIR, PI_AUTO_AGENT_STATE: iso.env.PI_AUTO_AGENT_STATE },
			async () => {
				const host = createHost();
				extension(host.api);
				const ctx = {
					cwd,
					mode: "tui",
					sessionManager: { getSessionId: () => "sess-self", getCwd: () => cwd },
					ui: { notify: (message, kind) => host.notes.push({ message, kind }) },
				};
				const listing = () => {
					const out = [];
					const walk = (dir) => {
						if (!fs.existsSync(dir)) return;
						for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
							const entry = path.join(dir, name.name);
							if (name.isDirectory()) walk(entry);
							else out.push(path.relative(iso.root, entry));
						}
					};
					walk(path.join(iso.env.PI_CODING_AGENT_DIR, "state"));
					walk(path.join(iso.env.PI_MAILBOX_DIR, "presence"));
					return out.sort();
				};
				const before = listing();

				await host.commands.peers.handler("", ctx);
				assert.equal(host.notes.length, 1);
				assert.equal(host.notes[0].kind, "info");
				const text = host.notes[0].message;
				assert.match(text, /peers in .*: 1/, "只数同 cwd 活平级会话（自己 / 别的 cwd 不算）");
				assert.ok(text.includes(`pid ${peer.pid}`), "列出生 peer 的 pid");
				assert.ok(text.includes("sess-peer"), "带 sessionId");
				assert.ok(text.includes("闲"), "带 busy=false 的读数");
				assert.ok(text.includes("2026-12-18T10:00:00.000Z"), "带 startedAt");
				assert.ok(text.includes(cwd), "带 cwd");
				assert.ok(text.includes("spawned tool"), "同 sessionId 的 spawn ledger 记录被附上");
				assert.ok(text.includes("goal=ship it"));
				assert.ok(!text.includes(`pid ${other.pid}`), "别的 cwd 的会话不列");
				assert.ok(!text.includes(`pid ${process.pid}`), "自己不列");
				assert.ok(text.includes('tools.last_report({session:"sess-peer"})'));

				// CLI 的父进程才是本会话；手动启动且没入过 spawn 账本的 peer 也要能查。
				const bin = path.resolve(import.meta.dirname, "../bin/pi-peer-agent.mjs");
				const cli = (...args) => execFileSync(process.execPath, [bin, "--peers",
					...(process.platform === "linux" ? [] : ["--parent-session", "sess-self"]), ...args],
					{ cwd, env: iso.env, encoding: "utf8" });
				assert.equal(cli().trimEnd(), text, "CLI 与 /peers 同一口径且排除发问的 pi");
				const sessionFile = path.join(otherCwd, "other.jsonl");
				fs.writeFileSync(sessionFile, [
					{ type: "session", id: "sess-other", cwd: otherCwd },
					{ type: "message", message: { role: "user", content: "核对\n 最新任务" } },
					{ type: "message", message: { role: "assistant", stopReason: "stop", content: "不应返回汇报正文" } },
				].map((entry) => JSON.stringify(entry)).join("\n"));
				writePresence({ pid: other.pid, cwd: otherCwd, sessionId: "sess-other", sessionFile, busy: true });
				const json = cli("--cwd", otherCwd, "--json");
				assert.equal(json.trim().split("\n").length, 1);
				assert.deepEqual(JSON.parse(json), [{
					pid: other.pid, sessionId: "sess-other", cwd: otherCwd, startedAt, busy: true,
					taskPreview: "核对 最新任务", taskSource: "user",
				}]);
				assert.deepEqual(listing(), before, "/peers 和 --peers 纯只读：不写任何文件");

				// 没有 live peer 的 cwd 也有明确读数（0 条）。
				const emptyCwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "empty-")));
				const emptyHost = createHost();
				extension(emptyHost.api);
				const emptyCtx = {
					cwd: emptyCwd,
					mode: "tui",
					sessionManager: { getSessionId: () => "sess-self", getCwd: () => emptyCwd },
					ui: { notify: (message, kind) => emptyHost.notes.push({ message, kind }) },
				};
				await emptyHost.commands.peers.handler("", emptyCtx);
				assert.match(emptyHost.notes[0].message, /peers in .*: 0 \(no live peer session/, "空 cwd 明确报 0");
			},
		);
	} finally {
		peer.kill();
		other.kill();
		iso.cleanup();
	}
});

test("session_start 观察器默认关：不起 5s timer；显式 PI_SESSION_SPAWN_PEER_NOTICE=on 才装", async () => {
	const iso = makeIsolation();
	try {
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const originalSetInterval = globalThis.setInterval;
		const intervals = [];
		globalThis.setInterval = (...args) => {
			const handle = originalSetInterval(...args);
			intervals.push(handle);
			return handle;
		};
		try {
			await withEnv(
				{ HOME: iso.env.HOME, PI_CODING_AGENT_DIR: iso.env.PI_CODING_AGENT_DIR, PI_MAILBOX_DIR: iso.env.PI_MAILBOX_DIR, PI_AUTO_AGENT_STATE: iso.env.PI_AUTO_AGENT_STATE },
				async () => {
					const host = createHost();
					host.api.sendMessage = () => {};
					extension(host.api);
					const ctx = {
						cwd,
						mode: "tui",
						sessionManager: { getSessionId: () => "sess-1", getCwd: () => cwd },
						ui: { notify: () => {} },
						isIdle: () => true,
					};
					for (const handler of host.events.session_start ?? []) await handler({}, ctx);
					assert.equal(intervals.length, 0, "默认关：session_start 不装观察器、不起 timer");
					for (const handler of host.events.session_shutdown ?? []) await handler({}, ctx);

					process.env.PI_SESSION_SPAWN_PEER_NOTICE = "on";
					for (const handler of host.events.session_start ?? []) await handler({}, ctx);
					assert.equal(intervals.length, 1, "显式开启才装观察器并起 timer");
					for (const handler of host.events.session_shutdown ?? []) await handler({}, ctx);
				},
			);
		} finally {
			for (const handle of intervals) clearInterval(handle);
			globalThis.setInterval = originalSetInterval;
		}
	} finally {
		iso.cleanup();
	}
});

test("子进程：仍注册 provider，但不注册 tool / 命令", async () => {
	const iso = makeIsolation();
	try {
		await withEnv(
			{
				HOME: iso.env.HOME,
				PI_CODING_AGENT_DIR: iso.env.PI_CODING_AGENT_DIR,
				PI_SUBAGENT_CHILD: "1",
			},
			async () => {
				const host = createHost();
				extension(host.api);
				assert.equal(lookupSpawnProvider()?.version, 1, "别的会话可能需要本进程的 provider");
				assert.deepEqual(Object.keys(host.tools), []);
				assert.deepEqual(Object.keys(host.commands), []);
			},
		);
	} finally {
		iso.cleanup();
	}
});
