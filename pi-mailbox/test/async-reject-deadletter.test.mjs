// 异步注入 reject ⇒ 死信（2026-12-09 用户裁定；调查报告 C5 / 残留 3）。
//
// 判据三条：
//   1. reject 的件改名 `<name>.json.rejected`，**不放回** `*.json` —— 宿主可能「已入队后又 reject」
//      （压缩期拒绝提交），放回原名就等于下一轮再投一遍，同一段内容进上下文两次。
//   2. `DrainDeps.onRejected(file, error)` 每件一次（合并批被拒时每份文件各一次），扩展据此弹 UI；
//      `logs/error.log` 那行带 `where:"sendUserMessage-async"` + `file` + `message`（不写正文）。
//   3. `.rejected` 与其它证据后缀同保留期（`GARBAGE_AGE_MS`）由 gc 清掉。
// 走 `drainInbox()` 直连（不经扩展）是为了把回调参数与「第二次 drain 不再 send」钉死在 seam 上。
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { drainInbox } from "../src/delivery.ts";
import { collectInboxGarbage, GARBAGE_AGE_MS } from "../src/gc.ts";

/** 装一个临时信箱根（`collectInboxGarbage()` 与日志都按 `mailboxRoot()` 现取）。 */
function mailbox() {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-rejected-"));
	const prev = process.env.PI_MAILBOX_DIR;
	process.env.PI_MAILBOX_DIR = root;
	const inboxDir = join(root, "inbox", String(process.pid));
	mkdirSync(inboxDir, { recursive: true });
	const close = () => {
		if (prev === undefined) delete process.env.PI_MAILBOX_DIR;
		else process.env.PI_MAILBOX_DIR = prev;
		rmSync(root, { recursive: true, force: true });
	};
	return { root, inboxDir, close };
}

function seed(inboxDir, name, payload) {
	writeFileSync(join(inboxDir, name), JSON.stringify({ ts: new Date().toISOString(), ...payload }));
}

function errorLines(root) {
	try {
		return readFileSync(join(root, "logs", "error.log"), "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	} catch {
		return [];
	}
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("drainInbox：异步 reject ⇒ 死信 .json.rejected、onRejected 收到 (file, error)、第二次 drain 不再 send", async () => {
	const box = mailbox();
	try {
		seed(box.inboxDir, "100-timer.json", { text: "【pi-auto 计时器】到点", from: "pi-auto", kind: "timer" });
		const rejection = new Error("host refused");

		// 第一次 drain：宿主「已入队后又 reject」（模拟返回值 rejected promise）。
		const rejected = [];
		const firstSends = [];
		const first = drainInbox({
			inboxDir: box.inboxDir,
			root: box.root,
			send: (text) => {
				firstSends.push(text);
				return Promise.reject(rejection);
			},
			onRejected: (file, error) => rejected.push({ file, error }),
		});
		assert.equal(first, 0, "异步投递未定论，本轮返回值不计入");
		await settle();

		assert.deepEqual(
			readdirSync(box.inboxDir),
			["100-timer.json.rejected"],
			"reject 的件只留死信证据（阴性控制：改回放回原名 ⇒ 这里变 100-timer.json）",
		);
		assert.equal(rejected.length, 1, "每件一次回调");
		assert.equal(rejected[0].file, "100-timer.json", "回调参数 1 = 该件原名");
		assert.equal(rejected[0].error, rejection, "回调参数 2 = 宿主给的原对象");
		const errors = errorLines(box.root).filter((line) => line.where === "sendUserMessage-async");
		assert.equal(errors.length, 1);
		assert.equal(errors[0].file, "100-timer.json");
		assert.match(errors[0].message, /host refused/);
		assert.equal(errors[0].text, undefined, "不写正文");

		// 第二次 drain（= 下一轮 4s 轮询）：死信不会被看见，所以一次 send 都不该再发生。
		const secondSends = [];
		drainInbox({
			inboxDir: box.inboxDir,
			root: box.root,
			send: (text) => {
				secondSends.push(text);
			},
		});
		await settle();
		assert.deepEqual(secondSends, [], "死信不放回 ⇒ 不重投（这是本条改动的唯一目的）");
		assert.equal(firstSends.length, 1, "总计只有 1 次 send");
	} finally {
		box.close();
	}
});

test("drainInbox：合并批被 reject ⇒ 每份文件各一个 .rejected + 各一次 onRejected（不是一个数组）", async () => {
	const box = mailbox();
	try {
		seed(box.inboxDir, "200-a.json", { text: "A", from: "pi-peer-agent", id: "peer-agent:done:w:parent" });
		seed(box.inboxDir, "300-b.json", { text: "B", from: "taskboard", id: "taskboard:t:1:done:v2" });
		const rejected = [];
		const sends = [];
		drainInbox({
			inboxDir: box.inboxDir,
			root: box.root,
			send: (text) => {
				sends.push(text);
				return Promise.reject(new Error("compaction in progress"));
			},
			onRejected: (file) => rejected.push(file),
		});
		await settle();

		assert.deepEqual(sends, ["【pi:mailbox】 A\n【pi:mailbox】 B"], "相邻完成回调合成一条投递");
		assert.deepEqual(readdirSync(box.inboxDir).sort(), ["200-a.json.rejected", "300-b.json.rejected"]);
		assert.deepEqual(rejected.sort(), ["200-a.json", "300-b.json"], "每份文件回调一次（file 定位到件）");
		const errors = errorLines(box.root).filter((line) => line.where === "sendUserMessage-async");
		assert.deepEqual(errors.map((line) => line.file).sort(), ["200-a.json", "300-b.json"]);
		assert.ok(
			errors.every((line) => /compaction in progress/.test(line.message)),
			"每行都带宿主给的原因",
		);
	} finally {
		box.close();
	}
});

// 2026-12-09 review F2：同批同 `id` 的 hold 副本不能在第一份异步 reject 后被放回 ——
// 放回就等于下一轮把**同一段正文**再发一遍（第一份可能已入队）。关键断言是第二轮 `send` 调用数 0。
test("drainInbox：同批同 id 的 hold 副本随第一份 reject 一起死信 ⇒ 第二轮 send 0 次", async () => {
	const box = mailbox();
	try {
		seed(box.inboxDir, "100-a.json", { id: "same-id", text: "同一段正文" });
		seed(box.inboxDir, "200-b.json", { id: "same-id", text: "同一段正文" });
		const firstSends = [];
		drainInbox({
			inboxDir: box.inboxDir,
			root: box.root,
			send: (text) => {
				firstSends.push(text);
				return Promise.reject(new Error("host refused"));
			},
		});
		await settle();

		assert.equal(firstSends.length, 1, "同批同 id 只发第一份");
		assert.deepEqual(
			readdirSync(box.inboxDir).sort(),
			["100-a.json.rejected", "200-b.json.rejected"],
			"两份都是死信（阴性控制：副本被放回 ⇒ 这里出现 200-b.json）",
		);

		const secondSends = [];
		drainInbox({
			inboxDir: box.inboxDir,
			root: box.root,
			send: (text) => {
				secondSends.push(text);
			},
		});
		await settle();
		assert.equal(secondSends.length, 0, "副本放回就会在这里重投 —— 这是本条改动的唯一目的");
		assert.equal(firstSends.length + secondSends.length, 1, "总计只有 1 次 send");
	} finally {
		box.close();
	}
});

// 2026-12-09 review P3：异步 reject 的 stale-ctx（换会话/重载）与同步抛错同口径 ——
// 件没进任何会话，放回让新会话还能收到；不能死信丢件。
test("drainInbox：异步 reject 是 stale-ctx ⇒ 放回 x.json、不死信、不 onRejected", async () => {
	const box = mailbox();
	try {
		seed(box.inboxDir, "300-handoff.json", { text: "给新会话的通知" });
		const rejected = [];
		let stale = 0;
		drainInbox({
			inboxDir: box.inboxDir,
			root: box.root,
			send: () => Promise.reject(new Error("stale after session replacement or reload")),
			onStaleContext: () => {
				stale += 1;
			},
			onRejected: (file) => rejected.push(file),
		});
		await settle();

		assert.deepEqual(readdirSync(box.inboxDir), ["300-handoff.json"], "件回到原件名，留给新会话");
		assert.deepEqual(rejected, [], "stale-ctx 不是投递失败，不弹失败通知");
		assert.equal(stale, 1, "扩展收到一次 onStaleContext（摘 timer / 名册）");
		assert.deepEqual(errorLines(box.root).filter((line) => line.where === "sendUserMessage-async"), []);
	} finally {
		box.close();
	}
});

test("gc：.rejected 与其它证据后缀同保留期（过期删、新鲜留）", () => {
	const box = mailbox();
	try {
		const old = join(box.inboxDir, "400-old.json.rejected");
		const fresh = join(box.inboxDir, "500-fresh.json.rejected");
		writeFileSync(old, "{}\n");
		writeFileSync(fresh, "{}\n");
		const oldSeconds = (Date.now() - GARBAGE_AGE_MS - 60_000) / 1000;
		fs.utimesSync(old, oldSeconds, oldSeconds);

		const result = collectInboxGarbage(join(box.root, "inbox"));
		assert.equal(result.removedFiles, 1, "只删过期的死信");
		assert.equal(existsSync(old), false);
		assert.equal(existsSync(fresh), true, "保留期内不能删（人要看得见失败现场）");
	} finally {
		box.close();
	}
});
