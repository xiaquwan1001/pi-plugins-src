// pi-sudo-gate 安全自测（纯 Node 核心，不启宿主）。
// 覆盖：允许→两步成功后执行；拒绝/取消→不执行；超时→不执行；密码不落日志/不落盘/不进 argv；
// 非 TLS 非本机→403 拒绝；无 Unix socket；输出按密码擦除。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_CONFIRM_TIMEOUT_MS,
  DEFAULT_INPUT_TIMEOUT_MS,
  SUDO_GATE_API_VERSION,
  SudoGateError,
  approveSudo,
  assertSecureTransport,
  createSudoGate,
  isSecureTransport,
  runSudo,
  scrubSecret,
} from "../index.mjs";

const SECRET = "S3cr3t-P@ssw0rd-哨兵";

function fakeUi({ confirm = true, input = SECRET, calls = [], capabilities = { input: { masked: true, sensitive: true } } } = {}) {
	return {
		calls,
		...(capabilities ? { capabilities } : {}),
		async confirm(title, message, opts) {
			calls.push({ method: "confirm", title, message, opts });
			return typeof confirm === "function" ? confirm() : confirm;
		},
		async input(title, placeholder, opts) {
			calls.push({ method: "input", title, placeholder, opts });
			return typeof input === "function" ? input() : input;
		},
	};
}

test("版本/常量与纯 Node 导入；没有 socket/fs 写盘 API 被核心使用", () => {
	assert.equal(SUDO_GATE_API_VERSION, 1);
	assert.equal(DEFAULT_CONFIRM_TIMEOUT_MS, 300000);
	assert.equal(DEFAULT_INPUT_TIMEOUT_MS, 300000);
});

test("允许：confirm→input 两步成功后执行；密码只进 stdin 不进 argv；输出按密码擦除", async () => {
	const ui = fakeUi();
	const calls = [];
	const res = await runSudo({
		ui,
		command: "whoami",
		args: ["--version"],
		reason: "检查权限",
		transport: { local: true },
		execImpl: async ({ command, args, password, timeoutMs }) => {
			calls.push({ command, args, password, timeoutMs });
			return { code: 0, stdout: `out ${password}`, stderr: `err ${password}`, signal: null, timedOut: false };
		},
	});
	assert.equal(res.ok, true);
	assert.equal(res.executed, true);
	assert.equal(res.code, 0);
	assert.deepEqual(res.steps, ["confirm", "input"]);
	assert.equal(ui.calls.length, 2);
	assert.equal(ui.calls[0].method, "confirm");
	assert.ok(ui.calls[0].message.includes(JSON.stringify(["whoami", "--version"])));
	assert.equal(ui.calls[1].method, "input");
	assert.equal(ui.calls[1].opts.masked, true, "宿主确认能力后透传 masked 标记");
	assert.equal(ui.calls[1].opts.sensitive, true, "宿主确认能力后透传 sensitive 标记");
	assert.equal(calls.length, 1);
	assert.equal(calls[0].command, "whoami");
	assert.deepEqual(calls[0].args, ["--version"]);
	assert.equal(calls[0].password, SECRET, "密码经内存传给执行器 stdin 口径");
	assert.equal(calls[0].args.includes(SECRET), false, "argv 不含密码");
	assert.equal(res.stdout, "out [redacted]", "stdout 密码被擦除");
	assert.equal(res.stderr, "err [redacted]", "stderr 密码被擦除");
	assert.equal(JSON.stringify(res).includes(SECRET), false, "结果对象不含明文密码");
});

test("拒绝 confirm=false：不弹 input、不执行、错误不含密码", async () => {
	const ui = fakeUi({ confirm: false });
	let executed = 0;
	await assert.rejects(
		() =>
			runSudo({
				ui,
				command: "id",
				transport: { local: true },
				execImpl: async () => {
					executed += 1;
				},
			}),
		(err) => err instanceof SudoGateError && err.code === "denied" && err.status === 403,
	);
	assert.equal(ui.calls.length, 1, "只调了 confirm");
	assert.equal(executed, 0, "拒绝不执行命令");
});

test("取消/空密码：不执行命令（fail-closed）", async () => {
	for (const value of [undefined, null, ""]) {
		const ui = fakeUi({ input: () => value });
		let executed = 0;
		await assert.rejects(
			() =>
				runSudo({
					ui,
					command: "id",
					transport: { local: true },
					execImpl: async () => {
						executed += 1;
					},
				}),
			(err) => err.code === "password_cancelled",
		);
		assert.equal(executed, 0);
	}
});

test("超时：confirm 超时不执行；input 超时不执行；执行超时抛 exec_timeout", async () => {
	let executed = 0;
	const uiConfirmHang = {
		capabilities: { masked: true, sensitive: true },
		async confirm() {
			return await new Promise(() => {});
		},
		async input() {
			return SECRET;
		},
	};
	await assert.rejects(
		() =>
			runSudo({
				ui: uiConfirmHang,
				command: "id",
				transport: { local: true },
				confirmTimeoutMs: 20,
				execImpl: async () => {
					executed += 1;
				},
			}),
		(err) => err.code === "confirm_timeout" && err.status === 408,
	);
	assert.equal(executed, 0);

	const uiInputHang = {
		capabilities: { masked: true, sensitive: true },
		async confirm() {
			return true;
		},
		async input() {
			return await new Promise(() => {});
		},
	};
	await assert.rejects(
		() =>
			runSudo({
				ui: uiInputHang,
				command: "id",
				transport: { local: true },
				inputTimeoutMs: 20,
				execImpl: async () => {
					executed += 1;
				},
			}),
		(err) => err.code === "input_timeout" && err.status === 408,
	);
	assert.equal(executed, 0);

	await assert.rejects(
		() =>
			runSudo({
				ui: fakeUi(),
				command: "id",
				transport: { local: true },
				execImpl: async () => ({ code: null, signal: "SIGKILL", stdout: "", stderr: "", timedOut: true }),
			}),
		(err) => err.code === "exec_timeout" && err.status === 408,
	);
});

test("密码不落日志/不落盘/不出现在错误信息：console 无输出、无文件写入、JSON 无哨兵", async () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sudo-gate-"));
	const saved = { log: console.log, error: console.error, warn: console.warn };
	const logged = [];
	console.log = (...a) => logged.push(["log", ...a]);
	console.error = (...a) => logged.push(["error", ...a]);
	console.warn = (...a) => logged.push(["warn", ...a]);
	try {
		const ui = fakeUi();
		const res = await approveSudo({ ui, command: "true", transport: { tls: true } });
		assert.equal(res.password, SECRET);
		assert.equal(JSON.stringify(res).includes(SECRET), true, "approve 仅在内存对象里回执密码（调用方负责不落盘）");

		const out = await runSudo({
			ui: fakeUi(),
			command: "true",
			transport: { tls: true },
			execImpl: async () => ({ code: 0, stdout: SECRET, stderr: SECRET, signal: null, timedOut: false }),
		});
		assert.equal(JSON.stringify(out).includes(SECRET), false);
		// 执行器抛错也不得把密码带进错误消息
		await assert.rejects(
			() =>
				runSudo({
					ui: fakeUi(),
					command: "true",
					transport: { tls: true },
					execImpl: async () => {
						throw new Error(`boom ${SECRET}`);
					},
				}),
			(err) => {
				assert.equal(String(err.message).includes(SECRET), false);
				return err.code === "exec_failed";
			},
		);
		assert.equal(logged.length, 0, "核心不写任何日志");
		assert.deepEqual(fs.readdirSync(tmp), [], "没有落盘文件");
		assert.equal(scrubSecret(`a${SECRET}b`, SECRET), "a[redacted]b");
	} finally {
		console.log = saved.log;
		console.error = saved.error;
		console.warn = saved.warn;
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("传输门：非 TLS 非本机 ⇒ 403 insecure_transport，且 UI 都不弹", async () => {
	const cases = [
		{ transport: { tls: false, local: false }, allowed: false },
		{ transport: { url: "http://remote.example.test:6768" }, allowed: false },
		{ transport: { url: "http://127.0.0.1:6768" }, allowed: true },
		{ transport: { url: "http://localhost:6768" }, allowed: true },
		{ transport: { url: "https://remote.example.test" }, allowed: true },
		{ transport: { env: {} }, allowed: false },
	];
	for (const c of cases) {
		assert.equal(isSecureTransport(c.transport).allowed, c.allowed, JSON.stringify(c.transport));
		if (!c.allowed) {
			assert.throws(() => assertSecureTransport(c.transport), (err) => err.status === 403 && err.code === "insecure_transport");
			const ui = fakeUi();
			await assert.rejects(
				() => runSudo({ ui, command: "id", transport: c.transport, execImpl: async () => assert.fail("不得执行") }),
				(err) => err.code === "insecure_transport" && err.status === 403,
			);
			assert.equal(ui.calls.length, 0, "传输门拒绝时连 UI 都不弹");
		}
	}
});

test("传输门：显式 host/origin/url 生效，环境变量不是传输证明", async () => {
	const cases = [
		// 显式 host（scheme-less 按主机名判本机）
		[{ host: "localhost" }, true, "local"],
		[{ host: "localhost:6768" }, true, "local"],
		[{ host: "127.0.0.1" }, true, "local"],
		[{ host: "[::1]:6768" }, true, "local"],
		[{ host: "remote.example.test" }, false, "insecure_remote"],
		[{ host: "https://remote.example.test" }, true, "tls"],
		// 显式 origin
		[{ origin: "https://remote.example.test:6768" }, true, "tls"],
		[{ origin: "http://localhost:6768" }, true, "local"],
		[{ origin: "http://127.0.0.1:6768" }, true, "local"],
		[{ origin: "http://remote.example.test:6768" }, false, "insecure_remote"],
		// 显式 url 与优先级：url > origin > host
		[{ url: "https://remote.example.test" }, true, "tls"],
		[{ url: "http://localhost:6768", origin: "https://remote.example.test" }, true, "local"],
		[{ origin: "https://remote.example.test", host: "localhost" }, true, "tls"],
		// 显式优先于环境变量（不能因旧 env 放行远端，也不能因旧 env 拒绝本机）
		[{ host: "localhost", env: { PI_HUB_URL: "http://remote.example.test" } }, true, "local"],
		[{ origin: "http://remote.example.test", env: { PI_HUB_URL: "https://remote.example.test" } }, false, "insecure_remote"],
		[{ host: "localhost", env: { PI_HUB_URL: "https://remote.example.test" } }, true, "local"],
		// 只有旧环境变量，必须拒绝
		[{ env: { PI_HUB_URL: "https://remote.example.test" } }, false, "unknown_transport"],
		[{ env: { PI_HUB_URL: "http://localhost:6768" } }, false, "unknown_transport"],
		[{ env: { PI_HUB_URL: "  http://127.0.0.1:6768  " } }, false, "unknown_transport"],
		[{ env: { PI_HUB_URL: "http://remote.example.test" } }, false, "unknown_transport"],
		// 什么都没有 / 坏 URL / 非 http(s) ⇒ fail-closed
		[{}, false, "unknown_transport"],
		[{ env: {} }, false, "unknown_transport"],
		[{ origin: "not a url" }, false, "invalid_url"],
		[{ url: "ftp://remote.example.test/x" }, false, "insecure_remote"],
		[{ url: "not a url" }, false, "invalid_url"],
	];
	for (const [transport, allowed, reason] of cases) {
		const verdict = isSecureTransport(transport);
		assert.equal(verdict.allowed, allowed, JSON.stringify(transport));
		assert.equal(verdict.reason, reason, JSON.stringify(transport));
		if (!allowed) {
			const ui = fakeUi();
			await assert.rejects(
				() => runSudo({ ui, command: "id", transport, execImpl: async () => assert.fail("不得执行") }),
				(err) => err.code === "insecure_transport" && err.status === 403,
				JSON.stringify(transport),
			);
			assert.equal(ui.calls.length, 0, "拒绝时连 UI 都不弹");
		}
	}
});

test("传输门：显式本机 host 放行审批与执行（无 PI_HUB_URL 的非 hub 场景）", async () => {
	const ui = fakeUi();
	const calls = [];
	const res = await runSudo({
		ui,
		command: "whoami",
		transport: { host: "127.0.0.1:6768", env: {} },
		execImpl: async ({ command, password }) => {
			calls.push({ command, password });
			return { code: 0, stdout: "ok", stderr: "", signal: null, timedOut: false };
		},
	});
	assert.equal(res.ok, true);
	assert.equal(res.executed, true);
	assert.equal(calls[0].command, "whoami");
	assert.equal(calls[0].password, SECRET);
	assert.equal(JSON.stringify(res).includes(SECRET), false, "结果不含明文密码");
});

test("createSudoGate 工厂与无 UI fail-closed", async () => {
	const gate = createSudoGate({ transport: { local: true } });
	await assert.rejects(() => gate.approve({ ui: undefined, command: "id" }), (err) => err.code === "ui_unavailable");
	let called = 0;
	const out = await gate.run({
		ui: fakeUi(),
		command: "echo",
		execImpl: async ({ command }) => {
			called += 1;
			assert.equal(command, "echo");
			return { code: 0, stdout: "ok", stderr: "", signal: null, timedOut: false };
		},
	});
	assert.equal(called, 1);
	assert.equal(out.stdout, "ok");
});

test("A3 无能力确认：宿主未声明 masked+sensitive 时不弹 UI、不取密码（fail-closed）", async () => {
	for (const bad of [
		undefined,
		{},
		{ input: { masked: true } },
		{ input: { sensitive: true } },
		{ input: { masked: false, sensitive: true } },
		{ extensionUI: { input: { masked: "true", sensitive: true } } },
	]) {
		const ui = fakeUi({ capabilities: bad === undefined ? null : bad });
		let executed = 0;
		await assert.rejects(
			() =>
				runSudo({
					ui,
					command: "id",
					transport: { local: true },
					execImpl: async () => {
						executed += 1;
					},
				}),
			(err) => err instanceof SudoGateError && err.code === "sensitive_input_unsupported" && err.status === 403,
			JSON.stringify(bad),
		);
		assert.equal(ui.calls.length, 0, `无能力确认时连 confirm/input 都不弹：${JSON.stringify(bad)}`);
		assert.equal(executed, 0);
	}
});

test("确认期间撤销敏感输入能力，不使用旧快照弹出密码框", async () => {
	const ui = fakeUi({ confirm: () => { ui.capabilities = {}; return true; } });
	await assert.rejects(
		approveSudo({ ui, uiCapabilities: ui.capabilities, command: "id", transport: { local: true } }),
		err => err.code === "sensitive_input_unsupported",
	);
	assert.deepEqual(ui.calls.map(c => c.method), ["confirm"]);
});

test("A3 能力确认：显式 extensionUI.input 声明支持时 masked/sensitive 贯穿投影", async () => {
	const ui = fakeUi({ capabilities: null });
	const out = await runSudo({
		ui,
		uiCapabilities: { extensionUI: { input: { masked: true, sensitive: true } } },
		command: "whoami",
		transport: { local: true },
		execImpl: async () => ({ code: 0, stdout: "ok", stderr: "", signal: null, timedOut: false }),
	});
	assert.equal(out.ok, true);
	assert.equal(ui.calls.length, 2);
	assert.deepEqual(
		{ masked: ui.calls[1].opts.masked, sensitive: ui.calls[1].opts.sensitive },
		{ masked: true, sensitive: true },
		"支持能力时两个字段都必须贯穿到 ui.input",
	);
});

test("源码不含 Unix socket / 日志审计写盘（替代 hub bridge 的静态阴性控制）", () => {
	const src = fs.readFileSync(new URL("../src/gate.mjs", import.meta.url), "utf8");
	assert.equal(/node:net|createServer|socketPath|listen\(/.test(src), false, "不建 Unix socket");
	assert.equal(/writeFileSync|appendFileSync|audit\.log/.test(src), false, "核心不写盘/不写审计");
	assert.equal(/console\.(log|error|warn)/.test(src), false, "核心不写日志");
});
