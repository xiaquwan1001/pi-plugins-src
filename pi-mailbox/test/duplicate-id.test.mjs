// 幂等键 + 观测（2026-12-09 调查报告 §8 建议 1–3）：「同一段内容被 sendUserMessage 调两次」的低成本修法。
//
// 两个不变量：
//   1. **读方幂等**：只看 id；旧版 pi-auto 的 dedupeKey 不再阻止同文重投。
//   2. **观测**：`delivered.log` 每行带 `file` / `claimedPid` / `sha12`（同文本判等只能靠指纹：`text` 只存 200 字符），
//      `teardown.log` 透传宿主的 `event.reason`（原来恒写 "shutdown"，4490 行日志分不出场景）。
// 第三条（`.delivering` 文件名带认领 pid）见本文件末尾：gc 不再把活着的慢投递当死件放回。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { collectInboxGarbage, DELIVERING_ALIVE_MAX_MS, DELIVERING_STALE_MS } from "../src/gc.ts";

const MAILBOX_SEND = fileURLToPath(new URL("../bin/mailbox-send", import.meta.url));

/** 信箱投递面的统一来源标签（`pi-plugin-kit` 的 notify tag）：未带标签的件由 pi-mailbox 加。 */
const M = (t) => `【pi:mailbox】 ${t}`;

const ctxOf = {
	mode: "tui",
	hasUI: true,
	cwd: "/tmp/project",
	sessionManager: { getSessionId: () => "sid-dup", getSessionFile: () => "/tmp/s.jsonl", getCwd: () => "/tmp/project" },
	isIdle: () => true,
	ui: { notify: () => undefined },
};

/**
 * 装一份全新模块实例（`state` 是模块级的）+ 假宿主；`PI_MAILBOX_DIR` 指到临时目录。
 * 幂等台账与日志都按 `mailboxRoot()` 现取，所以 env 就够了（不需要重启进程/改 HOME）。
 */
async function boot() {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-dup-"));
	const prev = process.env.PI_MAILBOX_DIR;
	process.env.PI_MAILBOX_DIR = root;
	const mod = await import(`../index.ts?t=${Math.random()}`);
	const handlers = {};
	const sent = [];
	const pi = {
		on: (event, cb) => ((handlers[event] = cb), undefined),
		getSessionName: () => null,
		sendUserMessage: (text) => {
			sent.push(text);
			return undefined;
		},
		registerCommand: () => undefined,
	};
	mod.default(pi);
	const inboxDir = join(root, "inbox", String(process.pid));
	const close = () => {
		handlers.session_shutdown?.({ reason: "test-close" });
		if (prev === undefined) delete process.env.PI_MAILBOX_DIR;
		else process.env.PI_MAILBOX_DIR = prev;
		rmSync(root, { recursive: true, force: true });
	};
	return { root, handlers, sent, inboxDir, close };
}

function seed(inboxDir, name, payload) {
	mkdirSync(inboxDir, { recursive: true });
	writeFileSync(join(inboxDir, name), JSON.stringify({ ts: new Date().toISOString(), ...payload }));
}

/** 读一条日志（按行 JSON）；文件不存在 = 空数组。 */
function logLines(root, kind) {
	try {
		return readFileSync(join(root, "logs", `${kind}.log`), "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	} catch {
		return [];
	}
}

const sha12 = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 12);

/** 一个**确定已死**的 pid（跑完即退的子进程；比硬编码 999999 可靠）。 */
function exitedPid() {
	const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
	return new Promise((resolve) => child.on("exit", () => resolve(child.pid)));
}

test("幂等键 id：同一 id 分两次轮询 ⇒ 只投一次，第二次 dropped.log 记 duplicate-id（file/id/sha12）", async () => {
	const ctx = await boot();
	try {
		seed(ctx.inboxDir, "100-a.json", { text: "同一件事", from: "mailbox-send", id: "req-42" });
		await ctx.handlers.session_start?.({ reason: "startup" }, ctxOf);
		assert.deepEqual(ctx.sent, [M("同一件事")], "第一条照投（外面那层是信箱的来源标签）");

		seed(ctx.inboxDir, "200-b.json", { text: "同一件事", from: "mailbox-send", id: "req-42" });
		await ctx.handlers.session_start?.({ reason: "startup" }, ctxOf); // 第二次 drain = 下一轮轮询
		assert.deepEqual(ctx.sent, [M("同一件事")], "同一个 id 的副本必须不投（阴性控制：去掉台账查表 ⇒ 这里变 2 条）");
		assert.deepEqual(readdirSync(ctx.inboxDir), ["200-b.json.dropped"], "副本改名 .dropped 留证");

		const dropped = logLines(ctx.root, "dropped").filter((line) => line.reason === "duplicate-id");
		assert.equal(dropped.length, 1, "扣下必须留痕");
		assert.equal(dropped[0].file, "200-b.json");
		assert.equal(dropped[0].id, "req-42");
		assert.equal(dropped[0].sha12, sha12("同一件事"), "sha12 = sha256(text) 前 12 位（text 截断 200 字符，判等只能靠它）");

		const ledger = JSON.parse(readFileSync(join(ctx.root, "state", "delivered-ids.json"), "utf8"));
		assert.equal(typeof ledger.ids["req-42"], "number", "投递成功后 id 落进台账");
		assert.equal(ledger.version, 1);
	} finally {
		ctx.close();
	}
});

test("幂等键 id：同一批里两份同 id ⇒ 也只投一次（第二份等第一份投成才扣，失败则放回不丢）", async () => {
	const ctx = await boot();
	try {
		seed(ctx.inboxDir, "100-a.json", { text: "同一件事", from: "mailbox-send", id: "req-7" });
		seed(ctx.inboxDir, "200-b.json", { text: "同一件事", from: "mailbox-send", id: "req-7" });
		await ctx.handlers.session_start?.({ reason: "startup" }, ctxOf);
		assert.deepEqual(ctx.sent, [M("同一件事")]);
		assert.deepEqual(readdirSync(ctx.inboxDir), ["200-b.json.dropped"], "同批副本同样只留一份证据文件");
		assert.equal(logLines(ctx.root, "dropped").filter((line) => line.reason === "duplicate-id").length, 1);
	} finally {
		ctx.close();
	}
});

test("幂等键 id：不同 id 照投（不误伤同文本的正常重发）", async () => {
	const ctx = await boot();
	try {
		seed(ctx.inboxDir, "100-a.json", { text: "同一件事", from: "mailbox-send", id: "req-1" });
		await ctx.handlers.session_start?.({ reason: "startup" }, ctxOf);
		seed(ctx.inboxDir, "200-b.json", { text: "同一件事", from: "mailbox-send", id: "req-2" });
		await ctx.handlers.session_start?.({ reason: "startup" }, ctxOf);
		assert.deepEqual(ctx.sent, [M("同一件事"), M("同一件事")], "id 不同 = 两次独立的投递意图");
		assert.deepEqual(logLines(ctx.root, "dropped").filter((line) => line.reason === "duplicate-id"), []);
	} finally {
		ctx.close();
	}
});

test("升级旧台账：有效 id 仍拦副本，旧 keys 不拦同文不同 id；新提交只写 ids", async () => {
	const ctx = await boot();
	try {
		const timer = { text: "【pi:auto:timer】 到点", from: "pi-auto", kind: "timer", dedupeKey: "timer:/repo" };
		const now = Date.now();
		const file = join(ctx.root, "state", "delivered-ids.json");
		mkdirSync(join(ctx.root, "state"));
		writeFileSync(file, JSON.stringify({ version: 1, ids: { previous: now },
			keys: { [`pi-auto:timer:/repo:${sha12(timer.text)}`]: now } }));
		seed(ctx.inboxDir, "100.json", { ...timer, id: "previous" });
		seed(ctx.inboxDir, "200.json", { ...timer, id: "fresh" });
		await ctx.handlers.session_start({ reason: "startup" }, ctxOf);
		assert.deepEqual(ctx.sent, [timer.text]);
		assert.deepEqual(readdirSync(ctx.inboxDir), ["100.json.dropped"]);
		const saved = JSON.parse(readFileSync(file, "utf8"));
		assert.deepEqual(Object.keys(saved.ids).sort(), ["fresh", "previous"]);
		assert.equal("keys" in saved, false);

		seed(ctx.inboxDir, "300.json", { ...timer, id: "fresh", dedupeKey: "different", text: "changed" });
		await ctx.handlers.session_start({ reason: "resume" }, ctxOf);
		assert.deepEqual(ctx.sent, [timer.text], "跨批判重只看 id");
		assert.deepEqual(logLines(ctx.root, "dropped").map(row => [row.id, row.reason]),
			[["previous", "duplicate-id"], ["fresh", "duplicate-id"]]);
	} finally {
		ctx.close();
	}
});

test("无 id 的旧 timer 跨批同 key，同文或不同文都逐件投递", async () => {
	const ctx = await boot();
	try {
		const texts = ["第一次", "第二次", "第二次"];
		for (const [i, text] of texts.entries()) {
			seed(ctx.inboxDir, i + ".json", { text, from: "pi-auto", kind: "timer", dedupeKey: "timer:/repo" });
			await ctx.handlers.session_start({ reason: "startup" }, ctxOf);
		}
		assert.deepEqual(ctx.sent, texts.map(M));
		assert.deepEqual(readdirSync(ctx.inboxDir), []);
		assert.deepEqual(logLines(ctx.root, "dropped"), []);
	} finally {
		ctx.close();
	}
});

test("delivered.log 新字段：file/claimedPid/sha12（单条 = 字符串，合并批 = 文件名数组）", async () => {
	const ctx = await boot();
	try {
		seed(ctx.inboxDir, "300-single.json", { text: "单条正文", from: "mailbox-send" });
		await ctx.handlers.session_start?.({ reason: "startup" }, ctxOf);

		seed(ctx.inboxDir, "400-peer.json", { text: "A", from: "pi-peer-agent", id: "peer-agent:done:w:parent" });
		seed(ctx.inboxDir, "500-task.json", { text: "B", from: "taskboard", id: "taskboard:t:1:done:v2" });
		await ctx.handlers.session_start?.({ reason: "startup" }, ctxOf);
		assert.equal(ctx.sent.length, 2, "相邻完成回调合并成一条（单条那条 + 合并条）");

		const delivered = logLines(ctx.root, "delivered");
		assert.equal(delivered.length, 2);

		assert.equal(delivered[0].file, "300-single.json", "file = 这一条消费的 inbox 文件名（同文件重投 vs 两份文件靠它分开）");
		assert.equal(delivered[0].claimedPid, process.pid, "claimedPid = 认领它的进程（.delivering 文件名的 pid 段）");
		assert.equal(delivered[0].sha12, sha12(M("单条正文")), "sha12 算的是**真正投出去**的文本（含来源标签）");
		assert.equal(delivered[0].items, 1);

		assert.deepEqual(delivered[1].file, ["400-peer.json", "500-task.json"], "合并批列出全部被消费的文件");
		assert.equal(delivered[1].items, 2);
		assert.equal(delivered[1].sha12, sha12(ctx.sent[1]), "sha12 对注入的正文（合并批 = 合并后的正文）");
		assert.equal(delivered[1].chars, ctx.sent[1].length);
	} finally {
		ctx.close();
	}
});

test("teardown.log 透传宿主的 event.reason；没有 event 时退回 shutdown", async () => {
	const first = await boot();
	try {
		await first.handlers.session_start?.({ reason: "startup" }, ctxOf);
		first.handlers.session_shutdown({ reason: "reload" });
		const teardown = logLines(first.root, "teardown");
		assert.equal(teardown.length, 1);
		assert.equal(teardown[0].reason, "reload", "恒写 \"shutdown\" 的话 4490 行日志分不出 reload/quit/new/fork");
	} finally {
		first.close();
	}

	const second = await boot();
	try {
		await second.handlers.session_start?.({ reason: "startup" }, ctxOf);
		second.handlers.session_shutdown(); // 宿主没给 event
		assert.equal(logLines(second.root, "teardown")[0].reason, "shutdown");
	} finally {
		second.close();
	}
});

test("收件箱卫生：旧格式 .delivering 仍按 10 分钟放回；新格式认领 pid 活着不放回、死了立即放回", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-delivering-"));
	const prev = process.env.PI_MAILBOX_DIR;
	process.env.PI_MAILBOX_DIR = root; // requeued.log 的根现取 mailboxRoot()
	try {
		const deadPid = await exitedPid();
		const dir = join(root, "inbox", String(process.pid));
		mkdirSync(dir, { recursive: true });
		const files = {
			// 旧格式（无 pid）：11 分钟前 ⇒ 仍按原口径放回（滚动升级期旧进程写的就是这个）
			legacy: "100-legacy.json.delivering",
			// 新格式 + 认领者活着 + 11 分钟：活着的慢投递，不许放回（这正是「同一文件投两次」的成因）
			slow: `200-slow.json.${process.pid}.delivering`,
			// 新格式 + 认领者已死：立即放回（死者不可能再投）
			deadClaim: `300-dead.json.${deadPid}.delivering`,
			// 新格式 + 认领者活着 + 31 分钟（> 3× stale）：慢得离谱，按超时放回
			veryOld: `400-veryold.json.${process.pid}.delivering`,
		};
		for (const name of Object.values(files)) writeFileSync(join(dir, name), JSON.stringify({ text: "件", from: "wechat:x" }));
		const minutesAgo = (mins) => (Date.now() - mins * 60_000) / 1000;
		fs.utimesSync(join(dir, files.legacy), minutesAgo(11), minutesAgo(11));
		fs.utimesSync(join(dir, files.slow), minutesAgo(11), minutesAgo(11));
		fs.utimesSync(join(dir, files.veryOld), minutesAgo(31), minutesAgo(31));

		const result = collectInboxGarbage(join(root, "inbox"));
		assert.equal(result.requeued, 3, "旧格式 + 死认领者 + 超上限的活认领者：三条放回，活着的慢投递不动");
		assert.equal(existsSync(join(dir, "100-legacy.json")), true);
		assert.equal(existsSync(join(dir, "300-dead.json")), true);
		assert.equal(existsSync(join(dir, "400-veryold.json")), true);
		assert.equal(existsSync(join(dir, files.slow)), true, "认领者还活着的慢投递必须留在 .delivering（阴性控制：改回只看 mtime ⇒ 这条变红）");
		assert.deepEqual(
			readdirSync(dir).sort(),
			["100-legacy.json", "200-slow.json." + process.pid + ".delivering", "300-dead.json", "400-veryold.json"].sort(),
			"放回后的名字必须回到 x.json（不能把 pid 段留在文件名里）",
		);

		const requeued = logLines(root, "requeued");
		assert.equal(requeued.length, 3);
		const byFile = new Map(requeued.map((line) => [line.file, line]));
		assert.equal(byFile.get(files.deadClaim).claimedPid, deadPid, "claimedPid 取自文件名的 pid 段（不是 inbox 目录名）");
		assert.equal(byFile.get(files.deadClaim).dead, true);
		assert.equal(byFile.get(files.deadClaim).staleMs, DELIVERING_ALIVE_MAX_MS);
		assert.equal(byFile.get(files.veryOld).dead, false);
		assert.ok(byFile.get(files.veryOld).ageMs >= 30 * 60_000, `ageMs 是躺了多久，实际 ${byFile.get(files.veryOld).ageMs}`);
		assert.equal(byFile.get(files.legacy).claimedPid, process.pid, "旧格式没有 pid 段 ⇒ 退回 inbox 目录名");
		assert.equal(byFile.get(files.legacy).staleMs, DELIVERING_STALE_MS);
		assert.equal(byFile.has(files.slow), false, "不放回就不该有日志");
	} finally {
		if (prev === undefined) delete process.env.PI_MAILBOX_DIR;
		else process.env.PI_MAILBOX_DIR = prev;
		rmSync(root, { recursive: true, force: true });
	}
});

test("mailbox-send：--id 透传 + 成功回执带落盘路径与 id；--all 按 pid 去重（两个名册文件同 pid 只写一份）", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-send-id-"));
	const prev = process.env.PI_MAILBOX_DIR;
	process.env.PI_MAILBOX_DIR = root;
	try {
		const presenceDir = join(root, "presence");
		mkdirSync(presenceDir, { recursive: true });
		// 两份名册文件解析出**同一个 pid**（历史残留/异名文件）：--all 不给同一个会话写两份一样的消息
		for (const name of [`${process.pid}.json`, `0${process.pid}.json`]) {
			writeFileSync(
				join(presenceDir, name),
				JSON.stringify({ pid: process.pid, cwd: "/repo", heartbeatAt: new Date().toISOString(), boot: false }),
			);
		}
		const stdout = execFileSync(MAILBOX_SEND, ["--all", "--id", "req-cli-1", "--from", "test-suite", "一句话"], {
			env: { ...process.env, PI_MAILBOX_DIR: root, MAILBOX_FROM: "" },
			stdio: ["ignore", "pipe", "pipe"],
			encoding: "utf8",
		});
		const inbox = join(root, "inbox", String(process.pid));
		const written = readdirSync(inbox).filter((f) => f.endsWith(".json"));
		assert.equal(written.length, 1, `--all 必须按 pid 去重，实际写了 ${written.length} 份`);
		assert.match(stdout, new RegExp(`file=${join(inbox, written[0]).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), "回执要带落盘路径");
		assert.match(stdout, /id=req-cli-1/, "回执要带幂等键");

		const payload = JSON.parse(readFileSync(join(inbox, written[0]), "utf8"));
		assert.equal(payload.id, "req-cli-1", "--id 透传进 payload（读方据此去重）");
		assert.equal(payload.from, "test-suite");
		assert.equal(payload.text, "一句话");
	} finally {
		if (prev === undefined) delete process.env.PI_MAILBOX_DIR;
		else process.env.PI_MAILBOX_DIR = prev;
		rmSync(root, { recursive: true, force: true });
	}
});
