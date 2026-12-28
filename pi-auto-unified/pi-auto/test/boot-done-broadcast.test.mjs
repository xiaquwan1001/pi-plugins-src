// 开机会话「干完播报」（`auto_switch off` → 微信通道）：正面 + 阴性控制 + 幂等 + 失败不改 off 语义。
//
// 发送口用假 CLI 脚本（`PI_AUTO_WECHAT_CLI`）或注入的假 sender —— 一个字节都不进真网关进程。
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	bootDoneEnabled,
	bootDoneMarkerPath,
	bootDoneSlug,
	bootDoneText,
	createBootDoneUnit,
} from "../src/units/session/boot-done.ts";
import { createHost, waitFor } from "./helpers.mjs";

/** 假网关 CLI：把 argv 与正文分别落盘，按 `FAKE_GW_EXIT` 决定退出码。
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

function useFakeGateway(dir, exitCode = 0) {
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

test("bootDoneText：有摘要 = 头/note/next/session 四行；无摘要 = 一行；都 ≤400 字符", () => {
	const at = new Date(2026, 11, 13, 6, 5, 0).getTime();
	const full = bootDoneText(
		{
			cwd: "/home/u/proj-boot",
			sessionId: "abcdef1234567890",
			startedAt: new Date(at - 7 * 60_000).toISOString(),
			note: "批次做完",
			next: "接着看 §7",
		},
		at,
	);
	assert.deepEqual(full.split("\n"), ["【完成】proj-boot · 06:05 · 用时 7m", "note: 批次做完", "next: 接着看 §7", "session abcdef12"]);

	const bare = bootDoneText({ cwd: "/home/u/proj-boot", sessionId: "abcdef1234567890" }, at);
	assert.equal(bare, "【完成】proj-boot · 06:05（无摘要）");

	const huge = bootDoneText({ cwd: "/x/p", sessionId: "s", note: "很".repeat(1000), next: "长".repeat(1000) }, at);
	assert.ok(huge.length <= 400, `正文 ${huge.length} 字符超上限`);
	assert.ok(huge.split("\n").length <= 5);
});

test("bootDoneSlug：目录名扁平化并带 boot- 前缀（网关只当标签用）", () => {
	assert.equal(bootDoneSlug("/home/u/pi-auto"), "boot-pi-auto");
	assert.equal(bootDoneSlug("/home/u/我的 项目"), "boot-session", "全非法字符 ⇒ 退到 session（slug 只是标签）");
	assert.ok(bootDoneSlug("/" + "x".repeat(200)).length <= 64);
});

test("bootDoneEnabled：PI_BOOT=1 通用开关位与 PI_HUB_BOOT=1 兼容别名等价；其它值不算", () => {
	assert.equal(bootDoneEnabled({ PI_BOOT: "1" }), true);
	assert.equal(bootDoneEnabled({ PI_HUB_BOOT: "1" }), true);
	assert.equal(bootDoneEnabled({ PI_BOOT: " 1 " }), true);
	for (const env of [{}, { PI_BOOT: "0" }, { PI_BOOT: "true" }, { PI_HUB_BOOT: "yes" }, { PI_BOOT_SESSION_ID: "boot-1" }]) {
		assert.equal(bootDoneEnabled(env), false, JSON.stringify(env));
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
		await waitFor(() => existsSync(gw.text));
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

test("失败不改 off：CLI 非 0 退出 ⇒ off 成功 + 审计 send-failed（判别力，不是恒绿）", async () => {
	const host = createHost({ cwd: "/tmp/proj-fail", sessionId: "sess-boot-fail", on: true });
	process.env.PI_HUB_BOOT = "1";
	const gw = useFakeGateway(host.dir, 3);
	try {
		await host.boot({ reason: "startup" });
		const result = await host.callTool("auto_switch", { action: "off", note: "网关坏了也得收工" });
		assert.ok(!result.isError, "发送失败绝不能让 off 失败");
		assert.equal(host.state().keepAlive, false, "off 的语义必须照常生效");
		assert.ok(
			await waitFor(() => auditLines(host).some((l) => l.kind === "boot-done-broadcast skip" && l.reason === "send-failed")),
			`审计缺 send-failed：${host.audit()}`,
		);
		assert.equal(gw.calls().length, 1, "确实叫了网关（失败不是没叫）");
		assert.ok(!existsSync(bootDoneMarkerPath("sess-boot-fail")), "发失败要释放认领，留给后来的 off 重试");
	} finally {
		host.cleanup();
	}
});

test("单元级：sender 抛错 ⇒ send-failed 并释放认领；下一次 off 能重试成功", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-auto-bootdone-"));
	const saved = { state: process.env.PI_AUTO_AGENT_STATE, boot: process.env.PI_HUB_BOOT };
	process.env.PI_AUTO_AGENT_STATE = join(dir, "state", "auto");
	process.env.PI_HUB_BOOT = "1";
	try {
		let sent = 0;
		let fail = true;
		const unit = createBootDoneUnit({
			env: process.env,
			now: () => Date.now(),
			send: async () => {
				sent += 1;
				if (fail) throw new Error("网关没起来（夹具）");
			},
		});
		const input = { cwd: "/tmp/proj-unit", sessionId: "sess-unit", note: "收工" };
		assert.equal(await unit.broadcast(input), "skipped");
		assert.equal(await unit.broadcast(input), "skipped", "释放认领后第二次仍会尝试");
		assert.equal(sent, 2);
		fail = false;
		assert.equal(await unit.broadcast(input), "sent");
		assert.equal(await unit.broadcast(input), "skipped", "成功之后同一会话不再发");
		assert.equal(sent, 3);
		const log = readFileSync(join(dir, "state", "auto", "audit.log"), "utf8");
		assert.match(log, /"reason":"send-failed"/);
		assert.match(log, /"kind":"boot-done-broadcast"/);
	} finally {
		if (saved.state === undefined) delete process.env.PI_AUTO_AGENT_STATE;
		else process.env.PI_AUTO_AGENT_STATE = saved.state;
		if (saved.boot === undefined) delete process.env.PI_HUB_BOOT;
		else process.env.PI_HUB_BOOT = saved.boot;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("单元级：CLI 不存在 ⇒ no-gateway（不是 send-failed），off 侧照常", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-auto-nogw-"));
	const saved = { state: process.env.PI_AUTO_AGENT_STATE, boot: process.env.PI_HUB_BOOT, cli: process.env.PI_AUTO_WECHAT_CLI };
	mkdirSync(join(dir, "state", "auto"), { recursive: true });
	process.env.PI_AUTO_AGENT_STATE = join(dir, "state", "auto");
	process.env.PI_HUB_BOOT = "1";
	process.env.PI_AUTO_WECHAT_CLI = join(dir, "no-such-gateway");
	try {
		const unit = createBootDoneUnit();
		assert.equal(await unit.broadcast({ cwd: "/tmp/proj-nogw", sessionId: "sess-nogw" }), "skipped");
		assert.match(readFileSync(join(dir, "state", "auto", "audit.log"), "utf8"), /"reason":"no-gateway"/);
	} finally {
		for (const [key, value] of [
			["PI_AUTO_AGENT_STATE", saved.state],
			["PI_HUB_BOOT", saved.boot],
			["PI_AUTO_WECHAT_CLI", saved.cli],
		]) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(dir, { recursive: true, force: true });
	}
});
