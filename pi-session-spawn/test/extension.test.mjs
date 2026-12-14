// 扩展装配面：provider 全局符号 / tool / 命令的注册与「子进程只注册 provider」的边界。
// 用假 host 记录注册，用 dry-run 避免任何网络与落账。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import extension from "../extensions/pi-session-spawn.ts";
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
				assert.ok(host.commands.spawn);

				const ctx = {
					cwd,
					mode: "tui",
					sessionManager: { getSessionId: () => "parent-session-1", getCwd: () => cwd },
					ui: { notify: (message, kind) => host.notes.push({ message, kind }) },
				};
				// tool dry-run：走判定链，不碰传输、不写盘。
				const toolResult = await host.tools.spawn_peer_session.execute(
					"call-1",
					{ kickoff: "dry tool kickoff", dryRun: true },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(toolResult.isError, undefined);
				assert.equal(toolResult.details.ok, true);
				assert.equal(toolResult.details.plan, "spawn");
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
				await host.commands.spawn.handler(`--kickoff "command kickoff" --dry-run`, ctx);
				assert.equal(host.notes.length, 1);
				assert.equal(host.notes[0].kind, "info");
				assert.match(host.notes[0].message, /dry-run/);
				assert.equal(fs.existsSync(path.join(iso.env.PI_CODING_AGENT_DIR, "state", "session-spawn")), false);

				// 命令面的被禁 flag：一条 error notify，不触发 spawn。
				await host.commands.spawn.handler(`--kickoff "command kickoff" --labels a,b`, ctx);
				assert.equal(host.notes.length, 2);
				assert.equal(host.notes[1].kind, "error");
				assert.match(host.notes[1].message, /PLAN §10 P2/);

				// session_shutdown 摘掉 provider。
				for (const handler of host.events.session_shutdown ?? []) await handler({}, ctx);
				assert.equal(lookupSpawnProvider(), undefined);
			},
		);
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
