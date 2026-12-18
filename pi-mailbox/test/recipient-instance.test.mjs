// 收件实例校验（契约 §2 语义 10，2026-12-11 L1）：`wrongRecipientReason()` + `.wrong-recipient` 扣件。
//
// 问题（2026-12-11 事故的读侧半边）：信箱按 `inbox/<pid>/` 分箱，而 `/new`、`/fork` 是**同 pid 换实例** ——
// 旧实例留下的件（以及任何按 pid 投的件）会照投给新实例，`expiresAt` 是唯一原有的闸，而 `mailbox-send`
// 从不写它。写方现在按发件时刻的名册盖 `toPid` / `toSessionId` / `toLabel`，读方据此判「是不是给我的」。
//
// 本文件钉住：
//   1. **阴性控制 a（R1）**：`toSessionId` 是别的实例 ⇒ 不投、改名 `.wrong-recipient`、`dropped.log` 有 reason；
//   2. **阴性控制 b（R6）**：显式目标必须收到，`--id` 重投只投一次（盘上 2 份、上下文 1 条）；
//   3. fail-open：没有 `to*`（旧写方）/ 名册缺 `sessionId` 或 `labels` ⇒ 照投，零回归；
//   4. `/new` 换实例（R7）与运行期 kill switch（R8）；
//   5. 证据文件 `.wrong-recipient` 进 gc 保留期（R9）；presence 新字段不破坏自检（R10）与 `--list --json`（R11）；
//   6. **滚动升级的另一半（R12）**：新写方的件（带 `to*`）被一份不识别这些字段的旧读取逻辑照投 —— 不丢件、不抛。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { writePresenceFile } from "pi-session-registry/lib";

import { selfCheckMailbox } from "../index.ts";
import { collectInboxGarbage } from "../src/gc.ts";

const MAILBOX_SEND = fileURLToPath(new URL("../bin/mailbox-send", import.meta.url));
/** 信箱投递面的统一来源标签（`pi-plugin-kit` 的 notify tag）：未带标签的件由 pi-mailbox 加。 */
const M = (t) => `【pi:mailbox】 ${t}`;

/**
 * 装一份全新模块实例（`state` 是模块级的）+ 假宿主；`PI_MAILBOX_DIR` 指到临时目录。
 * `sessionId` 可换（`/new` 换实例就是换 ctx 的 sessionId），`labels` 直接预写进名册夹具
 * （2026-12-18 起名册由 `pi-session-registry` 写，mailbox 只读；夹具用库的 `writePresenceFile()` 模拟写方）。
 */
async function boot({ sessionId = "sid-A", labels, guard } = {}) {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-inst-"));
	const prev = {
		dir: process.env.PI_MAILBOX_DIR,
		labels: process.env.PI_MAILBOX_LABELS,
		guard: process.env.PI_MAILBOX_INSTANCE_GUARD,
	};
	process.env.PI_MAILBOX_DIR = root;
	if (labels) process.env.PI_MAILBOX_LABELS = labels.join(",");
	else delete process.env.PI_MAILBOX_LABELS;
	if (guard !== undefined) process.env.PI_MAILBOX_INSTANCE_GUARD = guard;
	const mod = await import(`../index.ts?t=${Math.random()}`);
	let sid = sessionId;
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
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: "/tmp/project",
		sessionManager: { getSessionId: () => sid, getSessionFile: () => null, getCwd: () => "/tmp/project" },
		isIdle: () => true,
		ui: { notify: () => undefined },
	};
	mod.default(pi);
	const inboxDir = join(root, "inbox", String(process.pid));
	/** 写名册夹具（模拟 `pi-session-registry` writer）：labels/sessionId 与真机同形，mailbox 只读。 */
	const seedPresence = () => {
		writePresenceFile(
			process.pid,
			{
				pid: process.pid,
				contractVersion: 2,
				sessionId: sid,
				cwd: "/tmp/project",
				mode: "tui",
				boot: false,
				busy: false,
				heartbeatAt: new Date().toISOString(),
				...(labels ? { labels: labels.map((label) => label.toLowerCase()), labelSource: "env" } : {}),
			},
			root,
		);
	};
	seedPresence();
	/** 跑一次 `session_start`（= 一次 drain）；`nextSid` 用来模拟 `/new` 换实例。 */
	const start = (reason = "startup", nextSid) => {
		if (nextSid) sid = nextSid;
		seedPresence();
		return handlers.session_start({ reason }, ctx);
	};
	const close = () => {
		handlers.session_shutdown?.({ reason: "test-close" });
		if (prev.dir === undefined) delete process.env.PI_MAILBOX_DIR;
		else process.env.PI_MAILBOX_DIR = prev.dir;
		if (prev.labels === undefined) delete process.env.PI_MAILBOX_LABELS;
		else process.env.PI_MAILBOX_LABELS = prev.labels;
		if (prev.guard === undefined) delete process.env.PI_MAILBOX_INSTANCE_GUARD;
		else process.env.PI_MAILBOX_INSTANCE_GUARD = prev.guard;
		rmSync(root, { recursive: true, force: true });
	};
	return { root, inboxDir, sent, start, close, currentSid: () => sid };
}

function seed(inboxDir, name, payload) {
	mkdirSync(inboxDir, { recursive: true });
	writeFileSync(join(inboxDir, name), JSON.stringify({ ts: new Date().toISOString(), ...payload }));
}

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

test("R1 阴性控制 a：toSessionId 是别的实例 ⇒ 不投、改名 .wrong-recipient、dropped.log reason=wrong-instance", async () => {
	const mailbox = await boot({ sessionId: "sid-A" });
	try {
		await mailbox.start(); // 名册先落盘（drain 从名册读 labels；sessionId 现取自 ctx）
		seed(mailbox.inboxDir, "100-a.json", { text: "给上一实例的", from: "mailbox-send", toPid: process.pid, toSessionId: "sid-B" });
		await mailbox.start();
		assert.deepEqual(mailbox.sent, [], "别的实例的件绝不能进本上下文");
		assert.deepEqual(readdirSync(mailbox.inboxDir), ["100-a.json.wrong-recipient"], "扣件留证（可人工 mv 回去重投）");
		const dropped = logLines(mailbox.root, "dropped").filter((line) => line.reason === "wrong-instance");
		assert.equal(dropped.length, 1, "扣件必须留痕");
		assert.equal(dropped[0].file, "100-a.json");
		assert.equal(dropped[0].toSessionId, "sid-B");
		assert.equal(dropped[0].selfSessionId, "sid-A", "日志里要能一眼看出「给谁 vs 我是谁」");
		assert.equal(dropped[0].sha12, sha12("给上一实例的"));
	} finally {
		mailbox.close();
	}
});

test("R2 toSessionId 就是本实例 ⇒ 照投（阴性控制的反面：校验不许误伤）", async () => {
	const mailbox = await boot({ sessionId: "sid-A" });
	try {
		await mailbox.start();
		seed(mailbox.inboxDir, "100-a.json", { text: "给本实例的", from: "mailbox-send", toPid: process.pid, toSessionId: "sid-A" });
		await mailbox.start();
		assert.deepEqual(mailbox.sent, [M("给本实例的")]);
		assert.deepEqual(readdirSync(mailbox.inboxDir), [], "投出去就删件（不留证据文件）");
	} finally {
		mailbox.close();
	}
});

test("R3 旧写方形（无 toPid/toSessionId/toLabel）⇒ fail-open 照投（零回归）", async () => {
	const mailbox = await boot({ sessionId: "sid-A" });
	try {
		await mailbox.start();
		seed(mailbox.inboxDir, "100-a.json", { text: "老脚本写的", from: "wrapup.sh" });
		await mailbox.start();
		assert.deepEqual(mailbox.sent, [M("老脚本写的")], "缺字段 = 判不了 ⇒ 不猜，照投");
		assert.deepEqual(logLines(mailbox.root, "dropped"), []);
	} finally {
		mailbox.close();
	}
});

test("R4 toPid ≠ 本进程 pid（件被塞进了错的箱子）⇒ 不投、reason=wrong-pid", async () => {
	const mailbox = await boot({ sessionId: "sid-A" });
	try {
		await mailbox.start();
		seed(mailbox.inboxDir, "100-a.json", { text: "塞错箱子", from: "manual", toPid: process.pid + 1 });
		await mailbox.start();
		assert.deepEqual(mailbox.sent, []);
		assert.deepEqual(readdirSync(mailbox.inboxDir), ["100-a.json.wrong-recipient"]);
		assert.equal(logLines(mailbox.root, "dropped").filter((line) => line.reason === "wrong-pid").length, 1);
	} finally {
		mailbox.close();
	}
});

test("R5 toLabel：本会话 labels 不含它 ⇒ not-for-me；含它 ⇒ 投（也覆盖名册缺 labels 的 fail-open）", async () => {
	const other = await boot({ sessionId: "sid-A", labels: ["lane:L2"] });
	try {
		await other.start();
		seed(other.inboxDir, "100-a.json", { text: "给 L1 的", from: "mailbox-send", toPid: process.pid, toLabel: "lane:L1" });
		await other.start();
		assert.deepEqual(other.sent, [], "标签不符 = 不是给我的");
		assert.deepEqual(readdirSync(other.inboxDir), ["100-a.json.wrong-recipient"]);
		assert.equal(logLines(other.root, "dropped").filter((line) => line.reason === "not-for-me").length, 1);
	} finally {
		other.close();
	}
	const mine = await boot({ sessionId: "sid-A", labels: ["lane:L1"] });
	try {
		await mine.start();
		seed(mine.inboxDir, "100-a.json", { text: "给 L1 的", from: "mailbox-send", toPid: process.pid, toLabel: "lane:L1" });
		await mine.start();
		assert.deepEqual(mine.sent, [M("给 L1 的")]);
	} finally {
		mine.close();
	}
	const legacy = await boot({ sessionId: "sid-A" }); // 名册没有 labels（滚动升级期的活进程）
	try {
		await legacy.start();
		seed(legacy.inboxDir, "100-a.json", { text: "老名册收 toLabel 件", from: "mailbox-send", toLabel: "lane:L1" });
		await legacy.start();
		assert.deepEqual(legacy.sent, [M("老名册收 toLabel 件")], "没有 labels 就判不了 ⇒ fail-open 照投");
	} finally {
		legacy.close();
	}
});

test("R6 阴性控制 b：显式目标必须收到，--id 重投只投一次（盘上 2 份、上下文 1 条）", async () => {
	const mailbox = await boot({ sessionId: "sid-A" });
	try {
		await mailbox.start(); // 名册（pid / sessionId）先落盘，CLI 才能解析出收件实例
		const send = () => {
			const res = spawnSync(process.execPath, [MAILBOX_SEND, "--pid", String(process.pid), "--id", "req-1", "重投测试"], {
				env: { ...process.env, PI_MAILBOX_DIR: mailbox.root, MAILBOX_FROM: "" },
				encoding: "utf8",
			});
			assert.equal(res.status, 0, res.stderr);
		};
		send();
		send(); // 写方重试/双击：同一 id 两份文件
		assert.equal(readdirSync(mailbox.inboxDir).filter((name) => name.endsWith(".json")).length, 2, "盘上确实两份");
		// pin 的实例钉必须是当前实例，否则阴性控制本身会被 R1 的闸扣掉（顺带守住写读两侧口径一致）
		const first = JSON.parse(readFileSync(join(mailbox.inboxDir, readdirSync(mailbox.inboxDir).sort()[0]), "utf8"));
		assert.equal(first.toSessionId, "sid-A");
		await mailbox.start();
		assert.deepEqual(mailbox.sent, [M("重投测试")], "同一个 id 只进上下文一次");
		assert.deepEqual(readdirSync(mailbox.inboxDir), [readdirSync(mailbox.inboxDir)[0]], "只剩一份副本证据");
		assert.match(readdirSync(mailbox.inboxDir)[0], /\.dropped$/, "副本按 duplicate-id 扣下留证");
		assert.equal(logLines(mailbox.root, "dropped").filter((line) => line.reason === "duplicate-id").length, 1);
		assert.equal(logLines(mailbox.root, "delivered").filter((line) => line.sha12 === sha12(M("重投测试"))).length, 1);
	} finally {
		mailbox.close();
	}
});

test("R7 /new 换实例：旧实例的件扣下，新实例的件照投（self 每轮现取，不许缓存）", async () => {
	const mailbox = await boot({ sessionId: "sid-A" });
	try {
		await mailbox.start();
		await mailbox.start("new", "sid-B"); // /new：同 pid 换实例
		seed(mailbox.inboxDir, "100-a.json", { text: "给 A 的", from: "mailbox-send", toSessionId: "sid-A" });
		await mailbox.start();
		assert.deepEqual(mailbox.sent, [], "换实例后旧实例的件不得投给新实例");
		assert.deepEqual(readdirSync(mailbox.inboxDir), ["100-a.json.wrong-recipient"]);
		seed(mailbox.inboxDir, "200-b.json", { text: "给 B 的", from: "mailbox-send", toSessionId: "sid-B" });
		await mailbox.start();
		assert.deepEqual(mailbox.sent, [M("给 B 的")], "新实例自己的件必须投到");
	} finally {
		mailbox.close();
	}
});

test("R8 PI_MAILBOX_INSTANCE_GUARD=0 ⇒ 校验整体关闭（运行期 kill switch，不用退版本）", async () => {
	const mailbox = await boot({ sessionId: "sid-A", guard: "0" });
	try {
		await mailbox.start();
		seed(mailbox.inboxDir, "100-a.json", { text: "别的实例的", from: "mailbox-send", toSessionId: "sid-B" });
		await mailbox.start();
		assert.deepEqual(mailbox.sent, [M("别的实例的")], "kill switch 生效时必须退回旧口径");
		assert.deepEqual(readdirSync(mailbox.inboxDir), []);
	} finally {
		mailbox.close();
	}
});

test("R9 .wrong-recipient 进 gc 证据保留期：8 天前 ⇒ 删除；新鲜 ⇒ 留", async () => {
	const mailbox = await boot({ sessionId: "sid-A" });
	try {
		mkdirSync(mailbox.inboxDir, { recursive: true });
		const staleFile = join(mailbox.inboxDir, "100-a.json.wrong-recipient");
		const freshFile = join(mailbox.inboxDir, "200-b.json.wrong-recipient");
		writeFileSync(staleFile, "{}");
		writeFileSync(freshFile, "{}");
		const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000);
		utimesSync(staleFile, eightDaysAgo, eightDaysAgo);
		const result = collectInboxGarbage(join(mailbox.root, "inbox"));
		assert.ok(result.removedFiles >= 1, "过期证据文件要被清（否则新后缀的文件永不回收）");
		assert.equal(existsSync(staleFile), false);
		assert.equal(existsSync(freshFile), true, "保留期内的证据文件不动（人工重投的窗口）");
	} finally {
		mailbox.close();
	}
});

test("R10 presence 缺 labels / 多一个未知字段 ⇒ 契约自检仍 ok、problems 为空", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-inst-check-"));
	try {
		mkdirSync(join(root, "presence"), { recursive: true });
		writeFileSync(
			join(root, "presence", `${process.pid}.json`),
			JSON.stringify({ pid: process.pid, cwd: "/repo", heartbeatAt: new Date().toISOString(), contractVersion: 2, futureField: { x: 1 } }),
		);
		const check = selfCheckMailbox(root);
		assert.equal(check.ok, true, `缺 labels 不是失败：${check.problems.join("；")}`);
		assert.deepEqual(check.problems, []);
		writeFileSync(
			join(root, "presence", `${process.pid}.json`),
			JSON.stringify({ pid: process.pid, cwd: "/repo", heartbeatAt: new Date().toISOString(), contractVersion: 2, labels: ["lane:L1"] }),
		);
		assert.deepEqual(selfCheckMailbox(root).problems, [], "带合法 labels 也不是失败");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("R11 mailbox-send --list --json：原样透出 labels/sessionId/startedAt，self 派生字段不变", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-inst-list-"));
	const child = spawn("sleep", ["60"], { stdio: "ignore" });
	const startedAt = "2026-12-11T03:59:40.102Z";
	try {
		mkdirSync(join(root, "presence"), { recursive: true });
		writeFileSync(
			join(root, "presence", `${child.pid}.json`),
			JSON.stringify({
				pid: child.pid,
				cwd: "/repo",
				heartbeatAt: new Date().toISOString(),
				boot: false,
				busy: false,
				sessionId: "sid-1",
				startedAt,
				mode: "rpc",
				labels: ["lane:L1", "role:reviewer"],
			}),
		);
		const res = spawnSync(process.execPath, [MAILBOX_SEND, "--list", "--json"], {
			env: { ...process.env, PI_MAILBOX_DIR: root },
			encoding: "utf8",
		});
		assert.equal(res.status, 0, res.stderr);
		const rows = JSON.parse(res.stdout);
		assert.equal(rows.length, 1);
		const row = rows[0];
		assert.deepEqual(row.labels, ["lane:L1", "role:reviewer"]);
		assert.equal(row.sessionId, "sid-1");
		assert.equal(row.startedAt, startedAt);
		assert.equal(row.mode, "rpc");
		assert.equal(typeof row.self, "boolean", "--list --json 的 self 仍是现算的派生字段（不落盘）");
		assert.deepEqual(Object.keys(row).filter((key) => key === "self"), ["self"]);
	} finally {
		child.kill();
		rmSync(root, { recursive: true, force: true });
	}
});

// ── 新写方 × 旧读方（滚动升级：旧插件进程还在跑）─────────────────────────────────────────
/**
 * 旧读方（v1 语义，`HEAD:pi-mailbox/src/delivery.ts`）：只认 text/from/ts/id/deliverAs/attachments，
 * 逐件 rename 认领 → 回调 → 删件；`toPid`/`toSessionId`/`toLabel` 这类未知键一律忽略（契约的「字段是加法」
 * 承诺）。这里按那份语义手写一份最小读方，用来证明新写方的件不会在旧进程手上丢/抛。
 */
function legacyDrain(inboxDir, send) {
	const names = existsSync(inboxDir) ? readdirSync(inboxDir).filter((name) => name.endsWith(".json")).sort() : [];
	const delivered = [];
	for (const name of names) {
		const claimed = join(inboxDir, `${name}.delivering`);
		fs.renameSync(join(inboxDir, name), claimed);
		const message = JSON.parse(readFileSync(claimed, "utf8"));
		if (typeof message?.text === "string") send(message.text, message.attachments, message.deliverAs ?? undefined);
		rmSync(claimed, { force: true });
		delivered.push(name);
	}
	return delivered;
}

test("R12 新写方 × 旧读方：带 toPid/toSessionId/toLabel 的件被旧读取逻辑照投（不丢件、不抛）", async () => {
	const mailbox = await boot({ sessionId: "sid-A", labels: ["lane:L1"] });
	try {
		await mailbox.start(); // 名册（sessionId / labels）先落盘，CLI 的 --to 才选得出人
		const res = spawnSync(process.execPath, [MAILBOX_SEND, "--to", "lane:L1", "新写方的件"], {
			env: { ...process.env, PI_MAILBOX_DIR: mailbox.root, MAILBOX_FROM: "" },
			encoding: "utf8",
		});
		assert.equal(res.status, 0, res.stderr);
		const names = readdirSync(mailbox.inboxDir).filter((name) => name.endsWith(".json"));
		assert.equal(names.length, 1, "写方落一件（不带 .delivering / .wrong-recipient 后缀）");
		const written = JSON.parse(readFileSync(join(mailbox.inboxDir, names[0]), "utf8"));
		// 前提断言：这份件确实带了旧读方「不认识」的三个键（否则本用例什么也没证明）
		assert.equal(written.toPid, process.pid);
		assert.equal(written.toSessionId, "sid-A");
		assert.equal(written.toLabel, "lane:l1");
		const sent = [];
		assert.doesNotThrow(() => legacyDrain(mailbox.inboxDir, (text) => sent.push(text)));
		assert.deepEqual(sent, ["新写方的件"], "未知字段不得让旧读方丢件或改正文");
		assert.deepEqual(readdirSync(mailbox.inboxDir), [], "旧读方按自己的语义消费完（它不懂 .wrong-recipient）");
		assert.deepEqual(logLines(mailbox.root, "dropped"), [], "旧读方不写新 reason");
	} finally {
		mailbox.close();
	}
});
