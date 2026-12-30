// 附件路径引用（docs/contract-mailbox.md §2 语义 8）：读方把 `attachments[]` 复用成 pi 原生 content。
// 全部走**假 pi**（注入 `sendUserMessage`），不真起 pi；每个用例一份临时信箱根 + 一份临时上传目录。
//
// 覆盖：①图片 → content 数组含 {type:"image"}；②非图片 → 仍是字符串且含路径；③白名单外/穿越/符号链接
// → 降级为正文引用且不读文件；④超过 32MB → 降级；⑤无 attachments → 调用形状与改动前完全一致。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { uploadsDirs } from "../src/attachments.ts";

const MAILBOX_SEND = fileURLToPath(new URL("../bin/mailbox-send", import.meta.url));
const ENV_NAMES = [
	"PI_MAILBOX_DIR",
	"PI_MAILBOX_UPLOAD_DIRS",
	"PI_HUB_UPLOAD_DIR",
	"PI_MAILBOX_DELIVER",
	"HOME",
	"PI_CODING_AGENT_DIR",
];

function saveEnv() {
	return new Map(ENV_NAMES.map((name) => [name, process.env[name]]));
}
function restoreEnv(saved) {
	for (const [name, value] of saved) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
}

/** 装一份新扩展实例；`sent` 收 (content, options)，`start()` 触发 session_start 立即 drain。 */
async function boot() {
	// mailbox 与 uploads 做同一临时根的兄弟目录：`../` 穿越目标（根下的其它文件）既不在信箱子树、
	// 也不在上传子树，能真的被白名单拦下。
	const base = mkdtempSync(join(tmpdir(), "pi-mailbox-attach-"));
	const mailbox = join(base, "mailbox");
	const uploads = join(base, "uploads");
	mkdirSync(mailbox, { recursive: true });
	mkdirSync(uploads, { recursive: true });
	process.env.PI_MAILBOX_DIR = mailbox;
	process.env.PI_MAILBOX_UPLOAD_DIRS = uploads;
	delete process.env.PI_HUB_UPLOAD_DIR;
	delete process.env.PI_MAILBOX_DELIVER;

	const mod = await import(`../index.ts?t=${Math.random()}`);
	const handlers = {};
	const sent = [];
	const pi = {
		on: (event, cb) => ((handlers[event] = cb), undefined),
		getSessionName: () => null,
		sendUserMessage: (content, options) => sent.push({ content, options }),
		registerCommand: () => undefined,
	};
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: "/tmp/project",
		sessionManager: { getSessionId: () => "sid-attach", getSessionFile: () => "/tmp/s.jsonl", getCwd: () => "/tmp/project" },
		isIdle: () => true,
		ui: { notify: () => undefined },
	};
	mod.default(pi);
	const write = (payload) => {
		const dir = join(mailbox, "inbox", String(process.pid));
		mkdirSync(dir, { recursive: true });
		const file = join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
		writeFileSync(file, JSON.stringify({ from: "wechat:test", ts: new Date().toISOString(), ...payload }));
		return file;
	};
	const start = () => handlers.session_start?.({}, ctx);
	const stop = () => handlers.session_shutdown?.();
	const cleanup = () => {
		stop();
		rmSync(base, { recursive: true, force: true });
	};
	return { base, mailbox, uploads, sent, write, start, stop, cleanup };
}

test("图片附件：content 变成数组，文本在前、图片是 pi 原生 {type:'image',data,mimeType}", async () => {
	const saved = saveEnv();
	const app = await boot();
	try {
		const photo = join(app.uploads, "photo.png");
		const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
		writeFileSync(photo, bytes);
		app.write({ text: "看下这张图", attachments: [{ path: photo, mimeType: "image/png", name: "photo.png" }] });
		await app.start();

		assert.equal(app.sent.length, 1);
		const { content, options } = app.sent[0];
		assert.ok(Array.isArray(content), "有图片时 content 必须是数组");
		assert.deepEqual(content[0], { type: "text", text: "【pi:mailbox】 看下这张图" });
		assert.deepEqual(content[1], { type: "image", data: bytes.toString("base64"), mimeType: "image/png" });
		assert.equal(options?.deliverAs, "steer");
	} finally {
		app.cleanup();
		restoreEnv(saved);
	}
});

test("缺 mimeType 按扩展名猜（.jpg → image/jpeg）", async () => {
	const saved = saveEnv();
	const app = await boot();
	try {
		const photo = join(app.uploads, "photo.jpg");
		writeFileSync(photo, Buffer.from("jpeg-bytes"));
		app.write({ text: "再一张", attachments: [{ path: photo }] });
		await app.start();

		assert.ok(Array.isArray(app.sent[0].content));
		assert.equal(app.sent[0].content[1].type, "image");
		assert.equal(app.sent[0].content[1].mimeType, "image/jpeg");
	} finally {
		app.cleanup();
		restoreEnv(saved);
	}
});

test("非图片附件：content 仍是字符串，路径以 [附件] 追加到正文尾", async () => {
	const saved = saveEnv();
	const app = await boot();
	try {
		const pdf = join(app.uploads, "report.pdf");
		writeFileSync(pdf, Buffer.from("%PDF-1.4"));
		app.write({ text: "报告在这", attachments: [{ path: pdf, mimeType: "application/pdf" }] });
		await app.start();

		const { content } = app.sent[0];
		assert.equal(typeof content, "string", "非图片不改变 content 形状（纯字符串）");
		assert.equal(content, `【pi:mailbox】 报告在这\n[附件] ${pdf}`);
	} finally {
		app.cleanup();
		restoreEnv(saved);
	}
});

test("未设 PI_MAILBOX_UPLOAD_DIRS：白名单只有 <agentDir>/uploads 单根；旧 hub 上传根（<home>/.cache/pi-hub/uploads）与根外都拒绝", async () => {
	const saved = saveEnv();
	const app = await boot();
	try {
		delete process.env.PI_MAILBOX_UPLOAD_DIRS;
		delete process.env.PI_HUB_UPLOAD_DIR;
		const home = join(app.base, "home");
		const agentRoot = join(home, ".pi", "agent", "uploads");
		const legacyRoot = join(home, ".cache", "pi-hub", "uploads");
		mkdirSync(agentRoot, { recursive: true });
		mkdirSync(legacyRoot, { recursive: true });
		process.env.HOME = home;
		delete process.env.PI_CODING_AGENT_DIR;

		const fromNew = join(agentRoot, "new.png");
		const fromLegacy = join(legacyRoot, "legacy.png");
		const outside = join(app.base, "outside.png");
		writeFileSync(fromNew, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]));
		writeFileSync(fromLegacy, Buffer.from([0x89, 0x50, 0x4e, 0x47, 2]));
		writeFileSync(outside, Buffer.from([0x89, 0x50, 0x4e, 0x47, 3]));

		app.write({
			text: "单根",
			attachments: [
				{ path: fromNew, mimeType: "image/png" },
				{ path: fromLegacy, mimeType: "image/png" },
				{ path: outside, mimeType: "image/png" },
			],
		});
		await app.start();

		const { content } = app.sent[0];
		assert.ok(Array.isArray(content), "默认根里的图片该进 content 数组");
		const images = content.filter((part) => part.type === "image").map((part) => part.data);
		assert.deepEqual(images, [readFileSync(fromNew).toString("base64")], "旧 hub 根已退役，不再算白名单");
		assert.match(content[0].text, new RegExp(`\\[附件\\] ${fromLegacy}`), "旧根必须降级为正文引用");
		assert.match(content[0].text, new RegExp(`\\[附件\\] ${outside}`), "根外的图必须降级为正文引用");
		assert.match(readFileSync(join(app.mailbox, "logs", "error.log"), "utf8"), /"reason":"outside-allowlist"/);
	} finally {
		app.cleanup();
		restoreEnv(saved);
	}
});

test("旧 PI_HUB_UPLOAD_DIR 已退役：设了也不进白名单（只认 PI_MAILBOX_UPLOAD_DIRS / <agentDir>/uploads）", async () => {
	const saved = saveEnv();
	const app = await boot();
	try {
		const home = join(app.base, "home");
		const legacyRoot = join(home, ".cache", "pi-hub", "uploads");
		mkdirSync(legacyRoot, { recursive: true });
		process.env.HOME = home;
		delete process.env.PI_MAILBOX_UPLOAD_DIRS;
		process.env.PI_HUB_UPLOAD_DIR = legacyRoot;
		const legacyFile = join(legacyRoot, "legacy.png");
		writeFileSync(legacyFile, Buffer.from("png-bytes"));

		app.write({ text: "旧 env 退役", attachments: [{ path: legacyFile, mimeType: "image/png" }] });
		await app.start();

		assert.equal(typeof app.sent[0].content, "string", "旧 env 不再生效 ⇒ 该路径降级为正文引用");
		assert.match(app.sent[0].content, /\[附件\]/);
	} finally {
		app.cleanup();
		restoreEnv(saved);
	}
});

test("白名单外 / ../ 穿越 / 符号链接：降级为正文引用，不读文件、不抛异常", async () => {
	const saved = saveEnv();
	const app = await boot();
	try {
		// 1) 白名单外但真实存在的路径（只允许 stat/realpath，不读字节）
		const outsideFile = join(app.base, "secret.txt");
		writeFileSync(outsideFile, "secret");
		// 2) 上传目录内用 `../` 指向同一批件：realpath 后落在白名单外；不存在时更不能读
		const traversal = join(app.uploads, "..", "secret.txt");
		// 3) 上传目录内的符号链接指向白名单外：realpath 后必须被拦下
		const symlink = join(app.uploads, "link.png");
		fs.symlinkSync(outsideFile, symlink);

		app.write({
			text: "三个都不该读",
			attachments: [
				{ path: outsideFile, mimeType: "image/png" },
				{ path: traversal, mimeType: "image/png" },
				{ path: symlink, mimeType: "image/png" },
			],
		});
		await app.start();

		assert.equal(app.sent.length, 1, "整条消息照常投递，不能因为附件被 .bad");
		const { content } = app.sent[0];
		assert.equal(typeof content, "string", "失败条目只降级为正文引用，content 仍是字符串");
		for (const ref of [outsideFile, traversal, symlink]) {
			assert.ok(content.includes(`[附件] ${ref}`), `正文应含降级引用 ${ref}`);
		}
		const errorLog = readFileSync(join(app.mailbox, "logs", "error.log"), "utf8");
		assert.match(errorLog, /"where":"attachment"/, "降级必须记 logs/error.log");
		assert.match(errorLog, /"reason":"outside-allowlist"/, "白名单失败要有 reason");
	} finally {
		app.cleanup();
		restoreEnv(saved);
	}
});

test("单个附件超过上限（PI_MAILBOX_MAX_ATTACHMENT_BYTES）：降级为正文引用，不进 content 数组", async () => {
	const saved = saveEnv();
	process.env.PI_MAILBOX_MAX_ATTACHMENT_BYTES = "1024";
	const app = await boot();
	try {
		const big = join(app.uploads, "big.png");
		const fd = fs.openSync(big, "w");
		fs.ftruncateSync(fd, 1025);
		fs.closeSync(fd);
		app.write({ text: "大图", attachments: [{ path: big, mimeType: "image/png" }] });
		await app.start();

		const { content } = app.sent[0];
		assert.equal(typeof content, "string");
		assert.equal(content, `【pi:mailbox】 大图\n[附件] ${big}`);
		assert.match(readFileSync(join(app.mailbox, "logs", "error.log"), "utf8"), /"reason":"too-large"/);
	} finally {
		app.cleanup();
		restoreEnv(saved);
	}
});

test("无 attachments 字段：调用形状与改动前完全一致（纯字符串 + deliverAs）", async () => {
	const saved = saveEnv();
	const app = await boot();
	try {
		app.write({ text: "普通消息" });
		await app.start();

		assert.equal(app.sent.length, 1);
		assert.equal(app.sent[0].content, "【pi:mailbox】 普通消息", "信箱来的话带来源标签：和用户自己敲的话机械可分");
		assert.equal(typeof app.sent[0].content, "string");
		assert.deepEqual(app.sent[0].options, { deliverAs: "steer" });
	} finally {
		app.cleanup();
		restoreEnv(saved);
	}
});

test("mailbox-send --attach / --attach-mime 把路径写进 attachments（不写二进制）", () => {
	const saved = saveEnv();
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-send-attach-"));
	try {
		process.env.PI_MAILBOX_DIR = root;
		mkdirSync(join(root, "presence"), { recursive: true });
		writeFileSync(
			join(root, "presence", `${process.pid}.json`),
			JSON.stringify({ pid: process.pid, cwd: "/repo", heartbeatAt: new Date().toISOString(), boot: false }),
		);
		const photo = join(root, "photo.png");
		writeFileSync(photo, Buffer.from("png-bytes"));
		execFileSync(process.execPath, [MAILBOX_SEND, "--pid", String(process.pid), "--attach", photo, "--attach-mime", "image/png", "看图"], {
			env: { ...process.env, PI_MAILBOX_DIR: root },
			stdio: ["ignore", "ignore", "pipe"],
		});
		const inbox = join(root, "inbox", String(process.pid));
		const file = fs.readdirSync(inbox).find((name) => name.endsWith(".json"));
		const payload = JSON.parse(readFileSync(join(inbox, file), "utf8"));
		assert.equal(payload.text, "看图");
		assert.deepEqual(payload.attachments, [{ path: photo, name: "photo.png", mimeType: "image/png" }]);
		assert.equal("data" in payload.attachments[0], false, "只写路径，不传二进制");
	} finally {
		rmSync(root, { recursive: true, force: true });
		restoreEnv(saved);
	}
});

test("uploadsDirs：HOME trim 后优先（与 kit homeDir/agentDir 同口径）", () => {
	const env = { HOME: "  /tmp/pi-uploads-home  " };
	assert.deepEqual(uploadsDirs(env), [join("/tmp/pi-uploads-home", ".pi", "agent", "uploads")]);
});

test("uploadsDirs：HOME 空白串按未设，回退 os.homedir()", () => {
	const env = { HOME: "   " };
	assert.deepEqual(uploadsDirs(env), [join(homedir(), ".pi", "agent", "uploads")]);
});

test("uploadsDirs：旧 PI_HUB_UPLOAD_DIR 不再被读（设了也回默认根）", () => {
	const env = { HOME: "  /tmp/pi-upload-env-home  ", PI_HUB_UPLOAD_DIR: "~/uploads" };
	assert.deepEqual(uploadsDirs(env), [join("/tmp/pi-upload-env-home", ".pi", "agent", "uploads")]);
});


test("设了 PI_MAILBOX_UPLOAD_DIRS：按 path.delimiter 支持多根，默认根不再算", async () => {
	const saved = saveEnv();
	const app = await boot();
	try {
		const rootA = join(app.base, "upload-a");
		const rootB = join(app.base, "upload-b");
		const legacyRoot = join(app.base, "legacy-uploads");
		mkdirSync(rootA, { recursive: true });
		mkdirSync(rootB, { recursive: true });
		mkdirSync(legacyRoot, { recursive: true });
		process.env.PI_MAILBOX_UPLOAD_DIRS = `${rootA}${delimiter}${rootB}`;

		const a = join(rootA, "a.png");
		const b = join(rootB, "b.png");
		const legacyFile = join(legacyRoot, "legacy.png");
		writeFileSync(a, Buffer.from([0x89, 0x50, 0x4e, 0x47, 4]));
		writeFileSync(b, Buffer.from([0x89, 0x50, 0x4e, 0x47, 5]));
		writeFileSync(legacyFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 6]));

		app.write({
			text: "多根",
			attachments: [
				{ path: a, mimeType: "image/png" },
				{ path: b, mimeType: "image/png" },
				{ path: legacyFile, mimeType: "image/png" },
			],
		});
		await app.start();

		const { content } = app.sent[0];
		assert.ok(Array.isArray(content));
		const images = content.filter((part) => part.type === "image").map((part) => part.data);
		assert.deepEqual(images, [readFileSync(a).toString("base64"), readFileSync(b).toString("base64")]);
		assert.match(content[0].text, new RegExp(`\\[附件\\] ${legacyFile}`), "新白名单之外的上传根必须降级");
	} finally {
		app.cleanup();
		restoreEnv(saved);
	}
});

test("uploadsDirs：PI_MAILBOX_UPLOAD_DIRS 优先于默认根与旧 hub env，逐项 trim/展开 ~/resolve", () => {
	const env = {
		HOME: "  /tmp/pi-upload-dirs-home  ",
		PI_MAILBOX_UPLOAD_DIRS: ` ~/uploads-a ${delimiter} /tmp/upload-b `,
		PI_HUB_UPLOAD_DIR: "/tmp/legacy-hub",
	};
	assert.deepEqual(uploadsDirs(env), [join("/tmp/pi-upload-dirs-home", "uploads-a"), "/tmp/upload-b"]);
});

test("uploadsDirs：PI_MAILBOX_UPLOAD_DIRS 全空白/空项时回退默认根（不再回退旧 hub env）", () => {
	const empty = { HOME: "/tmp/pi-upload-dirs-empty", PI_MAILBOX_UPLOAD_DIRS: ` ${delimiter} `, PI_HUB_UPLOAD_DIR: "/tmp/legacy-fallback" };
	assert.deepEqual(uploadsDirs(empty), [join("/tmp/pi-upload-dirs-empty", ".pi", "agent", "uploads")]);
	const fallback = { HOME: "/tmp/pi-upload-dirs-default", PI_MAILBOX_UPLOAD_DIRS: "   " };
	assert.deepEqual(uploadsDirs(fallback), [join("/tmp/pi-upload-dirs-default", ".pi", "agent", "uploads")]);
});
