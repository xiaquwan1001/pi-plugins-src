// 真实子进程：宿主 createBashTool / createLocalBashOperations 在注入 timeout 后 1s 内结束且进程组无残留。
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createBashTool, createLocalBashOperations } from "@earendil-works/pi-coding-agent";

import registerExtension from "../extensions/pi-bash-timeout.ts";
import { defaultConfig } from "../src/config.ts";
import { createUserBashOperations } from "../src/userbash.ts";
import { createCtx, createFakePi, makeSandbox } from "./helper.mjs";

function uniqueMarker(prefix) {
	return `${prefix}-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

/** 用 node 子进程当「孙进程」：cmdline 带唯一 marker 才能证明它真的被杀（sleep 的 cmdline 不带注释）。 */
function spawnTreeCommand(marker) {
	return `sh -c 'node -e "setTimeout(() => {}, 30000)" ${marker}' & sh -c 'node -e "setTimeout(() => {}, 30000)" ${marker}'`;
}

function pidsWithMarker(marker) {
	if (process.platform !== "linux") return [];
	const found = [];
	for (const name of readdirSync("/proc")) {
		if (!/^\d+$/.test(name)) continue;
		try {
			const cmdline = readFileSync(`/proc/${name}/cmdline`, "utf8");
			if (cmdline.includes(marker)) found.push(Number(name));
		} catch {
			/* 进程刚退出/无权限：忽略 */
		}
	}
	return found;
}

test("subprocess：宿主 bash 注入 timeout=1 ⇒ 1s 左右抛 Command timed out after 1 seconds，进程组无残留", async () => {
	const box = makeSandbox();
	try {
		const tool = createBashTool(box.cwd, { operations: createLocalBashOperations() });
		const marker = uniqueMarker("pi-bash-timeout-tree");
		const started = Date.now();
		await assert.rejects(
			tool.execute("t1", { command: spawnTreeCommand(marker), timeout: 1 }, undefined, undefined),
			/Command timed out after 1 seconds/,
		);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 8000, `应在 1s 超时附近结束（实得 ${elapsed}ms）`);
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.deepEqual(pidsWithMarker(marker), [], "超时杀进程组后不应有子/孙进程残留");
	} finally {
		box.cleanup();
	}
});

test("subprocess：扩展 tool_call 注入的 timeout 真的被宿主执行（默认档=1s 集成）", async () => {
	const box = makeSandbox();
	try {
		box.setEnv({ PI_BASH_TIMEOUT_DEFAULT_SEC: "1" });
		const pi = createFakePi();
		registerExtension(pi);
		const notifications = [];
		const ctx = createCtx({ sessionId: "sess-sub", cwd: box.cwd, notifications });
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		const marker = uniqueMarker("pi-bash-timeout-ext");
		const event = { type: "tool_call", toolName: "bash", toolCallId: "call_sub", input: { command: spawnTreeCommand(marker) } };
		await pi.emit("tool_call", event, ctx);
		assert.equal(event.input.timeout, 1);

		const tool = createBashTool(box.cwd, { operations: createLocalBashOperations() });
		const started = Date.now();
		let message = "";
		try {
			await tool.execute("call_sub", event.input, undefined, undefined);
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		assert.match(message, /Command timed out after 1 seconds/);
		assert.ok(Date.now() - started < 8000);
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.deepEqual(pidsWithMarker(marker), []);

		const result = await pi.emit(
			"tool_result",
			{
				type: "tool_result",
				toolName: "bash",
				toolCallId: "call_sub",
				input: event.input,
				content: [{ type: "text", text: message }],
				isError: true,
			},
			ctx,
		);
		assert.match(result.content.at(-1).text, /不要盲目重跑/);
		assert.ok(box.readAudit().some((line) => line.kind === "bash-timeout-timeout"));
	} finally {
		box.cleanup();
	}
});

test("subprocess：user_bash operations 包装真实 createLocalBashOperations ⇒ timeout=1 返回 exitCode 124 且无残留", async () => {
	const box = makeSandbox();
	try {
		const marker = uniqueMarker("pi-bash-timeout-user");
		const auditEvents = [];
		const chunks = [];
		const ops = createUserBashOperations({
			base: createLocalBashOperations(),
			env: {},
			resolveConfig: () => ({ ...defaultConfig(), defaultSec: 1 }),
			onAudit: (event) => auditEvents.push(event),
		});
		const started = Date.now();
		const result = await ops.exec(spawnTreeCommand(marker), box.cwd, {
			onData: (data) => chunks.push(String(data)),
		});
		assert.deepEqual(result, { exitCode: 124 });
		assert.ok(Date.now() - started < 8000);
		assert.ok(chunks.join("").includes("[bash-timeout]"));
		assert.ok(auditEvents.some((event) => event.kind === "bash-timeout-timeout"));
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.deepEqual(pidsWithMarker(marker), []);
	} finally {
		box.cleanup();
	}
});
