// pi-bash-timeout 扩展钩子（假 pi/ctx）：tool_call 注入/cap/long/invalid、tool_result 提示与原结构保留、
// 并行/乱序/嵌套不串号、session 隔离与清理、配置非法只报一次、user_bash 返回 operations。
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import registerExtension from "../extensions/pi-bash-timeout.ts";
import { createCtx, createFakePi, makeSandbox } from "./helper.mjs";

function toolCallEvent(toolCallId, input, extra = {}) {
	return { type: "tool_call", toolName: "bash", toolCallId, input, ...extra };
}

function toolResultEvent(toolCallId, content, extra = {}) {
	return {
		type: "tool_result",
		toolName: "bash",
		toolCallId,
		input: {},
		content,
		isError: false,
		...extra,
	};
}

function setup(box, { sessionId = "sess-1" } = {}) {
	const pi = createFakePi();
	registerExtension(pi);
	const notifications = [];
	const ctx = createCtx({ sessionId, cwd: box.cwd, notifications });
	return { pi, ctx, notifications };
}

test("extension：未设 timeout ⇒ 注入 1800；不追加模型可见提示，只给用户一次性 info notify；inject 不落审计", async () => {
	const box = makeSandbox();
	try {
		const { pi, ctx, notifications } = setup(box);
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		const event = toolCallEvent("call_1", { command: "echo hi" });
		await pi.emit("tool_call", event, ctx);
		assert.equal(event.input.timeout, 1800);
		assert.equal(notifications.length, 1, "首次默认注入给用户一次系统提醒");
		assert.equal(notifications[0].level, "info");
		assert.match(notifications[0].message, /默认注入 1800s/);

		// 同会话第二次默认注入不再 notify
		await pi.emit("tool_call", toolCallEvent("call_2", { command: "echo hi again" }), ctx);
		assert.equal(notifications.length, 1);

		const content = [{ type: "text", text: "hi" }];
		const details = { existing: true };
		const structuredContent = { output: "hi", exit_code: 0 };
		const result = await pi.emit(
			"tool_result",
			toolResultEvent("call_1", content, { details, structuredContent }),
			ctx,
		);
		assert.equal(result, undefined, "普通默认注入不改 tool_result（不向模型注入回执）");
		assert.equal(box.readAudit().length, 0, "inject 不应每次刷审计");
	} finally {
		box.cleanup();
	}
});

test("extension：显式 300 ≤ MAX ⇒ 不改不提示（tool_result 返回 undefined）；cap/long/invalid 带提示与审计", async () => {
	const box = makeSandbox();
	try {
		const { pi, ctx } = setup(box);
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

		const explicit = toolCallEvent("call_keep", { command: "echo hi", timeout: 300 });
		await pi.emit("tool_call", explicit, ctx);
		assert.equal(explicit.input.timeout, 300);
		assert.equal(await pi.emit("tool_result", toolResultEvent("call_keep", [{ type: "text", text: "ok" }]), ctx), undefined);

		const capped = toolCallEvent("call_cap", { command: "sleep 30", timeout: 999999 });
		await pi.emit("tool_call", capped, ctx);
		assert.equal(capped.input.timeout, 21600);
		const capResult = await pi.emit("tool_result", toolResultEvent("call_cap", [{ type: "text", text: "ok" }]), ctx);
		assert.match(capResult.content[1].text, /超过硬上限 21600s/);

		const long = toolCallEvent("call_long", { command: "#pi:long\nnpm run build" });
		await pi.emit("tool_call", long, ctx);
		assert.equal(long.input.timeout, 14400);
		const longResult = await pi.emit("tool_result", toolResultEvent("call_long", [{ type: "text", text: "ok" }]), ctx);
		assert.match(longResult.content[1].text, /#pi:long/);

		const invalid = toolCallEvent("call_invalid", { command: "echo hi", timeout: 0 });
		await pi.emit("tool_call", invalid, ctx);
		assert.equal(invalid.input.timeout, 1800);
		const invalidResult = await pi.emit(
			"tool_result",
			toolResultEvent("call_invalid", [{ type: "text", text: "ok" }]),
			ctx,
		);
		assert.match(invalidResult.content[1].text, /非法 timeout/);

		const kinds = box.readAudit().map((line) => line.kind);
		assert.deepEqual(kinds, ["bash-timeout-cap", "bash-timeout-long", "bash-timeout-invalid"]);
	} finally {
		box.cleanup();
	}
});

test("extension：并行调用 + tool_result 乱序/嵌套 id 不串号（按 sessionId+toolCallId 索引）", async () => {
	const box = makeSandbox();
	try {
		const { pi, ctx } = setup(box);
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

		const first = toolCallEvent("call_A", { command: "echo A" }); // inject 1800
		const second = toolCallEvent("call_B", { command: "echo B", timeout: 999999 }); // cap 21600
		const nested = toolCallEvent("call_C/2", { command: "#pi:long\necho N" }, { parentToolCallId: "call_C" });
		await pi.emit("tool_call", first, ctx);
		await pi.emit("tool_call", second, ctx);
		await pi.emit("tool_call", nested, ctx);
		assert.equal(first.input.timeout, 1800);
		assert.equal(second.input.timeout, 21600);
		assert.equal(nested.input.timeout, 14400);

		// 乱序：先回 B（cap），再回嵌套，最后回 A（inject，无模型可见提示）
		const resB = await pi.emit("tool_result", toolResultEvent("call_B", [{ type: "text", text: "B" }]), ctx);
		assert.match(resB.content[1].text, /超过硬上限 21600s/);
		assert.doesNotMatch(resB.content[1].text, /已注入 1800s/);

		const resNested = await pi.emit(
			"tool_result",
			toolResultEvent("call_C/2", [{ type: "text", text: "N" }], { parentToolCallId: "call_C" }),
			ctx,
		);
		assert.match(resNested.content[1].text, /#pi:long/);

		const resA = await pi.emit("tool_result", toolResultEvent("call_A", [{ type: "text", text: "A" }]), ctx);
		assert.equal(resA, undefined, "A 是普通默认注入，不追加模型可见提示");

		// A 的 pending 已消费：即使只对 cap 类结果可观测，也再确认不会重复返回
		assert.equal(await pi.emit("tool_result", toolResultEvent("call_A", [{ type: "text", text: "A" }]), ctx), undefined);
	} finally {
		box.cleanup();
	}
});

test("extension：session 隔离（不同 session 同 toolCallId 不串号）+ session_start/shutdown 清本会话", async () => {
	const box = makeSandbox();
	try {
		const { pi, ctx } = setup(box, { sessionId: "sess-A" });
		const other = createCtx({ sessionId: "sess-B", cwd: box.cwd });
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

		const call = toolCallEvent("same-id", { command: "echo A", timeout: 999999 });
		await pi.emit("tool_call", call, ctx);
		assert.equal(call.input.timeout, 21600);

		// B 会话回同名 id ⇒ 不应拿到 A 的提示
		assert.equal(
			await pi.emit("tool_result", toolResultEvent("same-id", [{ type: "text", text: "B" }]), other),
			undefined,
		);
		// A 仍能拿到
		const resA = await pi.emit("tool_result", toolResultEvent("same-id", [{ type: "text", text: "A" }]), ctx);
		assert.match(resA.content[1].text, /超过硬上限 21600s/);

		// 再记一条 pending，session_start 清掉本会话
		await pi.emit("tool_call", toolCallEvent("pending-A", { command: "echo A2" }), ctx);
		await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx);
		assert.equal(
			await pi.emit("tool_result", toolResultEvent("pending-A", [{ type: "text", text: "A2" }]), ctx),
			undefined,
		);

		// session_shutdown 同样清
		await pi.emit("tool_call", toolCallEvent("pending-B", { command: "echo B2" }), ctx);
		await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
		assert.equal(
			await pi.emit("tool_result", toolResultEvent("pending-B", [{ type: "text", text: "B2" }]), ctx),
			undefined,
		);
	} finally {
		box.cleanup();
	}
});

test("extension：不相关的 tool_result（未知 id / 非 bash 工具）保持 untouched", async () => {
	const box = makeSandbox();
	try {
		const { pi, ctx } = setup(box);
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

		assert.equal(await pi.emit("tool_result", toolResultEvent("unknown-id", [{ type: "text", text: "x" }]), ctx), undefined);

		await pi.emit("tool_call", toolCallEvent("call_x", { command: "echo hi", timeout: 999999 }), ctx);
		const nonBash = toolResultEvent("call_x", [{ type: "text", text: "other" }], { toolName: "read" });
		assert.equal(await pi.emit("tool_result", nonBash, ctx), undefined);
		// bash 的 pending 仍在，之后真正的 bash result 才拿到提示
		const bashResult = await pi.emit("tool_result", toolResultEvent("call_x", [{ type: "text", text: "bash" }]), ctx);
		assert.match(bashResult.content[1].text, /超过硬上限 21600s/);
	} finally {
		box.cleanup();
	}
});

test("extension：启动配置非法 ⇒ ui.notify warning + 审计 bash-timeout-invalid 一次（不刷屏）", async () => {
	const box = makeSandbox();
	try {
		box.setEnv({ PI_BASH_TIMEOUT_DEFAULT_SEC: "abc" });
		const { pi, ctx, notifications } = setup(box);
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		const auditsAfterStart = box.readAudit();
		assert.equal(auditsAfterStart.length, 1);
		assert.equal(auditsAfterStart[0].kind, "bash-timeout-invalid");
		assert.equal(auditsAfterStart[0].source, "config");
		assert.ok(Array.isArray(auditsAfterStart[0].issues));
		assert.equal(auditsAfterStart[0].issues[0].field, "PI_BASH_TIMEOUT_DEFAULT_SEC");
		const warnings = () => notifications.filter((note) => note.level === "warning");
		assert.equal(warnings().length, 1);
		assert.match(warnings()[0].message, /bash-timeout/);

		// 后续 tool_call（只多一次用户侧默认注入 info）/ 再次 session_start 不重复配置 warning/audit
		const event = toolCallEvent("call_cfg", { command: "echo hi" });
		await pi.emit("tool_call", event, ctx);
		assert.equal(event.input.timeout, 1800);
		assert.equal(notifications.filter((note) => note.level === "info").length, 1);
		await pi.emit("session_start", { type: "session_start", reason: "reload" }, ctx);
		assert.equal(warnings().length, 1);
		assert.equal(box.readAudit().length, 1);
	} finally {
		box.cleanup();
	}
});

test("extension：超时结果 ⇒ 追加恢复提示 + 审计 bash-timeout-timeout + notify warning；保留 details/structuredContent", async () => {
	const box = makeSandbox();
	try {
		const { pi, ctx, notifications } = setup(box);
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		await pi.emit("tool_call", toolCallEvent("call_t", { command: "sleep 30" }), ctx);
		const details = { truncation: null };
		const structuredContent = { output: "", exit_code: 124 };
		const result = await pi.emit(
			"tool_result",
			toolResultEvent("call_t", [{ type: "text", text: "Command timed out after 1800 seconds" }], {
				isError: true,
				details,
				structuredContent,
			}),
			ctx,
		);
		assert.ok(result);
		assert.equal(result.content.length, 2);
		assert.match(result.content[1].text, /不要盲目重跑/);
		assert.match(result.content[1].text, /auto_bg/);
		assert.deepEqual(result.details, details);
		assert.deepEqual(result.structuredContent, structuredContent);
		const auditLine = box.readAudit().find((line) => line.kind === "bash-timeout-timeout");
		assert.ok(auditLine);
		assert.equal(auditLine.effective, 1800);
		assert.equal(auditLine.via, "tool_call");
		assert.equal(auditLine.toolCallId, "call_t");
		assert.ok(notifications.some((n) => n.level === "warning" && /1800s 上限/.test(n.message)));
	} finally {
		box.cleanup();
	}
});

test("extension：PI_BASH_TIMEOUT_OFF=1 下非法 timeout 被删键（不让宿主抛 Invalid timeout），提示说明 off", async () => {
	const box = makeSandbox();
	try {
		box.setEnv({ PI_BASH_TIMEOUT_OFF: "1" });
		const { pi, ctx } = setup(box);
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		const event = toolCallEvent("call_off", { command: "echo hi", timeout: 0 });
		await pi.emit("tool_call", event, ctx);
		assert.equal("timeout" in event.input, false);
		const result = await pi.emit("tool_result", toolResultEvent("call_off", [{ type: "text", text: "ok" }]), ctx);
		assert.match(result.content[1].text, /PI_BASH_TIMEOUT_OFF=1/);
		const auditKinds = box.readAudit().map((line) => line.kind);
		assert.ok(auditKinds.includes("bash-timeout-invalid"));
	} finally {
		box.cleanup();
	}
});

test("extension：配置路径是目录 ⇒ session_start/tool_call 不抛错、回落默认 1800、warning + 审计一次", async () => {
	const box = makeSandbox();
	try {
		mkdirSync(join(box.agentDir, "bash-timeout.json"));
		const { pi, ctx, notifications } = setup(box);
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		assert.equal(notifications.length, 1);
		assert.equal(notifications[0].level, "warning");
		assert.match(notifications[0].message, /读取失败/);
		const audits = box.readAudit();
		assert.equal(audits.length, 1);
		assert.equal(audits[0].kind, "bash-timeout-invalid");
		assert.equal(audits[0].source, "config");
		assert.equal(audits[0].issues[0].source, "user");
		assert.match(audits[0].issues[0].message, /读取失败/);

		const event = toolCallEvent("call_dir_cfg", { command: "echo hi" });
		await pi.emit("tool_call", event, ctx);
		assert.equal(event.input.timeout, 1800);
		await pi.emit("session_start", { type: "session_start", reason: "reload" }, ctx);
		assert.equal(notifications.filter((note) => note.level === "warning").length, 1);
		assert.equal(box.readAudit().length, 1);
	} finally {
		box.cleanup();
	}
});

test("extension：user_bash 返回 operations，exec 真按 policy 注入默认 timeout（1s 集成）", async () => {
	const box = makeSandbox();
	try {
		box.setEnv({ PI_BASH_TIMEOUT_DEFAULT_SEC: "1" });
		const { pi, ctx } = setup(box);
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		const result = await pi.emit(
			"user_bash",
			{ type: "user_bash", command: "sleep 5", excludeFromContext: false, cwd: box.cwd },
			ctx,
		);
		assert.ok(result && typeof result.operations?.exec === "function");

		const chunks = [];
		const started = Date.now();
		const execResult = await result.operations.exec("sleep 5", box.cwd, {
			onData: (data) => chunks.push(String(data)),
		});
		const elapsed = Date.now() - started;
		assert.deepEqual(execResult, { exitCode: 124 });
		assert.ok(elapsed < 4000, `应在注入的 1s 超时附近结束（实得 ${elapsed}ms）`);
		assert.match(chunks.join(""), /\[bash-timeout\].*1s 上限终止/);
		const timeoutAudit = box.readAudit().find((line) => line.kind === "bash-timeout-timeout");
		assert.ok(timeoutAudit);
		assert.equal(timeoutAudit.via, "user_bash");
		assert.equal(timeoutAudit.effective, 1);
	} finally {
		box.cleanup();
	}
});

test("extension：user_bash 把 pi.getSettings().shellPath 传给 createLocalBashOperations（真实子进程验证）", async () => {
	const box = makeSandbox();
	try {
		const shellPath = join(box.root, "custom-shell.sh");
		writeFileSync(shellPath, '#!/bin/sh\necho CUSTOM_SHELL_MARKER\nexec /bin/sh "$@"\n');
		chmodSync(shellPath, 0o755);
		const pi = createFakePi({ settings: { shellPath } });
		registerExtension(pi);
		const ctx = createCtx({ sessionId: "sess-shell", cwd: box.cwd });
		const result = await pi.emit(
			"user_bash",
			{ type: "user_bash", command: "echo hi", excludeFromContext: false, cwd: box.cwd },
			ctx,
		);
		const chunks = [];
		const execResult = await result.operations.exec("echo hi", box.cwd, {
			onData: (data) => chunks.push(String(data)),
		});
		assert.equal(execResult.exitCode, 0);
		assert.match(chunks.join(""), /CUSTOM_SHELL_MARKER/);
		assert.match(chunks.join(""), /hi/);
	} finally {
		box.cleanup();
	}
});

test("extension：覆写 bash 继承 pi.getSettings().shellCommandPrefix", async () => {
	const box = makeSandbox();
	try {
		const pi = createFakePi({ settings: { shellCommandPrefix: "export PI_BT_PREFIX=prefix-ok; " } });
		registerExtension(pi);
		const ctx = createCtx({ sessionId: "sess-prefix", cwd: box.cwd });
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		assert.equal(pi.registeredTools.length, 1);
		const result = await pi.registeredTools[0].execute(
			"call-prefix",
			{ command: 'printf "%s" "$PI_BT_PREFIX"' },
			undefined,
			undefined,
			ctx,
		);
		const text = result.content.map((block) => block.text ?? "").join("");
		assert.match(text, /prefix-ok/, "shellCommandPrefix 必须被覆写定义继承并前置到命令");
	} finally {
		box.cleanup();
	}
});

test("extension：idle>0 ⇒ session_start 用完整 bash 定义覆写恰好一次；idle=0 与 OFF 不覆写", async () => {
	const box = makeSandbox();
	try {
		const enabled = createFakePi();
		registerExtension(enabled);
		const notifications = [];
		const statuses = [];
		const ctx = createCtx({ cwd: box.cwd, notifications, statuses });
		await enabled.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		await enabled.emit("session_start", { type: "session_start", reason: "reload" }, ctx);
		assert.equal(enabled.registeredTools.length, 1, "整个扩展实例只注册一次 bash 覆写");
		const registered = enabled.registeredTools[0];
		assert.equal(registered.name, "bash");
		assert.ok(registered.promptSnippet && /bash/i.test(registered.promptSnippet), "保留内置 promptSnippet");
		assert.ok(Array.isArray(registered.promptGuidelines) && registered.promptGuidelines.length > 0);
		assert.equal(registered.parameters?.type, "object");
		assert.ok(enabled.getActiveTools().includes("bash"));
		assert.equal(statuses.length, 0, "idle 看门狗不常驻状态栏");
		assert.equal(notifications.length, 0, "启用成功不额外 notify");
		assert.equal(box.readAudit().length, 0, "启用成功不额外审计");

		// idle=0：不覆写 bash、不报冲突
		box.setEnv({ PI_BASH_IDLE_TIMEOUT_SEC: "0" });
		const disabled = createFakePi();
		registerExtension(disabled);
		const disabledCtx = createCtx({ cwd: box.cwd });
		await disabled.emit("session_start", { type: "session_start", reason: "startup" }, disabledCtx);
		assert.equal(disabled.registeredTools.length, 0);
		assert.equal(disabled.getAllTools().find((tool) => tool.name === "bash").sourceInfo.path, "builtin:bash");
		assert.equal(disabledCtx.notifications.length, 0);
		assert.equal(box.readAudit().filter((line) => line.kind === "bash-idle-conflict").length, 0);

		// OFF=1：同样不覆写
		box.setEnv({ PI_BASH_IDLE_TIMEOUT_SEC: undefined, PI_BASH_TIMEOUT_OFF: "1" });
		const offPi = createFakePi();
		registerExtension(offPi);
		const offCtx = createCtx({ cwd: box.cwd });
		await offPi.emit("session_start", { type: "session_start", reason: "startup" }, offCtx);
		assert.equal(offPi.registeredTools.length, 0);
		assert.equal(offCtx.notifications.length, 0);

		// 热启用：先 idle=0 不注册，之后 env 改回正数再 session_start ⇒ 注册一次
		box.setEnv({ PI_BASH_TIMEOUT_OFF: "1", PI_BASH_IDLE_TIMEOUT_SEC: "0" });
		const hotPi = createFakePi();
		registerExtension(hotPi);
		const hotCtx = createCtx({ cwd: box.cwd });
		await hotPi.emit("session_start", { type: "session_start", reason: "startup" }, hotCtx);
		assert.equal(hotPi.registeredTools.length, 0);
		box.setEnv({ PI_BASH_TIMEOUT_OFF: undefined, PI_BASH_IDLE_TIMEOUT_SEC: "30" });
		await hotPi.emit("session_start", { type: "session_start", reason: "reload" }, hotCtx);
		assert.equal(hotPi.registeredTools.length, 1);
	} finally {
		box.cleanup();
	}
});

test("extension：bash 来源冲突 / 注册失败 / 无法确认 ⇒ warning + 审计 bash-idle-conflict（不常驻状态栏），不覆盖他人", async () => {
	const box = makeSandbox();
	try {
		// 已被别的扩展占用：预检即停手，不调用 registerTool
		const occupied = createFakePi({
			bashSource: { path: "test:other-extension", source: "local", scope: "user", origin: "package" },
		});
		registerExtension(occupied);
		const occupiedCtx = createCtx({ cwd: box.cwd });
		await occupied.emit("session_start", { type: "session_start", reason: "startup" }, occupiedCtx);
		assert.equal(occupied.registeredTools.length, 0, "不覆盖他人 bash 工具");
		assert.equal(occupied.getAllTools()[0].sourceInfo.path, "test:other-extension");
		assert.ok(occupiedCtx.notifications.some((note) => note.level === "warning" && /未生效/.test(note.message)));
		assert.equal(occupiedCtx.statuses.length, 0, "冲突只 warning+审计，不常驻状态栏");
		const conflictAudits = box.readAudit().filter((line) => line.kind === "bash-idle-conflict");
		assert.equal(conflictAudits.length, 1);
		assert.match(conflictAudits[0].reason, /已被其他扩展占用/);
		assert.equal(conflictAudits[0].bashPath, "test:other-extension");
		// 再次 session_start 不重复 notify/audit/status
		await occupied.emit("session_start", { type: "session_start", reason: "reload" }, occupiedCtx);
		assert.equal(occupiedCtx.notifications.length, 1);
		assert.equal(occupiedCtx.statuses.length, 0);
		assert.equal(box.readAudit().filter((line) => line.kind === "bash-idle-conflict").length, 1);

		// getAllTools 不可用 ⇒ 无法确认
		const blind = createFakePi({ omitGetAllTools: true });
		registerExtension(blind);
		const blindCtx = createCtx({ cwd: box.cwd });
		await blind.emit("session_start", { type: "session_start", reason: "startup" }, blindCtx);
		assert.equal(blind.registeredTools.length, 0);
		assert.ok(blindCtx.notifications.some((note) => /未生效/.test(note.message)));
		assert.ok(box.readAudit().some((line) => line.kind === "bash-idle-conflict" && /无法确认/.test(line.reason)));

		// 注册失败 ⇒ 不静默假装生效
		const failing = createFakePi({ registerToolThrows: true });
		registerExtension(failing);
		const failingCtx = createCtx({ cwd: box.cwd });
		await failing.emit("session_start", { type: "session_start", reason: "startup" }, failingCtx);
		assert.equal(failing.registeredTools.length, 1);
		assert.ok(failingCtx.notifications.some((note) => /注册 bash 覆写失败/.test(note.message)));
		assert.equal(failingCtx.statuses.length, 0);

		// 注册静默无效（post-check 仍 builtin）⇒ 报冲突
		const noop = createFakePi({ registerToolNoop: true });
		registerExtension(noop);
		const noopCtx = createCtx({ cwd: box.cwd });
		await noop.emit("session_start", { type: "session_start", reason: "startup" }, noopCtx);
		assert.ok(noopCtx.notifications.some((note) => /覆写后 bash 来源不是本扩展/.test(note.message)));
		assert.ok(box.readAudit().some((line) => line.kind === "bash-idle-conflict" && /覆写后/.test(line.reason)));
	} finally {
		box.cleanup();
	}
});

test("extension：tool_result 的 idle-kill 标记走 idle recovery note（不落入 timeout 分类），保留 details/structuredContent", async () => {
	const box = makeSandbox();
	try {
		const { pi, ctx, notifications } = setup(box);
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		await pi.emit("tool_call", toolCallEvent("call_idle", { command: "sleep 999" }), ctx);
		const details = { truncation: null };
		const structuredContent = { output: "", exit_code: 137 };
		const killText = "[pi-bash-timeout] idle-kill: 连续无输出达到 600s，已终止命令并清理进程组（exit 137）";
		const result = await pi.emit(
			"tool_result",
			toolResultEvent("call_idle", [{ type: "text", text: killText }], {
				isError: true,
				details,
				structuredContent,
			}),
			ctx,
		);
		assert.ok(result);
		assert.equal(result.content.length, 2);
		assert.deepEqual(result.content[0], { type: "text", text: killText });
		assert.match(result.content[1].text, /idle 看门狗/);
		assert.match(result.content[1].text, /137/);
		assert.doesNotMatch(result.content[1].text, /已按 1800s 上限终止/);
		assert.deepEqual(result.details, details);
		assert.deepEqual(result.structuredContent, structuredContent);
		assert.equal(box.readAudit().filter((line) => line.kind === "bash-timeout-timeout").length, 0);
		assert.equal(notifications.some((note) => /超过 1800s 上限/.test(note.message)), false);
	} finally {
		box.cleanup();
	}
});

test("extension：user_bash 单 handler 接线 idle 看门狗（idle=1s 杀静默 sleep ⇒ 137 非 124）+ 审计/通知一次", async () => {
	const box = makeSandbox();
	try {
		box.setEnv({ PI_BASH_IDLE_TIMEOUT_SEC: "1", PI_BASH_WARN_BEFORE_SEC: "0", PI_BASH_TIMEOUT_DEFAULT_SEC: "30" });
		const { pi, ctx, notifications } = setup(box);
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		const result = await pi.emit(
			"user_bash",
			{ type: "user_bash", command: "sleep 5", excludeFromContext: false, cwd: box.cwd },
			ctx,
		);
		assert.ok(result && typeof result.operations?.exec === "function");
		const chunks = [];
		const started = Date.now();
		const execResult = await result.operations.exec("sleep 5", box.cwd, {
			onData: (data) => chunks.push(String(data)),
		});
		const elapsed = Date.now() - started;
		assert.deepEqual(execResult, { exitCode: 137 });
		assert.ok(elapsed < 4000, `应在 1s idle 附近结束（实得 ${elapsed}ms）`);
		assert.match(chunks.join(""), /\[pi-bash-timeout\] idle-kill/);
		assert.doesNotMatch(chunks.join(""), /1s 上限终止/);
		const audits = box.readAudit();
		assert.equal(audits.filter((line) => line.kind === "bash-timeout-timeout").length, 0);
		const killAudit = audits.find((line) => line.kind === "bash-idle-kill");
		assert.ok(killAudit);
		assert.equal(killAudit.via, "user_bash");
		assert.equal(killAudit.exitCode, 137);
		assert.equal(killAudit.idleSec, 1);
		assert.ok(notifications.some((note) => note.level === "warning" && /idle 看门狗终止/.test(note.message)));
	} finally {
		box.cleanup();
	}
});
