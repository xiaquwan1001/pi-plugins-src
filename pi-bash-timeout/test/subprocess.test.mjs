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

async function setupExtensionBash(box, envPatch, options = {}) {
	box.setEnv(envPatch);
	const pi = createFakePi(options);
	registerExtension(pi);
	const notifications = [];
	const statuses = [];
	const ctx = createCtx({ sessionId: "sess-idle", cwd: box.cwd, notifications, statuses });
	await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
	const definition = pi.registeredTools.find((tool) => tool.name === "bash");
	return { pi, ctx, definition, notifications, statuses };
}

test("subprocess：扩展覆写的 bash idle=1s 杀无输出 sleep（exit 137，非 timeout）且进程组无残留；tool_result 走 idle note", async () => {
	const box = makeSandbox();
	try {
		const { pi, ctx, definition } = await setupExtensionBash(box, {
			PI_BASH_IDLE_TIMEOUT_SEC: "1",
			PI_BASH_WARN_BEFORE_SEC: "0",
		});
		assert.ok(definition, "idle>0 应注册 bash 覆写定义");
		const marker = uniqueMarker("pi-bash-timeout-idle-tree");
		const event = {
			type: "tool_call",
			toolName: "bash",
			toolCallId: "call_idle_sub",
			input: { command: spawnTreeCommand(marker) },
		};
		await pi.emit("tool_call", event, ctx);
		assert.equal(event.input.timeout, 1800);
		const started = Date.now();
		const result = await definition.execute("call_idle_sub", event.input, undefined, undefined, ctx);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 8000, `应在 1s idle 附近结束（实得 ${elapsed}ms）`);
		const text = result.content.map((block) => block.text ?? "").join("\n");
		assert.match(text, /\[pi-bash-timeout\] idle-kill/);
		assert.match(text, /exit 137/);
		assert.doesNotMatch(text, /Command timed out after/);
		assert.equal(result.isError, true);
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.deepEqual(pidsWithMarker(marker), [], "idle kill 后不应有子/孙进程残留");

		const toolResult = await pi.emit(
			"tool_result",
			{
				type: "tool_result",
				toolName: "bash",
				toolCallId: "call_idle_sub",
				input: event.input,
				content: result.content,
				details: result.details,
				structuredContent: result.structuredContent,
				isError: result.isError,
			},
			ctx,
		);
		assert.ok(toolResult);
		assert.match(toolResult.content.at(-1).text, /idle 看门狗/);
		const audits = box.readAudit();
		const killAudit = audits.find((line) => line.kind === "bash-idle-kill");
		assert.ok(killAudit);
		assert.equal(killAudit.via, "tool");
		assert.equal(killAudit.exitCode, 137);
		assert.equal(killAudit.idleSec, 1);
		assert.equal(audits.filter((line) => line.kind === "bash-timeout-timeout").length, 0);
	} finally {
		box.cleanup();
	}
});

test("subprocess：显式 2400s、与默认同值的显式 timeout 和 long 跨过静默期；并发默认/非法值仍受保护", async () => {
	const box = makeSandbox();
	try {
		const { pi, ctx, definition } = await setupExtensionBash(box, {
			PI_BASH_IDLE_TIMEOUT_SEC: "0.25",
			PI_BASH_WARN_BEFORE_SEC: "0.1",
		}, { settings: { shellCommandPrefix: "export PI_BT_PREFIX=ok" } });
		const command = 'sleep 0.6; printf "%s" "$PI_BT_PREFIX"';
		const inputs = [
			{ command, timeout: 2400 },
			{ command, timeout: 1800 },
			{ command: `#pi:long\n${command}` },
			{ command },
			{ command, timeout: 0 },
		];
		// 模拟 codemode 预检后并发执行。命令文本和最终 timeout 都可能完全相同。
		for (const [i, input] of inputs.entries()) {
			await pi.emit("tool_call", {
				type: "tool_call", toolName: "bash", toolCallId: `parent/${i}`, parentToolCallId: "parent", input,
			}, ctx);
		}
		assert.deepEqual(inputs.map((input) => input.timeout), [2400, 1800, 14400, 1800, 1800]);
		const results = await Promise.all(inputs.map((input, i) =>
			definition.execute(`parent/${i}`, input, undefined, undefined, ctx)));
		for (const result of results.slice(0, 3)) {
			assert.equal(result.structuredContent.exit_code, 0);
			assert.equal(result.structuredContent.output, "ok", "长任务输出不应混入 idle-warn");
		}
		for (const result of results.slice(3)) assert.equal(result.structuredContent.exit_code, 137);
		assert.equal(box.readAudit().filter((line) => line.kind === "bash-idle-kill").length, 2);
	} finally {
		box.cleanup();
	}
});

test("subprocess：显式超限仍按 max 杀；PI_BASH_LONG、带 shell 前缀的用户 #pi:long 不触发 idle", async () => {
	const box = makeSandbox();
	try {
		const { pi, ctx, definition } = await setupExtensionBash(box, {
			PI_BASH_IDLE_TIMEOUT_SEC: "0.2", PI_BASH_WARN_BEFORE_SEC: "0",
			PI_BASH_TIMEOUT_DEFAULT_SEC: "1", PI_BASH_TIMEOUT_LONG_SEC: "1", PI_BASH_TIMEOUT_MAX_SEC: "1",
		});
		const input = { command: "sleep 3", timeout: 2400 };
		await pi.emit("tool_call", { type: "tool_call", toolName: "bash", toolCallId: "cap", input }, ctx);
		assert.equal(input.timeout, 1);
		await assert.rejects(definition.execute("cap", input, undefined, undefined, ctx), /Command timed out after 1 seconds/);
		const cancel = { command: "sleep 3", timeout: 1 };
		await pi.emit("tool_call", { type: "tool_call", toolName: "bash", toolCallId: "cancel", input: cancel }, ctx);
		await assert.rejects(definition.execute("cancel", cancel, AbortSignal.timeout(100), undefined, ctx), /Command aborted/);

		const command = "#pi:long\nsleep 0.4";
		const { operations } = await pi.emit("user_bash", { type: "user_bash", command, cwd: box.cwd }, ctx);
		const result = await operations.exec(`true\n${command}`, box.cwd, { onData() {} });
		assert.equal(result.exitCode, 0);
		box.setEnv({ PI_BASH_LONG: "1" });
		const env = { command: "sleep 0.4" };
		await pi.emit("tool_call", { type: "tool_call", toolName: "bash", toolCallId: "env", input: env }, ctx);
		const run = await definition.execute("env", env, undefined, undefined, ctx);
		assert.equal(run.structuredContent.exit_code, 0);
		assert.equal(box.readAudit().some((line) => line.kind.startsWith("bash-idle-")), false);
	} finally {
		box.cleanup();
	}
});

test("subprocess：每 200ms 有输出超过 idle=1s 的长任务不被杀（touch 重置静默窗口）", async () => {
	const box = makeSandbox();
	try {
		const { ctx, definition } = await setupExtensionBash(box, {
			PI_BASH_IDLE_TIMEOUT_SEC: "1",
			PI_BASH_WARN_BEFORE_SEC: "0",
			PI_BASH_TIMEOUT_DEFAULT_SEC: "30",
		});
		assert.ok(definition);
		const command = "sh -c 'i=0; while [ $i -lt 7 ]; do echo tick-$i; sleep 0.2; i=$((i+1)); done'";
		const started = Date.now();
		const result = await definition.execute("call_output", { command, timeout: 30 }, undefined, undefined, ctx);
		const elapsed = Date.now() - started;
		assert.ok(elapsed >= 1000, `任务本身应跨过 idle 阈值（实得 ${elapsed}ms）`);
		assert.ok(elapsed < 8000);
		const text = result.content.map((block) => block.text ?? "").join("\n");
		assert.match(text, /tick-6/);
		assert.doesNotMatch(text, /idle-kill/);
		assert.notEqual(result.isError, true);
		assert.equal(box.readAudit().filter((line) => line.kind === "bash-idle-kill").length, 0);
	} finally {
		box.cleanup();
	}
});

test("subprocess：timeout 与 idle 共存 —— 墙钟 timeout=1 先到 ⇒ 仍报 Command timed out after 1 seconds（不串 idle）", async () => {
	const box = makeSandbox();
	try {
		const { pi, ctx, definition } = await setupExtensionBash(box, {
			PI_BASH_IDLE_TIMEOUT_SEC: "5",
			PI_BASH_WARN_BEFORE_SEC: "0",
			PI_BASH_TIMEOUT_DEFAULT_SEC: "1",
		});
		assert.ok(definition);
		const event = { type: "tool_call", toolName: "bash", toolCallId: "call_both", input: { command: "sleep 5" } };
		await pi.emit("tool_call", event, ctx);
		assert.equal(event.input.timeout, 1);
		const started = Date.now();
		let message = "";
		try {
			await definition.execute("call_both", event.input, undefined, undefined, ctx);
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		assert.match(message, /Command timed out after 1 seconds/);
		assert.doesNotMatch(message, /idle-kill/);
		assert.ok(Date.now() - started < 6000);
		assert.equal(box.readAudit().filter((line) => line.kind === "bash-idle-kill").length, 0);
		const result = await pi.emit(
			"tool_result",
			{
				type: "tool_result",
				toolName: "bash",
				toolCallId: "call_both",
				input: event.input,
				content: [{ type: "text", text: message }],
				isError: true,
			},
			ctx,
		);
		assert.match(result.content.at(-1).text, /已按 1s 上限终止/);
		assert.ok(box.readAudit().some((line) => line.kind === "bash-timeout-timeout" && line.effective === 1));
	} finally {
		box.cleanup();
	}
});

test("subprocess：user_bash 外层用户 abort 原样抛 aborted，不误报 124/137、不落 idle 审计", async () => {
	const box = makeSandbox();
	try {
		const chunks = [];
		const auditEvents = [];
		const ops = createUserBashOperations({
			base: createLocalBashOperations(),
			env: {},
			resolveConfig: () => ({ ...defaultConfig(), defaultSec: 30 }),
			resolveIdle: () => ({ idleTimeoutSec: 10, warnBeforeSec: 0 }),
			onAudit: (event) => auditEvents.push(event),
		});
		const outer = new AbortController();
		const started = Date.now();
		const promise = ops.exec("sleep 30", box.cwd, {
			onData: (data) => chunks.push(String(data)),
			signal: outer.signal,
		});
		setTimeout(() => outer.abort(), 100);
		await assert.rejects(promise, /aborted/);
		assert.ok(Date.now() - started < 5000);
		assert.doesNotMatch(chunks.join(""), /idle-kill/);
		assert.equal(auditEvents.filter((event) => /idle|timeout/.test(event.kind)).length, 0);
	} finally {
		box.cleanup();
	}
});

test("subprocess：热改 PI_BASH_IDLE_TIMEOUT_SEC 生效（先注册 600s，改 1s 后下一次调用即 idle 杀）", async () => {
	const box = makeSandbox();
	try {
		const { ctx, definition, statuses } = await setupExtensionBash(box, {
			PI_BASH_IDLE_TIMEOUT_SEC: "600",
			PI_BASH_WARN_BEFORE_SEC: "0",
			PI_BASH_TIMEOUT_DEFAULT_SEC: "30",
		});
		assert.ok(definition);
		assert.equal(statuses.length, 0, "不常驻状态栏");
		box.setEnv({ PI_BASH_IDLE_TIMEOUT_SEC: "1" });
		const started = Date.now();
		const result = await definition.execute("call_hot", { command: "sleep 5", timeout: 30 }, undefined, undefined, ctx);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 4000, `热改 env 后应在 1s idle 附近结束（实得 ${elapsed}ms）`);
		const text = result.content.map((block) => block.text ?? "").join("\n");
		assert.match(text, /\[pi-bash-timeout\] idle-kill/);
		assert.equal(result.isError, true);
		const killAudit = box.readAudit().find((line) => line.kind === "bash-idle-kill");
		assert.ok(killAudit);
		assert.equal(killAudit.idleSec, 1);
	} finally {
		box.cleanup();
	}
});
