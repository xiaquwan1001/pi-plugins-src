// 投递语义二选一（插队 steer / 排队 followUp）：CLI 写字段 + 读方按 pi 原版 sendUserMessage({deliverAs}) 注入。
// 每个用例临时信箱根 + 临时 presence，不碰真实名册。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const MAILBOX_SEND = fileURLToPath(new URL("../bin/mailbox-send", import.meta.url));
const ENV_NAMES = ["PI_MAILBOX_DIR", "PI_MAILBOX_DELIVER", "HOME"];

function saveEnv() {
	return new Map(ENV_NAMES.map((name) => [name, process.env[name]]));
}
function restoreEnv(saved) {
	for (const [name, value] of saved) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
}
function makeRoot() {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-deliver-"));
	mkdirSync(join(root, "presence"), { recursive: true });
	writeFileSync(
		join(root, "presence", `${process.pid}.json`),
		JSON.stringify({ pid: process.pid, cwd: "/repo", heartbeatAt: new Date().toISOString(), boot: false, sessionId: "sid-1" }),
	);
	return root;
}
function sendFile(root) {
	const inbox = join(root, "inbox", String(process.pid));
	const names = fs.readdirSync(inbox).filter((n) => n.endsWith(".json"));
	assert.equal(names.length, 1, "exactly one message file written");
	return JSON.parse(readFileSync(join(inbox, names[0]), "utf8"));
}

test("mailbox-send --steer 写 deliverAs=steer（插队）；--follow-up 写 followUp（排队）", () => {
	const saved = saveEnv();
	try {
		for (const [flag, expected] of [
			["--steer", "steer"],
			["--follow-up", "followUp"],
			["--deliver-as", null],
		]) {
			const root = makeRoot();
			try {
				const args =
					flag === "--deliver-as"
						? ["--deliver-as", "followUp", "--pid", String(process.pid), "消息"]
						: [flag, "--pid", String(process.pid), "消息"];
				execFileSync(process.execPath, [MAILBOX_SEND, ...args], {
					env: { ...process.env, PI_MAILBOX_DIR: root },
					stdio: ["ignore", "ignore", "pipe"],
				});
				const payload = sendFile(root);
				assert.equal(payload.deliverAs, expected ?? "followUp", `${flag} must persist the requested mode`);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}
	} finally {
		restoreEnv(saved);
	}
});

test("mailbox-send 默认不写 deliverAs（读方走 steer 默认）；非法 --deliver-as 是用法错 exit 2", () => {
	const saved = saveEnv();
	try {
		const root = makeRoot();
		try {
			execFileSync(process.execPath, [MAILBOX_SEND, "--pid", String(process.pid), "默认插队"], {
				env: { ...process.env, PI_MAILBOX_DIR: root },
				stdio: ["ignore", "ignore", "pipe"],
			});
			assert.equal("deliverAs" in sendFile(root), false, "default path leaves field absent (reader defaults steer)");
			const bad = spawnSync(process.execPath, [MAILBOX_SEND, "--deliver-as", "bogus", "--pid", String(process.pid), "x"], {
				env: { ...process.env, PI_MAILBOX_DIR: root },
				encoding: "utf8",
			});
			assert.equal(bad.status, 2);
			assert.match(bad.stderr, /--deliver-as/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	} finally {
		restoreEnv(saved);
	}
});

test("读方把两种语义原样交给 pi 原版 sendUserMessage({deliverAs})", async () => {
	const saved = saveEnv();
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-deliver-inject-"));
	try {
		process.env.PI_MAILBOX_DIR = root;
		delete process.env.PI_MAILBOX_DELIVER;
		const mod = await import(`../index.ts?t=${Math.random()}`);
		const handlers = {};
		const sent = [];
		const pi = {
			on: (event, cb) => ((handlers[event] = cb), undefined),
			getSessionName: () => null,
			sendUserMessage: (content, options) => sent.push({ content, options }),
			registerCommand: () => undefined,
		};
		const ctx = {
			mode: "tui",
			hasUI: true,
			cwd: "/tmp/project",
			sessionManager: { getSessionId: () => "sid-1", getSessionFile: () => "/tmp/s.jsonl", getCwd: () => "/tmp/project" },
			isIdle: () => false,
			ui: { notify: () => undefined },
		};
		mod.default(pi);
		const inbox = join(root, "inbox", String(process.pid));
		mkdirSync(inbox, { recursive: true });
		writeFileSync(join(inbox, "1-a.json"), JSON.stringify({ text: "插队消息", from: "test", ts: new Date().toISOString(), deliverAs: "steer" }));
		writeFileSync(join(inbox, "2-b.json"), JSON.stringify({ text: "排队消息", from: "test", ts: new Date().toISOString(), deliverAs: "followUp" }));
		await handlers.session_start?.({}, ctx);
		assert.deepEqual(
			sent.map((s) => s.options?.deliverAs),
			["steer", "followUp"],
		);
		handlers.session_shutdown?.();
	} finally {
		rmSync(root, { recursive: true, force: true });
		restoreEnv(saved);
	}
});
