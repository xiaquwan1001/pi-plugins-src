// Boot 内部策略与发送口测试；不依赖 Auto 主入口，也不使用真实网关。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	bootDoneEnabled,
	bootDoneMarkerPath,
	bootDoneSlug,
	bootDoneText,
	createBootDoneUnit,
	resolveGatewayCli,
} from "../src/units/boot/boot-done.ts";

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

test("CLI 搜索顺序：显式覆盖（缺失不回退）> PATH > ~/.local/bin", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-auto-gw-path-"));
	try {
		const fake = (bin) => {
			mkdirSync(bin, { recursive: true });
			const file = join(bin, "wechat-gateway");
			writeFileSync(file, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
			return file;
		};
		const env = { HOME: dir, PATH: join(dir, "bin") };
		assert.equal(resolveGatewayCli(env), null);
		const local = fake(join(dir, ".local", "bin"));
		assert.equal(resolveGatewayCli(env), local);
		const onPath = fake(env.PATH);
		assert.equal(resolveGatewayCli(env), onPath);
		assert.equal(resolveGatewayCli({ ...env, PI_AUTO_WECHAT_CLI: local }), local);
		assert.equal(resolveGatewayCli({ ...env, PI_AUTO_WECHAT_CLI: join(dir, "missing") }), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("单元级：sender 抛错 ⇒ send-failed 并释放认领；下一次 off 能重试成功", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-auto-bootdone-"));
	const saved = process.env.PI_AUTO_AGENT_STATE;
	process.env.PI_AUTO_AGENT_STATE = join(dir, "state", "auto");
	try {
		let sent = 0;
		let fail = true;
		const unit = createBootDoneUnit({
			env: { HOME: dir, PATH: dir, PI_HUB_BOOT: "1" },
			send: async () => {
				sent += 1;
				if (fail) throw new Error("网关没起来（夹具）");
			},
		});
		const input = { cwd: "/tmp/proj-unit", sessionId: "sess/unit", note: "收工" };
		const tag = createHash("sha256").update(input.sessionId).digest("hex").slice(0, 8);
		const marker = join(dir, "state", "auto", "boot-done", `sess_unit-${tag}.json`);
		assert.equal(bootDoneMarkerPath(input.sessionId), marker, "沿用 Auto 旧认领路径");
		assert.equal(await unit.broadcast(input), "skipped");
		assert.equal(existsSync(marker), false);
		assert.equal(await unit.broadcast(input), "skipped", "释放认领后第二次仍会尝试");
		assert.equal(sent, 2);
		fail = false;
		assert.equal(await unit.broadcast(input), "sent");
		const claim = JSON.parse(readFileSync(marker, "utf8"));
		assert.equal(claim.version, 1);
		assert.equal(claim.sessionId, input.sessionId);
		assert.equal(await unit.broadcast(input), "skipped", "成功之后同一会话不再发");
		assert.equal(sent, 3);
		const log = readFileSync(join(dir, "state", "auto", "audit.log"), "utf8");
		assert.match(log, /"reason":"send-failed"/);
		assert.match(log, /"kind":"boot-done-broadcast"/);
	} finally {
		if (saved === undefined) delete process.env.PI_AUTO_AGENT_STATE;
		else process.env.PI_AUTO_AGENT_STATE = saved;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("单元级：CLI 不存在 ⇒ no-gateway（不是 send-failed），off 侧照常", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-auto-nogw-"));
	const saved = process.env.PI_AUTO_AGENT_STATE;
	process.env.PI_AUTO_AGENT_STATE = join(dir, "state", "auto");
	try {
		const env = { HOME: dir, PATH: dir, PI_HUB_BOOT: "1", PI_AUTO_WECHAT_CLI: join(dir, "no-such-gateway") };
		const unit = createBootDoneUnit({ env });
		assert.equal(await unit.broadcast({ cwd: "/tmp/proj-nogw", sessionId: "sess-nogw" }), "skipped");
		assert.match(readFileSync(join(dir, "state", "auto", "audit.log"), "utf8"), /"reason":"no-gateway"/);
	} finally {
		if (saved === undefined) delete process.env.PI_AUTO_AGENT_STATE;
		else process.env.PI_AUTO_AGENT_STATE = saved;
		rmSync(dir, { recursive: true, force: true });
	}
});
