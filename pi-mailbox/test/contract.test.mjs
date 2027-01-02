// 跨包契约用例（docs/contract-mailbox.md, contractVersion: 2）：真实 CLI + 退役写方夹具。
// 守住逐件投递、旧交接隔离与到期判据。
// payload 形状冻结在 test/fixtures/writer-payloads.json（2026-12-09 审计 A4-F9）：两个退役写方的模块已删
// （pi-wechat-gateway/src/mailbox.ts、pi-session-follow/lib/mailbox.js），动态 import 只能永久 SKIP。
// 现役写方 mailbox-send 仍在本仓：下面的用例真跑一次 CLI，把它落盘的字段集与 fixture 对拍（写方改字段名/ts 口径必红）。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
	CONTRACT_VERSION,
	MAILBOX_API_VERSION,
	inboxRoot,
	isExpired,
	logsDir,
	mailboxRoot,
	planDelivery,
	presenceDir,
	rotateLog,
	selfCheckMailbox,
} from "../index.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/writer-payloads.json", import.meta.url));
const { payloads: frozenPayloads } = JSON.parse(readFileSync(FIXTURE, "utf8"));

const DEFAULT_ROOT = path.join(os.homedir(), ".pi", "agent", "mailbox");
const MAILBOX_SEND = fileURLToPath(new URL("../bin/mailbox-send", import.meta.url));

// 下面三个构造体只供 planDelivery() 的**语义**用例（需要可控的 ts/expiresAt）；
// 字段形状的真伪由「真对拍」用例守 —— 它调真实写方，写方改名必红。
const autoMessage = (over = {}) =>
	({
		text: "到点：把今天的 plan 收个尾",
		from: "pi-auto",
		kind: "timer",
		cwd: "/repo",
		dedupeKey: "today-abc123",
		ts: "2026-12-05T15:00:00Z",
		expiresAt: "2026-12-05T16:00:00Z",
		...over,
	});

const wechatMessage = (over = {}) =>
	({
		text: "微信：帮我看下这个报错",
		from: "wechat:repo",
		ts: "2026-12-05T15:00:05Z",
		expiresAt: "2026-12-06T03:00:05Z",
		...over,
	});

const followMessage = (over = {}) =>
	({
		text: "/follow 转发：停下来，先解释一下",
		from: "session-follow",
		ts: "2026-12-05T15:00:10Z",
		expiresAt: "2026-12-05T16:00:10Z",
		...over,
	});

/** 写一份可投递的名册（mailbox-send / sendToMailbox 都要求目标 pid 有活着的心跳）。 */
function writePresence(root, pid, cwd = "/repo") {
	mkdirSync(path.join(root, "presence"), { recursive: true });
	writeFileSync(
		path.join(root, "presence", `${pid}.json`),
		JSON.stringify({ pid, cwd, heartbeatAt: new Date().toISOString(), boot: false, busy: false, contractVersion: CONTRACT_VERSION }),
	);
}

/** 取 inbox 目录里新出现的那一条（写方自己命名，读回来即真实 payload）。 */
function newPayload(inbox, seen) {
	const fresh = readdirSync(inbox).filter((f) => f.endsWith(".json") && !seen.has(f));
	assert.equal(fresh.length, 1, `${inbox} 应恰好新增一条投递，实际 ${fresh.length}`);
	seen.add(fresh[0]);
	return JSON.parse(readFileSync(path.join(inbox, fresh[0]), "utf8"));
}

const ISO_UTC_MS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

test("信箱根：PI_MAILBOX_DIR > 默认（读方与写方同一口径；旧 env 别名已删除）", () => {
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "/tmp/mbx" }), "/tmp/mbx");
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "   ", HOME: os.homedir() }), DEFAULT_ROOT, "空白按未设");
	assert.equal(mailboxRoot({ HOME: os.homedir(), PI_AUTO_MAILBOX_DIR: "/tmp/a" }), DEFAULT_ROOT, "旧名不生效");
	assert.equal(mailboxRoot({ HOME: os.homedir(), PI_WECHAT_MAILBOX: "/tmp/w" }), DEFAULT_ROOT, "旧名不生效");
	assert.equal(mailboxRoot({}), DEFAULT_ROOT);
	// `~` 前缀两侧都展开（Python expanduser / TS homedir），否则同一个变量两边落点不同
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "~" }), os.homedir());
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "~/mbox" }), path.join(os.homedir(), "mbox"));
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "~someone/mbox" }), "~someone/mbox", "~user 形式不支持，原样返回");
	assert.equal(MAILBOX_API_VERSION, 2, "规范名（统一口径 <面>_API_VERSION）");
	assert.equal(CONTRACT_VERSION, MAILBOX_API_VERSION, "旧名 alias 必须与新名同值");
});

// 路径口径是函数、调用点现取（2026-12-07 审计 §2.4）：`const MAILBOX = mailboxRoot()` 那种模块级常量
// 一旦回潮，这条用例必红 —— 本文件的 import 在文件顶部就发生了，下面才改 env。
test("路径现取：import 之后再设 PI_MAILBOX_DIR 仍生效（不再有模块级目录常量）", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-late-env-"));
	const prev = process.env.PI_MAILBOX_DIR;
	try {
		process.env.PI_MAILBOX_DIR = root;
		assert.equal(mailboxRoot(), root);
		assert.equal(presenceDir(), path.join(root, "presence"), "名册目录跟着根现取");
		assert.equal(inboxRoot(), path.join(root, "inbox"), "收件箱根跟着根现取");
		assert.equal(logsDir(), path.join(root, "logs"), "日志目录跟着根现取");
		// 行为级：默认参数也现取（selfCheckMailbox() 会把三个子目录建在新根下）
		assert.deepEqual(selfCheckMailbox(), { ok: true, problems: [], notes: [] });
		assert.ok(existsSync(path.join(root, "presence")), "子目录必须建在改后的根下");
		assert.ok(existsSync(path.join(root, "inbox")));
		assert.ok(existsSync(path.join(root, "logs")));
	} finally {
		if (prev === undefined) delete process.env.PI_MAILBOX_DIR;
		else process.env.PI_MAILBOX_DIR = prev;
		rmSync(root, { recursive: true, force: true });
	}
});

test("写方 payload 形状：fixture 3 条 + mailbox-send 真跑对拍 → planDelivery() 原样逐条", () => {
	assert.equal(frozenPayloads.length, 3, "fixture 冻结的是 3 个写方各一条");
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-writers-"));
	const prevEnv = process.env.PI_MAILBOX_DIR;
	const pid = process.pid;
	try {
		process.env.PI_MAILBOX_DIR = root; // mailbox-send 读 process.env
		writePresence(root, pid);
		const inbox = path.join(root, "inbox", String(pid));
		const seen = new Set();

		// 现役写方 pi-mailbox/bin/mailbox-send（Node）：真跑一次投递，读它落盘的文件，与 fixture 对拍。
		// `--no-pin` 是「旧写方形」的显式口子（2026-12-11 起默认 --pin 会给件盖 toPid/toSessionId/toLabel，
		// 那是 fixture 之外的新字段，由 test/addressing-label.test.mjs 的 T4/T10 钉住）。
		const [sendFixture] = frozenPayloads;
		execFileSync(
			process.execPath,
			[MAILBOX_SEND, "--pid", String(pid), "--no-pin", "--from", sendFixture.message.from, sendFixture.message.text],
			{
				env: { ...process.env, PI_MAILBOX_DIR: root, MAILBOX_FROM: sendFixture.message.from },
				stdio: ["ignore", "ignore", "pipe"],
			},
		);
		const fromSend = newPayload(inbox, seen);
		assert.equal(fromSend.text, sendFixture.message.text);
		assert.equal(fromSend.from, sendFixture.message.from);
		assert.match(String(fromSend.ts), ISO_UTC_MS, "ts 与 TS 侧同口径：ISO-8601 UTC 毫秒 + Z");
		assert.equal("expiresAt" in fromSend, false, "mailbox-send 不写 expiresAt（fixture 同示）");
		assert.deepEqual(
			Object.keys(fromSend).sort(),
			Object.keys(sendFixture.message).sort(),
			"写方改字段名/增删字段 ⇒ 这里必红（先改 docs/contract-mailbox.md 再改 fixture）",
		);

		// 三条 payload（1 条真实落盘 + 2 条冻结的退役写方）→ 读方纯函数：普通件原样逐条
		const items = frozenPayloads.map((entry) => ({ file: entry.file, message: entry.message }));
		for (const item of items) {
			assert.match(String(item.message.ts), ISO_UTC_MS, `${item.file} 的 ts 口径`);
			if ("expiresAt" in item.message) assert.match(String(item.message.expiresAt), ISO_UTC_MS);
		}
		const plan = planDelivery(items);
		assert.equal(plan.dropped.length, 0, "一条都不该被扣");
		assert.equal(plan.merged, null, "普通件不合并");
		assert.deepEqual(
			plan.singles.map((it) => it.file),
			items.map((it) => it.file),
			"三条原样逐条投递，顺序不变",
		);
		assert.deepEqual(
			plan.singles.map((it) => it.message),
			items.map((it) => it.message),
			"payload 不被改写",
		);
	} finally {
		if (prevEnv === undefined) delete process.env.PI_MAILBOX_DIR;
		else process.env.PI_MAILBOX_DIR = prevEnv;
		rmSync(root, { recursive: true, force: true });
	}
});

// 审计 §3.2：旧写法 `stat → rename(file, file + ".1")` 在多进程同写时会覆盖别人刚轮转出的 `.1`
// （同一批证据丢一半）。现在 rename 到带 pid 的唯一名字，谁的都不踩。
test("日志轮转原子：rename 到 <log>.<pid>，不覆盖别人的 .1 / 别的进程的轮转文件", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-rotate-"));
	const file = path.join(root, "error.log");
	try {
		writeFileSync(file, "a".repeat(64));
		writeFileSync(`${file}.1`, "旧覆盖式轮转的残留");
		writeFileSync(`${file}.424242`, "别的进程轮转出来的（新鲜，要留）");
		rotateLog(file, 16);
		assert.equal(existsSync(file), false, "轮转后正式文件让位");
		assert.equal(readFileSync(`${file}.${process.pid}`, "utf8"), "a".repeat(64), "本轮内容落到 <log>.<pid>");
		assert.equal(existsSync(`${file}.1`), false, "旧覆盖式轮转的 .1 被清掉（不再半新半旧）");
		assert.equal(existsSync(`${file}.424242`), true, "别的进程的轮转文件不许被覆盖或顺手删");

		// 没超阈值：不动文件（否则每次 append 都在轮转）
		writeFileSync(file, "short");
		rotateLog(file, 16);
		assert.equal(readFileSync(file, "utf8"), "short");

		// 超过保留期的历史 <log>.<pid> 由轮转顺手清掉（否则每轮一份，无界长）
		const stale = `${file}.515151`;
		writeFileSync(stale, "old");
		const old = new Date(Date.now() - 30 * 86_400_000);
		utimesSync(stale, old, old);
		writeFileSync(file, "b".repeat(64));
		rotateLog(file, 16);
		assert.equal(existsSync(stale), false, "保留期外的历史轮转文件被清理");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("历史字段不参与批处理：同 key、相同或不同 ts 均按输入顺序保留", () => {
	const items = [
		{ file: "2.json", message: autoMessage({ text: "A" }) },
		{ file: "wx.json", message: wechatMessage() },
		{ file: "10.json", message: autoMessage({ text: "B" }) },
		{ file: "20.json", message: autoMessage({ text: "C", ts: "2026-12-05T15:01:40Z" }) },
	];
	assert.deepEqual(planDelivery(items), { singles: items, merged: null, dropped: [] });
});

test("计划只隔离 from + kind 同时匹配的旧交接；不合并或转移附件", () => {
	const legacy = { file: "old.json", message: autoMessage({ kind: "handoff", attachments: [{ path: "/tmp/old" }] }) };
	const byKind = { file: "kind.json", message: { from: "other", kind: "handoff", text: "保留" } };
	const byName = { file: "manual.json", message: { from: "pi-auto", text: legacy.message.text } };
	assert.deepEqual(planDelivery([byKind, legacy, byName], { PI_MAILBOX_DELIVER: "followUp" }), {
		singles: [byKind, byName], merged: null,
		dropped: [{ file: legacy.file, reason: "legacy-auto-handoff", attachments: 1 }],
	});
});

test("真实 mailbox-send --from pi-auto 和 MAILBOX_FROM 都是普通件，来源与正文不是交接凭据", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-from-"));
	const pid = process.pid;
	try {
		writePresence(root, pid);
		const inbox = path.join(root, "inbox", String(pid));
		const seen = new Set();
		const items = ["--steer", "--follow-up"].map((flag, i) => {
			const args = [MAILBOX_SEND, "--pid", String(pid), flag, "--id", "req-" + i];
			if (!i) args.push("--from", "pi-auto");
			execFileSync(process.execPath, [...args, "--", "【pi:auto:handoff】 测试正文"], {
				env: { HOME: root, PATH: process.env.PATH, PI_MAILBOX_DIR: root, MAILBOX_FROM: i ? "pi-auto" : "other" },
			});
			const message = newPayload(inbox, seen);
			assert.equal(message.from, "pi-auto");
			assert.equal(message.kind, undefined);
			assert.equal(message.deliverAs, i ? "followUp" : "steer");
			return { file: [...seen].at(-1), message };
		});
		assert.deepEqual(planDelivery(items), { singles: items, merged: null, dropped: [] });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("过期扣下：expiresAt 已过 ⇒ true；缺字段/解析不出 ⇒ 不过期（老写方不能被吞消息）", () => {
	const now = Date.parse("2026-12-05T17:00:00Z");
	assert.equal(isExpired(autoMessage({ expiresAt: "2026-12-05T16:00:00Z" }), now), true);
	assert.equal(isExpired(wechatMessage({ expiresAt: "2026-12-06T03:00:05Z" }), now), false);
	assert.equal(isExpired(followMessage({ expiresAt: "2026-12-05T16:00:10Z" }), now), true);
	assert.equal(isExpired({ text: "收尾：今晚的活干完了吗？" }, now), false, "mailbox-send 不写 expiresAt ⇒ 不过期");
	assert.equal(isExpired({ text: "x", expiresAt: "not-a-date" }, now), false);
	// 无时区的历史写法按本地时间解释（契约 §3）
	const localNoTz = "2020-01-01T00:00:00";
	assert.equal(isExpired({ text: "x", expiresAt: localNoTz }, Date.now()), true);
});

test("契约自检：目录可创建 + presence 可解析 + 版本一致；坏情况只返回问题，不抛", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-contract-"));
	try {
		const allAlive = () => true; // 名册自检只关心活 pid；这里用假 pid，所以注入「都活着」
		assert.deepEqual(selfCheckMailbox(root, CONTRACT_VERSION, allAlive), { ok: true, problems: [], notes: [] }, "空信箱：目录可创建即通过");
		const presenceDir = path.join(root, "presence");
		writeFileSync(
			path.join(presenceDir, "1234.json"),
			JSON.stringify({ pid: 1234, cwd: "/repo", heartbeatAt: "2026-12-05T15:00:00Z", contractVersion: CONTRACT_VERSION }),
		);
		const clean = selfCheckMailbox(root, CONTRACT_VERSION, allAlive);
		assert.equal(clean.ok, true);
		assert.deepEqual(clean.notes, [], "版本一致：连提示都不该有");

		// 不可解析 + 缺必填
		writeFileSync(path.join(presenceDir, "3456.json"), "{not json");
		writeFileSync(path.join(presenceDir, "4567.json"), JSON.stringify({ pid: 4567 }));
		const broken = selfCheckMailbox(root, CONTRACT_VERSION, allAlive);
		assert.equal(broken.ok, false);
		assert.match(broken.problems.join("\n"), /presence 不可解析: 3456\.json/);
		assert.match(broken.problems.join("\n"), /presence 缺必填字段\(cwd\/heartbeatAt\): 4567\.json/);

		// 目录不可创建（父路径是普通文件）：必须返回问题而不是抛
		const blocker = path.join(root, "blocker");
		writeFileSync(blocker, "");
		const uncreatable = selfCheckMailbox(path.join(blocker, "nested"), CONTRACT_VERSION, allAlive);
		assert.equal(uncreatable.ok, false);
		assert.ok(uncreatable.problems.some((p) => p.includes("目录不可创建")));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 版本漂移只算提示（不进 problems）
test("契约自检：缺 contractVersion（兼容期/旧写方）⇒ ok=true、problems 空、notes 有", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-oldwriter-"));
	try {
		const dir = path.join(root, "presence");
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, "1826412.json"), JSON.stringify({ pid: 1826412, cwd: "/repo", heartbeatAt: new Date().toISOString() }));
		const result = selfCheckMailbox(root, CONTRACT_VERSION, () => true);
		assert.equal(result.ok, true, "滚动升级期旧进程名册不是失败");
		assert.deepEqual(result.problems, []);
		assert.match(result.notes.join("\n"), /缺 contractVersion.*1826412\.json/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("契约自检：整数版本漂移（v=3 未来写方 / v=1 旧写方）⇒ ok=true、notes 有、problems 空", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-version-skew-"));
	try {
		const dir = path.join(root, "presence");
		mkdirSync(dir, { recursive: true });
		const beat = new Date().toISOString();
		writeFileSync(path.join(dir, "2345.json"), JSON.stringify({ pid: 2345, cwd: "/repo", heartbeatAt: beat, contractVersion: 3 }));
		writeFileSync(path.join(dir, "2346.json"), JSON.stringify({ pid: 2346, cwd: "/repo", heartbeatAt: beat, contractVersion: 1 }));
		const result = selfCheckMailbox(root, CONTRACT_VERSION, () => true);
		assert.equal(result.ok, true);
		assert.deepEqual(result.problems, []);
		assert.match(result.notes.join("\n"), /更新版本的插件.*2345\.json/);
		assert.match(result.notes.join("\n"), /旧写方.*2346\.json/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("契约自检：presence 不可解析 ⇒ ok=false（这是真失败）", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-unparseable-"));
	try {
		const dir = path.join(root, "presence");
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, "3456.json"), "{not json");
		const result = selfCheckMailbox(root, CONTRACT_VERSION, () => true);
		assert.equal(result.ok, false);
		assert.match(result.problems.join("\n"), /presence 不可解析: 3456\.json/);
		assert.deepEqual(result.notes, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("契约自检：contractVersion 有值但不是整数 ⇒ ok=false（真失败）", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-bad-version-"));
	try {
		const dir = path.join(root, "presence");
		mkdirSync(dir, { recursive: true });
		const beat = new Date().toISOString();
		writeFileSync(path.join(dir, "5678.json"), JSON.stringify({ pid: 5678, cwd: "/repo", heartbeatAt: beat, contractVersion: "1" }));
		writeFileSync(path.join(dir, "5679.json"), JSON.stringify({ pid: 5679, cwd: "/repo", heartbeatAt: beat, contractVersion: 1.5 }));
		const result = selfCheckMailbox(root, CONTRACT_VERSION, () => true);
		assert.equal(result.ok, false);
		assert.match(result.problems.join("\n"), /presence 契约版本不是整数\(1\): 5678\.json/);
		assert.match(result.problems.join("\n"), /presence 契约版本不是整数\(1\.5\): 5679\.json/);
		assert.deepEqual(result.notes, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
