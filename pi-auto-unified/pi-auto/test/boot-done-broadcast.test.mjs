// 开机会话「干完播报」（`auto_switch off` → 微信通道）：正面 + 阴性控制 + 幂等 + 失败不改 off 语义。
//
// 发送口用假 CLI 脚本（`PI_AUTO_WECHAT_CLI`），PATH 与 HOME 同样指向临时目录。
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach } from "node:test";

import { getAutoControl } from "pi-auto-core";
import { createHost, waitFor } from "./helpers.mjs";

/** 假网关 CLI：把 argv 与正文分别落盘，按 exitCode 决定退出码。
 *
 * **写盘顺序要紧**：正文先写、调用日志后写。用例是靠「调用日志里出现 1 条」判断子进程已经跑完的，
 * 反过来的顺序（日志先、正文后）会在两者之间留一个窗口 —— 断言读到日志就去读正文会 ENOENT。
 * 2026-12-14 公开镜像 CI 上真踩到过（attempt 1 红 `ENOENT … gw-text.txt`，rerun 就绿）：
 * 本地空闲机窗口几乎撞不上，CI 负载下就会。 */
function fakeCli(dir, exitCode = 0) {
	const file = join(dir, `gw-${exitCode}.sh`);
	writeFileSync(
		file,
		`#!/bin/sh\nprintf '%s' "$3" > "$FAKE_GW_TEXT"\nprintf '%s %s %s\\n' "$1" "$2" "$4" >> "$FAKE_GW_LOG"\nexit ${exitCode}\n`,
		{ mode: 0o755 },
	);
	chmodSync(file, 0o755);
	return file;
}

const originalEnv = { HOME: process.env.HOME, PATH: process.env.PATH };
afterEach(() => {
	for (const [key, value] of Object.entries(originalEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

function useFakeGateway(dir, exitCode = 0) {
	// 即使覆盖变量的优先级回归，也不允许从测试机 PATH 或 ~/.local/bin 找到真实网关。
	process.env.HOME = dir;
	process.env.PATH = dir;
	const log = join(dir, "gw-calls.log");
	const text = join(dir, "gw-text.txt");
	process.env.PI_AUTO_WECHAT_CLI = fakeCli(dir, exitCode);
	process.env.FAKE_GW_LOG = log;
	process.env.FAKE_GW_TEXT = text;
	return { log, text, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []) };
}

function auditLines(host) {
	return host
		.audit()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

test("假网关 CLI 先写正文后写调用日志（日志出现 ⇒ 正文已落盘，断言不会撞 ENOENT）", () => {
	const d = mkdtempSync(join(tmpdir(), "pi-auto-gworder-"));
	try {
		const src = readFileSync(fakeCli(d), "utf8");
		const textAt = src.indexOf("$FAKE_GW_TEXT");
		const logAt = src.indexOf("$FAKE_GW_LOG");
		assert.ok(textAt > -1 && logAt > -1, "脚本里两个落盘点都得在");
		// 阴性控制：把顺序反过来（日志先写）就必红 —— 这正是 2026-12-14 CI 上 ENOENT 的形状。
		assert.ok(textAt < logAt, `正文必须先落盘（textAt=${textAt} 应 < logAt=${logAt}），否则日志出现时正文还不存在`);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("正面：PI_BOOT=1 通用开关位同样播报一次", async () => {
	const host = createHost({ cwd: "/tmp/proj-boot-generic", sessionId: "sess-boot-generic", on: true });
	process.env.PI_BOOT = "1";
	const gw = useFakeGateway(host.dir);
	try {
		await host.boot({ reason: "startup" });
		const result = await host.callTool("auto_switch", { action: "off", note: "通用开关位收工" });
		assert.ok(!result.isError, "off 必须成功");
		assert.ok(await waitFor(() => gw.calls().length === 1), `假网关应被叫一次，实际 ${JSON.stringify(gw.calls())}`);
		assert.ok(await waitFor(() => auditLines(host).some((l) => l.kind === "boot-done-broadcast")));
		assert.match(readFileSync(gw.text, "utf8"), /note: 通用开关位收工/);
	} finally {
		host.cleanup();
	}
});

test("正面：boot 会话 off 播报一次（假 CLI 起真子进程，正文/参数可核）", async () => {
	const host = createHost({ cwd: "/tmp/proj-boot", sessionId: "sess-boot-1", on: true });
	process.env.PI_HUB_BOOT = "1";
	const gw = useFakeGateway(host.dir);
	try {
		await host.boot({ reason: "startup" });
		const result = await host.callTool("auto_switch", { action: "off", note: "批次做完", next: "接着看 §7" });
		assert.ok(!result.isError, "off 必须成功");
		assert.ok(await waitFor(() => gw.calls().length === 1), `假网关应被叫一次，实际 ${JSON.stringify(gw.calls())}`);

		const [call] = gw.calls();
		assert.equal(call, "send boot-proj-boot --priority=now", "参数：slug + priority=now（正文单独落盘）");
		// 双保险：日志出现 ≠ 正文已落盘（假 CLI 的历史版本是先写日志）；等正文存在再读，避免 CI 上 ENOENT。
		await waitFor(() => existsSync(gw.text));
		assert.match(readFileSync(gw.text, "utf8"), /^【完成】proj-boot · \d\d:\d\d · 用时 \d+m\nnote: 批次做完\nnext: 接着看 §7\nsession sess-boo$/);
		assert.ok(
			await waitFor(() => auditLines(host).some((l) => l.kind === "boot-done-broadcast" && l.slug === "boot-proj-boot")),
			`审计缺 boot-done-broadcast：${host.audit()}`,
		);
	} finally {
		host.cleanup();
	}
});

test("命令 /auto off 无摘要也播报；同一会话 reload 换实例后工具 off 不重发", async () => {
	const opts = { cwd: "/tmp/proj-reload", sessionId: "sess-boot-reload" };
	let host = createHost(opts);
	process.env.PI_BOOT = "1";
	const gw = useFakeGateway(host.dir);
	try {
		await host.boot({ reason: "startup" });
		await host.commands.auto.handler("off", host.ctx);
		assert.equal(host.state().keepAlive, false);
		assert.ok(await waitFor(() => auditLines(host).some((l) => l.kind === "boot-done-broadcast")));
		assert.match(readFileSync(gw.text, "utf8"), /^【完成】proj-reload · \d\d:\d\d（无摘要）$/);
		await host.shutdown("reload");
		host = createHost({ ...opts, dir: host.dir });
		process.env.PI_BOOT = "1";
		useFakeGateway(host.dir);
		await host.boot({ reason: "reload" });
		const result = await host.callTool("auto_switch", { action: "off", note: "重载后" });
		assert.equal(result.details.state.keepAlive, false);
		assert.deepEqual(auditLines(host).filter((l) => l.kind.startsWith("boot-done-broadcast")).map((l) => l.reason ?? "sent"), ["sent", "already-sent"]);
		assert.deepEqual(gw.calls(), ["send boot-proj-reload --priority=now"]);
	} finally {
		host.cleanup();
	}
});

test("阴性控制：开机会话 on、status、交接拒收内部清开关、普通退出均不提交播报", async () => {
	const host = createHost({ on: false, isIdle: () => false });
	process.env.PI_BOOT = "1";
	const gw = useFakeGateway(host.dir);
	try {
		await host.boot({ reason: "startup" });
		for (const action of ["on", "status"]) {
			await host.callTool("auto_switch", { action });
			await host.commands.auto.handler(action, host.ctx);
		}
		assert.equal(getAutoControl().clearKeepAlive(host.ctx, "handoff-refused"), true);
		assert.equal(host.state().keepAlive, false);
		await host.shutdown("quit");
		assert.equal(existsSync(join(host.dir, "state", "auto", "boot-done")), false);
		assert.doesNotMatch(host.audit(), /boot-done-broadcast/);
		assert.deepEqual(gw.calls(), []);
	} finally {
		host.cleanup();
	}
});

test("阴性控制：非 boot 会话 off 不播报（假网关一次都不许被叫）", async () => {
	const host = createHost({ cwd: "/tmp/proj-interactive", sessionId: "sess-manual", on: true });
	delete process.env.PI_HUB_BOOT;
	const gw = useFakeGateway(host.dir);
	try {
		await host.boot({ reason: "startup" });
		const result = await host.callTool("auto_switch", { action: "off", note: "顺手收个工" });
		assert.ok(!result.isError);
		// 给异步播报留出时间：真发了就一定看得见
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.deepEqual(gw.calls(), [], "非 boot 会话不许发");
		const skips = auditLines(host).filter((l) => l.kind === "boot-done-broadcast skip");
		assert.ok(skips.some((l) => l.reason === "not-boot"), `审计缺 not-boot：${host.audit()}`);
	} finally {
		host.cleanup();
	}
});

test("幂等：连调两次 off 只播报一次（第二次 skip already-sent）", async () => {
	const host = createHost({ cwd: "/tmp/proj-boot2", sessionId: "sess-boot-2", on: true });
	process.env.PI_HUB_BOOT = "1";
	const gw = useFakeGateway(host.dir);
	try {
		await host.boot({ reason: "startup" });
		await host.callTool("auto_switch", { action: "off", note: "第一遍" });
		assert.ok(await waitFor(() => gw.calls().length === 1));
		const again = await host.callTool("auto_switch", { action: "off", note: "第二遍" });
		assert.ok(!again.isError, "重复 off 仍要成功");
		assert.ok(await waitFor(() => auditLines(host).some((l) => l.kind === "boot-done-broadcast skip" && l.reason === "already-sent")));
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.equal(gw.calls().length, 1, "同一会话只能播报一条");
		assert.equal(readdirSync(join(host.dir, "state", "auto", "boot-done")).length, 1, "认领文件只留一份");
	} finally {
		host.cleanup();
	}
});

for (const failure of ["missing", "timeout", "nonzero"]) {
	test(`假 CLI ${failure}：off 不等发送、失败释放认领，下一次 off 重试成功`, async (t) => {
		const host = createHost({ cwd: "/tmp/proj-fail", sessionId: "sess-boot-fail" });
		process.env.PI_HUB_BOOT = "1";
		const gw = useFakeGateway(host.dir, 3);
		try {
			await host.boot({ reason: "startup" });
			if (failure === "missing") process.env.PI_AUTO_WECHAT_CLI = join(host.dir, "missing");
			if (failure === "timeout") {
				// exec 不留下孙进程。只推进测试时钟，不实际等待 15 s。
				writeFileSync(process.env.PI_AUTO_WECHAT_CLI, "#!/bin/sh\nexec /bin/sleep 20\n");
				t.mock.timers.enable({ apis: ["setTimeout"] });
			}
			const result = await host.callTool("auto_switch", { action: "off", note: "网关坏了也得收工" });
			assert.ok(!result.isError);
			assert.equal(host.state().keepAlive, false);
			const markers = () => readdirSync(join(host.dir, "state", "auto", "boot-done"));
			if (failure === "timeout") {
				assert.equal(markers().length, 1, "off 返回时仍在发送");
				t.mock.timers.tick(15_000);
				t.mock.timers.reset();
			}
			const skip = () => auditLines(host).find((l) => l.kind === "boot-done-broadcast skip");
			assert.ok(await waitFor(skip), host.audit());
			assert.equal(skip().reason, failure === "missing" ? "no-gateway" : "send-failed");
			if (failure === "timeout") assert.equal(skip().error, "timeout after 15000ms");
			if (failure === "nonzero") assert.equal(gw.calls().length, 1, "确实叫了网关（失败不是没叫）");
			assert.deepEqual(markers(), []);
			useFakeGateway(host.dir);
			await host.commands.auto.handler("off", host.ctx);
			assert.ok(await waitFor(() => auditLines(host).some((l) => l.kind === "boot-done-broadcast")));
			assert.equal(gw.calls().length, failure === "nonzero" ? 2 : 1);
			assert.equal(markers().length, 1);
		} finally {
			host.cleanup();
		}
	});
}
