// 名册写侧的自动化托管判据（`boot` / `bootSession`）单源门禁：口径在 `pi-plugin-kit.bootMarker()`。
// 手抄过的那两行漂移过：漏 `PI_AUTO_SESSION_ID`、不 trim（`PI_BOOT_SESSION_ID=""` 被当成有值 ⇒
// 「`boot:false` 却有 bootSession」）。这里驱动本包第二入口 presence-writer 的
// `session_start` 写名册，再从名册读回来断言（覆盖仍属同一条写方判据）。
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

/** kit 的 `BOOT_ENV` 全部名字：每条用例先清空，宿主 env 不许漏进来（否则用例跟着跑它的终端变红）。 */
const BOOT_ENV = ["PI_BOOT", "PI_HUB_BOOT", "PI_AUTO_SESSION_ID", "PI_BOOT_SESSION", "PI_BOOT_SESSION_ID", "PI_RUN_DIR", "PI_GUARD_DIR"];

/** 跑一次「会话起来 ⇒ 写名册」，返回名册里 `boot` / `bootSession` 两个字段。 */
async function presenceBootMarker(env) {
	const keys = [...BOOT_ENV, "HOME", "PI_MAILBOX_DIR", "PI_CODING_AGENT_DIR"];
	const savedEnv = Object.fromEntries(keys.map((name) => [name, process.env[name]]));
	for (const name of BOOT_ENV) delete process.env[name];
	Object.assign(process.env, env);
	delete process.env.PI_MAILBOX_DIR;
	const home = mkdtempSync(join(tmpdir(), "pi-mailbox-boot-"));
	process.env.HOME = home;
	process.env.PI_CODING_AGENT_DIR = join(home, "agent");
	try {
		const mod = await import(`../extensions/presence-writer.ts?t=${Math.random()}`); // 全新模块实例（pi-mailbox 的第二入口）
		const handlers = {};
		const pi = {
			on: (event, cb) => ((handlers[event] = cb), undefined),
			getSessionName: () => null,
			sendUserMessage: () => undefined,
			registerCommand: () => undefined,
		};
		mod.default(pi);
		await handlers.session_start?.(
			{},
			{
				mode: "tui",
				hasUI: true,
				cwd: home,
				sessionManager: {
					getSessionId: () => "sid-1",
					getSessionFile: () => "/tmp/s.jsonl",
					getCwd: () => home,
				},
				isIdle: () => true,
				ui: { notify: () => undefined },
			},
		);
		const presence = JSON.parse(readFileSync(join(home, ".pi", "agent", "mailbox", "presence", `${process.pid}.json`), "utf8"));
		handlers.session_shutdown?.();
		return { boot: presence.boot, bootSession: presence.bootSession };
	} finally {
		rmSync(home, { recursive: true, force: true });
		for (const name of keys) {
			if (savedEnv[name] === undefined) delete process.env[name];
			else process.env[name] = savedEnv[name];
		}
	}
}

test("PI_AUTO_SESSION_ID 也算自动化拉起（四个历史名之外的那一个）：boot=true，但不给它编名字", async () => {
	const marker = await presenceBootMarker({ PI_AUTO_SESSION_ID: "auto-1" });
	assert.equal(marker.boot, true, "PI_AUTO_SESSION_ID 非空即真（旧实现漏认这一个）");
	assert.equal(marker.bootSession, null, "不认识的名字不编名字（只有 PI_BOOT_SESSION_ID / hub 开关位给名）");
});

test("PI_BOOT_SESSION_ID 两侧空白要 trim：写进名册的是干净 id", async () => {
	const marker = await presenceBootMarker({ PI_BOOT_SESSION_ID: "  boot-7  " });
	assert.equal(marker.boot, true);
	assert.equal(marker.bootSession, "boot-7", "写方按 kit 口径 trim（旧实现原样写 \"  boot-7  \"）");
});

test("空串 / 空白串当没写：boot=false 且 bootSession=null（不许自相矛盾）", async () => {
	const empty = await presenceBootMarker({ PI_BOOT_SESSION_ID: "", PI_HUB_BOOT: "" });
	assert.equal(empty.boot, false, "PI_BOOT_SESSION_ID=\"\" 不是「有值」（旧实现 Boolean(\"\") 之外还漏了空白）");
	assert.equal(empty.bootSession, null, "boot:false 时不许给 bootSession");

	// 同一口径的边界：只有空白也算没写
	const blank = await presenceBootMarker({ PI_BOOT_SESSION_ID: "   ", PI_RUN_DIR: " " });
	assert.equal(blank.boot, false, "纯空白不是 id");
	assert.equal(blank.bootSession, null);
});

test("PI_HUB_BOOT=1 兼容开关位：boot=true 且固定名 hub-boot（PI_BOOT_SESSION_ID 优先）", async () => {
	const hub = await presenceBootMarker({ PI_HUB_BOOT: "1" });
	assert.equal(hub.boot, true);
	assert.equal(hub.bootSession, "hub-boot", "只设开关位时用固定名");

	const explicit = await presenceBootMarker({ PI_HUB_BOOT: "1", PI_BOOT_SESSION_ID: "boot-9" });
	assert.equal(explicit.boot, true);
	assert.equal(explicit.bootSession, "boot-9", "显式 id 优先于固定名");
});

test("PI_BOOT=1 通用开关位等价于 PI_HUB_BOOT=1；PI_BOOT_SESSION 可显式定名", async () => {
	const generic = await presenceBootMarker({ PI_BOOT: "1" });
	assert.equal(generic.boot, true);
	assert.equal(generic.bootSession, "hub-boot", "只设开关位时仍用兼容固定名");

	const named = await presenceBootMarker({ PI_BOOT: "1", PI_BOOT_SESSION: "  boot-generic  " });
	assert.equal(named.boot, true);
	assert.equal(named.bootSession, "boot-generic", "通用会话名 trim 后写入名册");
});

test("阴性控制：开关位只认字面量 \"1\"，其它值不算", async () => {
	const generic = await presenceBootMarker({ PI_BOOT: "true" });
	assert.equal(generic.boot, false, "PI_BOOT=\"true\" 不是开关位");
	assert.equal(generic.bootSession, null);
	const marker = await presenceBootMarker({ PI_HUB_BOOT: "true" });
	assert.equal(marker.boot, false, "PI_HUB_BOOT=\"true\" 不是开关位（旧实现 === \"1\" 也是这么判的：防回归）");
	assert.equal(marker.bootSession, null);
});
