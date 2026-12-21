// user_bash operations 包装：timeout 兜底/信号合并/超时转正常结果 + 审计回传（假 base 单测）。
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { defaultConfig } from "../src/config.ts";
import { createUserBashOperations, resolveShellPath } from "../src/userbash.ts";

function fakeBase(handler) {
	const calls = [];
	return {
		calls,
		async exec(command, cwd, options) {
			calls.push({ command, cwd, options });
			return handler(command, cwd, options);
		},
	};
}

function auditCollector() {
	const events = [];
	return { events, onAudit: (event) => events.push(event) };
}

test("user_bash：resolveShellPath 取 settings.shellPath，缺省/非字符串/空值回落 undefined，~ 展开", () => {
	assert.equal(resolveShellPath(undefined), undefined);
	assert.equal(resolveShellPath({}), undefined);
	assert.equal(resolveShellPath({ shellPath: "" }), undefined);
	assert.equal(resolveShellPath({ shellPath: 42 }), undefined);
	assert.equal(resolveShellPath({ shellPath: "/bin/zsh" }), "/bin/zsh");
	assert.equal(resolveShellPath({ shellPath: "~" }), homedir());
	assert.equal(resolveShellPath({ shellPath: "~/bin/zsh" }), join(homedir(), "bin/zsh"));
});

test("user_bash：未传 timeout ⇒ 注入默认 1800s，外层 signal 合并进内层 AbortController", async () => {
	let innerSignal;
	const base = fakeBase(async (_command, _cwd, options) => {
		innerSignal = options.signal;
		await new Promise((resolve) => {
			options.signal.addEventListener("abort", resolve, { once: true });
		});
		throw new Error("aborted");
	});
	const collector = auditCollector();
	const ops = createUserBashOperations({
		base,
		env: {},
		resolveConfig: () => defaultConfig(),
		onAudit: collector.onAudit,
	});
	const outer = new AbortController();
	const promise = ops.exec("echo hi", "/tmp", { onData: () => {}, signal: outer.signal });
	await new Promise((resolve) => setTimeout(resolve, 1));
	assert.equal(base.calls.length, 1);
	assert.equal(base.calls[0].options.timeout, 1800);
	assert.ok(innerSignal instanceof AbortSignal);
	assert.equal(innerSignal.aborted, false);
	outer.abort();
	assert.equal(innerSignal.aborted, true, "外层 signal abort 必须传到内层");
	await assert.rejects(promise, /aborted/);
	assert.deepEqual(collector.events, []);
});

test("user_bash：显式 timeout 保留、超 MAX 被 cap、哨兵给 long、off 不传 timeout", async () => {
	const cases = [
		{ config: defaultConfig(), timeout: 300, expected: 300 },
		{ config: defaultConfig(), timeout: 999999, expected: 21600 },
		{ config: defaultConfig(), timeout: undefined, command: "#pi:long\nsleep 1", expected: 14400 },
		{ config: { ...defaultConfig(), off: true }, timeout: undefined, expected: undefined },
	];
	for (const item of cases) {
		const base = fakeBase(async () => ({ exitCode: 0 }));
		const collector = auditCollector();
		const ops = createUserBashOperations({
			base,
			env: {},
			resolveConfig: () => item.config,
			onAudit: collector.onAudit,
		});
		await ops.exec(item.command ?? "echo hi", "/tmp", {
			onData: () => {},
			...(item.timeout !== undefined ? { timeout: item.timeout } : {}),
		});
		assert.equal(base.calls[0].options.timeout, item.expected);
	}
});

test("user_bash：底层抛 timeout:<N> ⇒ 写可见说明 + 返回 exitCode 124 + 审计 bash-timeout-timeout", async () => {
	const chunks = [];
	const base = fakeBase(async () => {
		throw new Error("timeout:1800");
	});
	const collector = auditCollector();
	const ops = createUserBashOperations({
		base,
		env: {},
		resolveConfig: () => defaultConfig(),
		onAudit: collector.onAudit,
	});
	const result = await ops.exec("sleep 30", "/tmp", {
		onData: (data) => chunks.push(String(data)),
	});
	assert.deepEqual(result, { exitCode: 124 });
	const emitted = chunks.join("");
	assert.match(emitted, /\[bash-timeout\]/);
	assert.match(emitted, /1800s 上限终止/);
	assert.ok(collector.events.some((event) => event.kind === "bash-timeout-timeout" && event.via === "user_bash"));
});

test("user_bash：外层 abort 原样抛 aborted（不吞成 124）；abort 后底层 timeout 也不吞", async () => {
	const base = fakeBase(async (_command, _cwd, options) => {
		await new Promise((resolve) => setTimeout(resolve, 5));
		if (options.signal?.aborted) throw new Error("aborted");
		return { exitCode: 0 };
	});
	const ops = createUserBashOperations({
		base,
		env: {},
		resolveConfig: () => defaultConfig(),
		onAudit: () => {},
	});
	const outer = new AbortController();
	const promise = ops.exec("sleep 30", "/tmp", { onData: () => {}, signal: outer.signal });
	outer.abort();
	await assert.rejects(promise, /aborted/);

	const lateBase = fakeBase(async () => {
		throw new Error("timeout:1800");
	});
	const opsLate = createUserBashOperations({
		base: lateBase,
		env: {},
		resolveConfig: () => defaultConfig(),
		onAudit: () => {},
	});
	const aborted = new AbortController();
	aborted.abort();
	await assert.rejects(opsLate.exec("sleep 30", "/tmp", { onData: () => {}, signal: aborted.signal }), /timeout:1800/);
});

test("user_bash：policy 审计（cap/long/invalid）带 via=user_bash 回传", async () => {
	const base = fakeBase(async () => ({ exitCode: 0 }));
	const collector = auditCollector();
	const ops = createUserBashOperations({
		base,
		env: {},
		resolveConfig: () => defaultConfig(),
		onAudit: collector.onAudit,
	});
	await ops.exec("echo hi", "/tmp", { onData: () => {}, timeout: 999999 });
	await ops.exec("#pi:long\necho hi", "/tmp", { onData: () => {} });
	await ops.exec("echo hi", "/tmp", { onData: () => {}, timeout: 0 });
	const kinds = collector.events.map((event) => event.kind);
	assert.deepEqual(kinds, ["bash-timeout-cap", "bash-timeout-long", "bash-timeout-invalid"]);
	assert.ok(collector.events.every((event) => event.via === "user_bash"));
});
