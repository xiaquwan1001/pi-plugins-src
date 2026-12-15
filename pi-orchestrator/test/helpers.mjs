// 测试夹：临时 HOME/agentDir/mailbox + 桩脚本（绝不碰真实 <agent dir>/ 与真实 mailbox）。
import fs from "node:fs";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const ENV_KEYS = [
	"HOME",
	"PI_CODING_AGENT_DIR",
	"PI_MAILBOX_DIR",
	"PI_AUTO_MAILBOX_DIR",
	"PI_WECHAT_MAILBOX",
	"PI_ORCH_STATE",
	"PI_ORCH_MAILBOX_BIN",
	"PI_ORCH_PEER_AGENT_BIN",
	"PI_ORCH_MAIN_SESSION",
	"PI_HUB_CONFIG_DIR",
	"PI_HUB_MAX_LIVE",
	"PI_HUB",
	"PI_SPAWN_MAX_DEPTH",
	"PI_SPAWN_MAX_PEERS_PER_CWD",
	"PI_SPAWN_MAX_PER_HOUR",
	"PI_SUBAGENT_CHILD",
	"PI_SUBAGENT_DEPTH",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_ASYNC_NATIVE_RUNNER",
	"PI_FABRIC_DEPTH",
	"PI_FABRIC_AGENT_NAME",
];

export function makeIsolation() {
	const root = mkdtempSync(path.join(tmpdir(), "pi-orchestrator-test-"));
	const dirs = ["home", "agent", "mailbox", "hubcfg", "bin"];
	for (const d of dirs) fs.mkdirSync(path.join(root, d), { recursive: true });
	const callsFile = path.join(root, "mailbox-calls.jsonl");
	const mailboxStub = path.join(root, "bin", "mailbox-send");
	fs.writeFileSync(
		mailboxStub,
		`#!/bin/sh\nprintf '%s\\n' "$*" >> "${callsFile}"\nexit \${FAKE_MAILBOX_EXIT:-0}\n`,
		"utf8",
	);
	fs.chmodSync(mailboxStub, 0o755);
	const env = {
		HOME: path.join(root, "home"),
		PI_CODING_AGENT_DIR: path.join(root, "agent"),
		PI_MAILBOX_DIR: path.join(root, "mailbox"),
		PI_HUB_CONFIG_DIR: path.join(root, "hubcfg"),
		PI_ORCH_MAILBOX_BIN: mailboxStub,
		PATH: `/usr/bin:/bin`,
	};
	return {
		root,
		env,
		callsFile,
		mailboxStub,
		cleanup() {
			rmSync(root, { recursive: true, force: true });
		},
	};
}

export async function withEnv(overrides, fn) {
	const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
	for (const key of ENV_KEYS) delete process.env[key];
	for (const [k, v] of Object.entries(overrides ?? {})) process.env[k] = v;
	try {
		return await fn();
	} finally {
		for (const key of ENV_KEYS) {
			const value = saved.get(key);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

export function readMailboxCalls(iso) {
	try {
		return fs
			.readFileSync(iso.callsFile, "utf8")
			.split("\n")
			.filter(Boolean);
	} catch {
		return [];
	}
}

export function makeTmpCwd(iso, name = "project") {
	const dir = path.join(iso.root, name);
	fs.mkdirSync(dir, { recursive: true });
	return fs.realpathSync(dir);
}

/** 建一个 goal + 一个 task（直接走 ops/protocol/ledger，避免每次测试重复拼）。 */
export async function seedGoal(iso, { objective = "test goal", tasks } = {}) {
	const { validateGoal } = await import("../src/protocol.mjs");
	const { writeGoal, newGoalId } = await import("../src/ledger.mjs");
	const { planGoal } = await import("../src/ops.mjs");
	const cwd = makeTmpCwd(iso);
	const now = Date.now();
	const validated = validateGoal(
		{ objective, main: { sessionId: "main-session", pid: 123, cwd }, budget: { maxTasks: 16, maxParallel: 4 } },
		{ now },
	);
	if (!validated.ok) throw new Error(validated.message);
	const goal = validated.value;
	if (!writeGoal(goal, { env: iso.env })) throw new Error("writeGoal failed");
	if (Array.isArray(tasks) && tasks.length) {
		const r = planGoal({ goalId: goal.goalId, tasks, env: iso.env, now, actorSessionId: "orch-session" });
		if (!r.ok) throw new Error(`plan failed: ${r.reason} ${r.message}`);
	}
	return { goal, cwd };
}

export function taskInput(id, overrides = {}) {
	return {
		id,
		title: `task ${id}`,
		kind: "subagent",
		role: "worker",
		brief: `Do ${id}. Run the check and submit the result.`,
		acceptance: ["gate gives exit code 0"],
		...overrides,
	};
}
