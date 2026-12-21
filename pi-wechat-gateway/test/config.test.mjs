// 配置门禁：`Number("") === 0` 曾把「没设变量」当成 0，throttle / pollTimeout / requireReplyTtl 全部静默失效。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { legacyPluginDir, loadConfig, mailboxRoot, parseClock, retiredDeliveryNotice } from "../src/config.ts";

const ENV_KEYS = [
	"PI_WECHAT_STATE",
	"PI_WECHAT_DELIVER",
	"PI_WECHAT_CREDENTIALS",
	"PI_WECHAT_BASE_URL",
	"PI_WECHAT_MAILBOX",
	"PI_MAILBOX_DIR",
	"PI_AUTO_MAILBOX_DIR",
	"PI_WECHAT_THROTTLE_MS",
	"PI_WECHAT_POLL_TIMEOUT_MS",
	"PI_WECHAT_REPLY_TTL_MS",
	"PI_WECHAT_STALE_AFTER_MS",
	"PI_WECHAT_QUIET_FROM",
	"PI_WECHAT_QUIET_TO",
	"PI_WECHAT_HUB_SLUG",
	"PI_WECHAT_LEGACY_DIR",
];

function withEnv(values, fn) {
	const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
	for (const k of ENV_KEYS) delete process.env[k];
	Object.assign(process.env, values);
	try {
		return fn();
	} finally {
		for (const k of ENV_KEYS) {
			const v = saved.get(k);
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

test("没设环境变量时用文档里的默认值（不能因为 Number(\"\")===0 而变 0）", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-cfg-"));
	try {
		const cfg = withEnv({ PI_WECHAT_STATE: root }, () => loadConfig());
		assert.equal(cfg.throttleMs, 1500);
		assert.equal(cfg.pollTimeoutMs, 35_000);
		assert.equal(cfg.requireReplyTtlMs, 30 * 60_000, "0 会让「最近提问」路由完全失效");
		assert.equal(cfg.staleAfterMs, 10 * 60_000);
		assert.equal(cfg.hubSlug, "inbox");
		assert.equal(cfg.cdnBaseUrl, "https://novac2c.cdn.weixin.qq.com/c2c");
		assert.equal(cfg.rateLimitCooldownMs, 30 * 60_000);
		assert.deepEqual([cfg.quietFrom, cfg.quietTo], [23 * 60 + 40, 7 * 60 + 30]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});


test("名册根走契约 D1：PI_MAILBOX_DIR 优先，PI_WECHAT_MAILBOX 降级为别名", () => {
	// 入站不再写信箱（2026-12-07），这里只定位 presence 名册；口径仍必须与 pi-mailbox 一致，
	// 否则 status.online 与 `wechat_send pid=` 会对着一份没人写的目录。
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "/tmp/mbx-main" }), "/tmp/mbx-main");
	assert.equal(mailboxRoot({ PI_WECHAT_MAILBOX: "/tmp/mbx-wx" }), "/tmp/mbx-wx");
	assert.equal(mailboxRoot({ PI_AUTO_MAILBOX_DIR: "/tmp/mbx-auto" }), "/tmp/mbx-auto");
	assert.equal(
		mailboxRoot({ PI_MAILBOX_DIR: "/tmp/1", PI_WECHAT_MAILBOX: "/tmp/2" }),
		"/tmp/1",
		"正式名优先于本仓旧名",
	);
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "  " }), join(homedir(), ".pi", "agent", "mailbox"), "空白等于没设，且默认不跟 PI_CODING_AGENT_DIR");
	// `~` 前缀必须展开（与 Python `os.path.expanduser` 同式），否则同一个变量两侧落点不同
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "~/mbox" }), join(homedir(), "mbox"));
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "~someone/mbox" }), "~someone/mbox", "~user 形式不支持，原样返回");
	// 2026-12-18 起 mailboxRoot 转出 registry 的 registryRoot（`~` 与默认家目录走 `os.homedir()`，
	// 即进程 HOME）。要验证自定义家目录，就按真实进程的方式改 process.env.HOME。
	const prevHome = process.env.HOME;
	process.env.HOME = "/tmp/home-x";
	try {
		assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "~/mbox" }), "/tmp/home-x/mbox");
		assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "~" }), "/tmp/home-x", "裸 `~` 就是家目录本身");
		assert.equal(mailboxRoot({}), "/tmp/home-x/.pi/agent/mailbox", "默认根也跟着同一条家目录口径");
	} finally {
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
	}

	const root = mkdtempSync(join(tmpdir(), "pi-wx-cfg-"));
	try {
		const viaMain = withEnv({ PI_WECHAT_STATE: root, PI_MAILBOX_DIR: join(root, "mbx") }, () => loadConfig());
		assert.equal(viaMain.presenceDir, join(root, "mbx", "presence"), "presenceDir 从名册根派生");
		const viaAlias = withEnv({ PI_WECHAT_STATE: root, PI_WECHAT_MAILBOX: join(root, "mbx-wx") }, () => loadConfig());
		assert.equal(viaAlias.presenceDir, join(root, "mbx-wx", "presence"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("投递模式已退役：配置里没有 delivery，旧 PI_WECHAT_DELIVER 只给一句提示、不改行为", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-cfg-"));
	try {
		const cfg = withEnv({ PI_WECHAT_STATE: root }, () => loadConfig());
		assert.equal("delivery" in cfg, false, "入站只有队列一条路，配置面不该再留模式开关");
		assert.equal(retiredDeliveryNotice({}), null, "没设就什么都不说");
		assert.equal(retiredDeliveryNotice({ PI_WECHAT_DELIVER: "queue" }), null, "写 queue 的人行为不变，不打扰");
		assert.match(String(retiredDeliveryNotice({ PI_WECHAT_DELIVER: "mailbox" })), /已失效/);
		// 设了邮箱模式也必须照旧落队列：提示只是提示
		assert.equal(withEnv({ PI_WECHAT_STATE: root, PI_WECHAT_DELIVER: "mailbox" }, () => loadConfig()).stateDir, root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("环境变量能覆盖默认值", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-cfg-"));
	try {
		const cfg = withEnv({ PI_WECHAT_STATE: root, PI_WECHAT_THROTTLE_MS: "250", PI_WECHAT_STALE_AFTER_MS: "120000" }, () => loadConfig());
		assert.equal(cfg.throttleMs, 250);
		assert.equal(cfg.staleAfterMs, 120_000);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("空字符串按「没设」处理；非法值回退默认", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-cfg-"));
	try {
		const cfg = withEnv({ PI_WECHAT_STATE: root, PI_WECHAT_THROTTLE_MS: "  ", PI_WECHAT_POLL_TIMEOUT_MS: "abc", PI_WECHAT_REPLY_TTL_MS: "-5" }, () => loadConfig());
		assert.equal(cfg.throttleMs, 1500);
		assert.equal(cfg.pollTimeoutMs, 35_000);
		assert.equal(cfg.requireReplyTtlMs, 30 * 60_000);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("凭据：自己那份优先；有墓碑则不退回旧插件那份", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-cfg-"));
	try {
		const state = join(root, "state");
		const self = join(state, "credentials.json");
		mkdirSync(state, { recursive: true });
		writeFileSync(self, JSON.stringify({ token: "own-token", userId: "own-user", accountId: "bot-1" }));
		const cfg = withEnv({ PI_WECHAT_STATE: state }, () => loadConfig());
		assert.equal(cfg.token, "own-token");
		assert.equal(cfg.accountId, "bot-1");
		assert.equal(cfg.credentialsFile, self);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("parseClock：合法 HH:MM → 分钟，非法回退", () => {
	assert.equal(parseClock("07:30", 0), 450);
	assert.equal(parseClock("23:40", 0), 1420);
	assert.equal(parseClock("24:00", 99), 99);
	assert.equal(parseClock("7:5", 99), 99);
	assert.equal(parseClock("", 99), 99);
});

test("旧插件目录只有一个口径：PI_WECHAT_LEGACY_DIR 优先，否则 <agentDir>/wechat-assistant", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-legacy-"));
	try {
		const agentRoot = join(root, "agent");
		withEnv({ PI_CODING_AGENT_DIR: agentRoot }, () => {
			assert.equal(legacyPluginDir(), join(agentRoot, "wechat-assistant"), "默认跟 agentDir（不再各自拼 home）");
		});
		withEnv({ PI_CODING_AGENT_DIR: agentRoot, PI_WECHAT_LEGACY_DIR: join(root, "old-plugin") }, () => {
			assert.equal(legacyPluginDir(), join(root, "old-plugin"), "显式 env 优先");
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
