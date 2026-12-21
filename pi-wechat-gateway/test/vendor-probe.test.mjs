// 第三方 SDK 深引的启动探针：4 个符号缺一个就必须响亮失败，而不是「日志里 poll-failed」。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
	PINNED_VENDOR_VERSION,
	VENDOR_SURFACE,
	installedVendorVersion,
	probeVendor,
	reportVendorProbe,
	vendorHint,
	versionWarning,
} from "../src/vendor-probe.ts";

const here = dirname(fileURLToPath(import.meta.url));
const main = join(here, "..", "src", "main.ts");
const hook = join(here, "fixtures", "vendor-stub-hook.mjs");

const FULL = {
	getUpdates: async () => ({}),
	notifyStart: async () => ({}),
	notifyStop: async () => ({}),
	sendMessageWeixin: async () => ({}),
	sendWeixinMediaFile: async () => ({}),
};

const importerOf = (surface) => async (specifier) => surface[specifier] ?? {};

test("5 个符号都在时探针通过", async () => {
	const result = await probeVendor(
		importerOf({
			"./vendor/openclaw-weixin/dist/src/api/api.js": {
				getUpdates: FULL.getUpdates,
				notifyStart: FULL.notifyStart,
				notifyStop: FULL.notifyStop,
			},
			"./vendor/openclaw-weixin/dist/src/messaging/send.js": { sendMessageWeixin: FULL.sendMessageWeixin },
			"./vendor/openclaw-weixin/dist/src/messaging/send-media.js": { sendWeixinMediaFile: FULL.sendWeixinMediaFile },
		}),
	);
	assert.equal(result.ok, true);
	assert.deepEqual(result.warnings, [], "版本与锁定值相同时不提示");

	// 真 vendor（本地 14 文件闭包）必须能被探针加载，且 wire 元数据不变
	const real = await probeVendor();
	assert.equal(real.ok, true, "本地 vendor 的 5 个符号必须都在");
	assert.equal(installedVendorVersion(), PINNED_VENDOR_VERSION);
	const api = await import("../src/vendor/openclaw-weixin/dist/src/api/api.js");
	const media = await import("../src/vendor/openclaw-weixin/dist/src/messaging/send-media.js");
	assert.equal(typeof media.sendWeixinMediaFile, "function");
	const calls = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), init });
		return new Response(JSON.stringify({ ret: 0, msgs: [] }), { status: 200, headers: { "content-type": "application/json" } });
	};
	try {
		await api.notifyStart({ baseUrl: "https://example.invalid", token: "t" });
	} finally {
		globalThis.fetch = originalFetch;
	}
	assert.equal(calls.length, 1);
	assert.equal(calls[0].init.headers["iLink-App-Id"], "bot");
	assert.equal(calls[0].init.headers["iLink-App-ClientVersion"], String((2 << 16) | (4 << 8) | 10));
	assert.deepEqual(api.buildBaseInfo(), { channel_version: "2.4.10", bot_agent: "OpenClaw" });
	assert.equal(api.parseWeixinApiJson('{"ret":-2,"message_id":1234567890123456789}').message_id, "1234567890123456789");
});

test("版本号与锁定值不同但符号齐全：只 warning，不阻断启动", async () => {
	const all = importerOf({
		"./vendor/openclaw-weixin/dist/src/api/api.js": {
			getUpdates: FULL.getUpdates,
			notifyStart: FULL.notifyStart,
			notifyStop: FULL.notifyStop,
		},
		"./vendor/openclaw-weixin/dist/src/messaging/send.js": { sendMessageWeixin: FULL.sendMessageWeixin },
		"./vendor/openclaw-weixin/dist/src/messaging/send-media.js": { sendWeixinMediaFile: FULL.sendWeixinMediaFile },
	});
	const result = await probeVendor(all, () => "9.9.9");
	assert.equal(result.ok, true, "接口在就照常启动");
	assert.equal(result.warnings.length, 1);
	assert.match(result.warnings[0], /9\.9\.9/);
	assert.match(result.warnings[0], new RegExp(PINNED_VENDOR_VERSION.replace(/\./g, "\\.")));

	const lines = [];
	assert.equal(await reportVendorProbe((line) => lines.push(line), all, () => "9.9.9"), true, "不阻断启动");
	assert.equal(lines.length, 1, "只一条 warning");
	assert.match(lines[0], /照常启动/);
	assert.equal(versionWarning(PINNED_VENDOR_VERSION), undefined, "版本相同 ⇒ 无 warning");
	assert.equal(versionWarning("unknown"), undefined, "读不到版本 ⇒ 无 warning");
});

test("缺符号时探针点名缺的那几个，并给出可操作建议", async () => {
	const result = await probeVendor(
		importerOf({
			"./vendor/openclaw-weixin/dist/src/api/api.js": { getUpdates: FULL.getUpdates },
			"./vendor/openclaw-weixin/dist/src/messaging/send.js": {},
		}),
		() => PINNED_VENDOR_VERSION,
	);
	assert.equal(result.ok, false);
	assert.match(result.problems.join("\n"), /notifyStart, notifyStop/);
	assert.match(result.problems.join("\n"), /sendMessageWeixin/);
	assert.match(result.hint, new RegExp(PINNED_VENDOR_VERSION.replace(/\./g, "\\.")), "指回锁定版本");
	assert.doesNotMatch(result.hint, /当前安装/, "版本号等于锁定值时不得出现「当前安装 X，锁的是 X」这种自相矛盾句");
});

test("模块解析失败（上游加了 exports / 换了目录）也算缺符号", async () => {
	const result = await probeVendor(async (specifier) => {
		throw new Error(`Cannot find module '${specifier}'`);
	});
	assert.equal(result.ok, false);
	assert.equal(result.problems.length, VENDOR_SURFACE.length);
	assert.match(result.problems[0], /无法 import/);
	assert.match(vendorHint("9.9.9"), /当前 vendor 版本是 9\.9\.9/);
});

test("reportVendorProbe 把清单与建议逐行打到日志里（非 0 退出的前一步）", async () => {
	const lines = [];
	const ok = await reportVendorProbe(
		(line) => lines.push(line),
		importerOf({
			"./vendor/openclaw-weixin/dist/src/api/api.js": { getUpdates: FULL.getUpdates },
			"./vendor/openclaw-weixin/dist/src/messaging/send.js": {},
		}),
	);
	assert.equal(ok, false);
	assert.match(lines[0], /启动失败/);
	assert.ok(lines.some((line) => /缺符号：notifyStart, notifyStop/.test(line)), lines.join(" | "));
	assert.ok(lines.some((line) => /sendMessageWeixin/.test(line)));
	assert.ok(lines.some((line) => /SOURCE\.md/.test(line)), "给出修复命令");
});

test("run 子命令：第三方接口不匹配 ⇒ 退出码 78（配置错），且不起轮询/不写心跳", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-probe-"));
	const creds = join(root, "creds.json");
	writeFileSync(creds, JSON.stringify({ token: "t", userId: "me" }));
	const stateDir = join(root, "state");
	try {
		const result = await new Promise((resolve) => {
			const child = spawn(process.execPath, ["--import", hook, main, "run"], {
				env: { ...process.env, PI_WECHAT_STATE: stateDir, PI_WECHAT_CREDENTIALS: creds },
				timeout: 20_000,
			});
			let stderr = "";
			child.stderr.on("data", (chunk) => (stderr += String(chunk)));
			child.stdout.resume();
			child.on("close", (status) => resolve({ status, stderr }));
		});
		assert.equal(result.status, 78, result.stderr);
		assert.match(result.stderr, /不匹配/);
		assert.match(result.stderr, /缺符号：notifyStart, notifyStop/);
		assert.match(result.stderr, /sendMessageWeixin/);
		assert.equal(existsSync(join(stateDir, "heartbeat.json")), false, "没进主循环");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("本地 vendor 附件链路：sendWeixinMediaFile 按 MIME 上传 CDN 并发 TEXT caption + FILE item", async () => {
	const { sendWeixinMediaFile } = await import("../src/vendor/openclaw-weixin/dist/src/messaging/send-media.js");
	const root = mkdtempSync(join(tmpdir(), "pi-wx-media-"));
	const filePath = join(root, "报告.zip");
	writeFileSync(filePath, "PK\u0003\u0004payload");
	const calls = [];
	const bodies = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		const u = String(url);
		calls.push(u);
		bodies.push(init?.body ? String(init.body) : "");
		if (u.includes("/getuploadurl")) {
			return new Response(JSON.stringify({ ret: 0, upload_full_url: "https://cdn.example.invalid/upload" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		if (u.startsWith("https://cdn.example.invalid/upload")) {
			return new Response(null, { status: 200, headers: { "x-encrypted-param": "enc-param" } });
		}
		if (u.includes("/sendmessage")) {
			return new Response(JSON.stringify({ ret: 0, message_id: "srv-1" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		throw new Error(`unexpected fetch ${u}`);
	};
	try {
		const result = await sendWeixinMediaFile({
			filePath,
			to: "me",
			text: "[proj-a] 课件打包",
			opts: { baseUrl: "https://ilink.example.invalid", token: "t", contextToken: "ctx" },
			cdnBaseUrl: "https://novac2c.cdn.weixin.qq.com/c2c",
		});
		assert.equal(typeof result.messageId, "string");
		assert.equal(calls.length, 4, "getuploadurl -> CDN upload -> TEXT send -> FILE send");
		const uploadBody = JSON.parse(bodies[0]);
		assert.equal(uploadBody.media_type, 3, "zip 走 FILE 媒体类型");
		const sendBodies = bodies.slice(2).map((b) => JSON.parse(b));
		assert.deepEqual(sendBodies.map((b) => b.msg.item_list[0].type), [1, 4], "caption TEXT 后跟 FILE item");
		assert.equal(sendBodies[1].msg.item_list[0].file_item.file_name, "报告.zip");
		assert.equal(sendBodies[1].msg.item_list[0].file_item.len, String(Buffer.byteLength("PK\u0003\u0004payload")));
	} finally {
		globalThis.fetch = originalFetch;
		rmSync(root, { recursive: true, force: true });
	}
});
