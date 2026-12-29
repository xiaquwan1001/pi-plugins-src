// 开机简报（units/boot + policy/boot-brief）的门禁：G1 阴性控制 / G2 越权 / G3 单次消费 / G4 认领优先。
//
// 口径（2026-12-08 两份只读复核定稿）：
//   - 只认 `PI_BOOT=1`（兼容旧别名 `PI_HUB_BOOT=1`）且 `reason==='startup'`；两条缺一都不注入（手开会话与同进程 /new 不许被灌简报）。
//   - 空 INBOX、空指针 ⇒ **什么都不投**（`criterion-self-proof`：空夹具必 SKIP 不得 PASS）。
//   - 认领（rename）在任何 await 之前完成：并发只有一个赢家；注入口拿不到「真投进去了」这个结果 ⇒ 认领不回滚
//     （原件留在状态根可人工找回，方向是「宁可少发，不可重发」）。
//   - INBOX 超龄（默认 24h）⇒ 归档后 `skip("inbox-stale")`：一星期前的「今天先做 X」比没指令更危险；
//     但 `pointers` 是工作面入口，**不连带丢**（A1-F1：陈旧指令归陈旧指令，指针照投，`boot-brief` 记
//     `inbox: "stale-archived"`）。
//   - `consumed/` 落状态根（`<autoRoot>/boot-consumed/<cwd slug>-<hash>/`），不污染项目 git status。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createBootHost, waitFor } from "./helpers.mjs";
import { bootConsumedRoot } from "pi-auto-core";
import { assembleBootBrief, headLines, parseBootPointers } from "../src/policy/boot-brief.ts";
import { BOOT_INBOX_STALE_MS, createBootBriefUnit } from "../src/units/boot/index.ts";

/** 造一个项目根：`.pi/boot/INBOX.md` 与 `.pi/boot/pointers` 按需写。 */
function makeProject({ inbox = null, pointers = null, files = {} } = {}) {
	const root = mkdtempSync(join(tmpdir(), "pi-auto-boot-"));
	const bootDir = join(root, ".pi", "boot");
	mkdirSync(bootDir, { recursive: true });
	if (inbox !== null) writeFileSync(join(bootDir, "INBOX.md"), inbox);
	if (pointers !== null) writeFileSync(join(bootDir, "pointers"), pointers);
	for (const [rel, body] of Object.entries(files)) {
		const file = join(root, rel);
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, body);
	}
	return root;
}

/** 单元级：注入收集 + 状态根隔离（`audit` 读 `PI_AUTO_AGENT_STATE`）。 */
function makeUnit(cwd, { env = { PI_HUB_BOOT: "1" }, inject, now = () => Date.now() } = {}) {
	const stateRoot = mkdtempSync(join(tmpdir(), "pi-auto-boot-state-"));
	const previous = process.env.PI_AUTO_AGENT_STATE;
	process.env.PI_AUTO_AGENT_STATE = stateRoot;
	const sent = [];
	const unit = createBootBriefUnit({
		inject:
			inject ??
			((text, options, at) => {
				sent.push({ text, options, at });
			}),
		env,
		now,
	});
	return {
		sent,
		stateRoot,
		call: (reason = "startup", at = cwd) => unit.onSessionStart({ reason }, at),
		audit: () => {
			const f = join(stateRoot, "audit.log");
			return existsSync(f) ? readFileSync(f, "utf8") : "";
		},
		restore: () => {
			if (previous === undefined) delete process.env.PI_AUTO_AGENT_STATE;
			else process.env.PI_AUTO_AGENT_STATE = previous;
			rmSync(stateRoot, { recursive: true, force: true });
		},
	};
}

// ---------- 策略层（纯函数） ----------

test("parseBootPointers：只认 path / path:N，拒绝对路径与 ..，N 夹到上限", () => {
	const { specs, dropped } = parseBootPointers(
		["# 注释", "", "TASKS/README.md", "docs/STATUS.md:5", "/etc/passwd", "../outside.md", "a.md:0", "b.md:9999"].join("\n"),
	);
	assert.deepEqual(
		specs.map((s) => [s.path, s.lines]),
		[
			["TASKS/README.md", 20],
			["docs/STATUS.md", 5],
			["b.md", 200],
		],
	);
	assert.equal(dropped, 3);
	assert.deepEqual(parseBootPointers(null), { specs: [], dropped: 0 });
});

test("headLines：按行取头部，末尾换行不多占一行；超长截断", () => {
	assert.equal(headLines("a\nb\nc\n", 2), "a\nb");
	assert.equal(headLines("a\nb\nc", 10), "a\nb\nc");
	assert.equal(headLines("a\nb", 0), "");
});

test("assembleBootBrief：空 inbox + 空指针 ⇒ null（不许发空消息）", () => {
	assert.equal(assembleBootBrief({ inbox: null, pointers: [] }), null);
	assert.equal(assembleBootBrief({ inbox: "   \n\n", pointers: [] }), null);
	assert.equal(
		assembleBootBrief({ inbox: "  ", pointers: [{ path: "a", lines: 1, text: "  \n" }] }),
		null,
	);
});

test("assembleBootBrief：inbox 与指针都在 ⇒ 两段都在，且带「不会重发」的说明", () => {
	const brief = assembleBootBrief({
		inbox: "今天先做 E-10 主题跟随",
		pointers: [{ path: "docs/STATUS.md", lines: 5, text: "r2 待办：1) …" }],
	});
	assert.match(brief, /一次性指令/);
	assert.match(brief, /不会重发/);
	assert.match(brief, /今天先做 E-10 主题跟随/);
	assert.match(brief, /--- docs\/STATUS\.md（前 5 行）---/);
	assert.match(brief, /先读 docs\/STATUS\.md 前 5 行/);
	assert.doesNotMatch(brief, /r2 待办/, "指针只发路径+行数，不内联正文");
});

// ---------- G1 阴性控制 ----------

test("G1 空 INBOX + 无指针 ⇒ 不投，审计 skip reason=no-brief", () => {
	const cwd = makeProject({ inbox: "   \n" });
	const u = makeUnit(cwd);
	try {
		u.call("startup");
		assert.equal(u.sent.length, 0);
		assert.match(u.audit(), /boot-brief skip/);
		assert.match(u.audit(), /no-brief/);
	} finally {
		u.restore();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("G1b 指针文件存在但每条都读不到 ⇒ 也不投", () => {
	const cwd = makeProject({ pointers: "missing/a.md\nmissing/b.md:3" });
	const u = makeUnit(cwd);
	try {
		u.call("startup");
		assert.equal(u.sent.length, 0);
		assert.match(u.audit(), /no-brief/);
	} finally {
		u.restore();
		rmSync(cwd, { recursive: true, force: true });
	}
});

// ---------- G2 越权 / 闸 ----------

test("G2 只有 PI_HUB=1（老 hub）⇒ 即使有 INBOX 也不投，审计 no-boot-flag", () => {
	const cwd = makeProject({ inbox: "不该被投" });
	const u = makeUnit(cwd, { env: { PI_HUB: "1" } });
	try {
		u.call("startup");
		assert.equal(u.sent.length, 0);
		assert.match(u.audit(), /no-boot-flag/);
	} finally {
		u.restore();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("G2b 普通终端会话（无 PI_HUB）⇒ 不投也不留审计噪声", () => {
	const cwd = makeProject({ inbox: "不该被投" });
	const u = makeUnit(cwd, { env: {} });
	try {
		u.call("startup");
		assert.equal(u.sent.length, 0);
		assert.equal(u.audit(), "");
	} finally {
		u.restore();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("G2c boot 位在但 reason 不是 startup（/new、/reload、fork）⇒ 不投", () => {
	const cwd = makeProject({ inbox: "不该被投" });
	const u = makeUnit(cwd);
	try {
		// `null` 代表「事件里没有 reason」（宿主的 startup 才有）；不能用 undefined，那会落到默认参数。
		for (const reason of ["new", "reload", "resume", "fork", null]) {
			u.call(reason);
		}
		assert.equal(u.sent.length, 0);
		assert.match(u.audit(), /not-startup/);
	} finally {
		u.restore();
		rmSync(cwd, { recursive: true, force: true });
	}
});

// ---------- G3 单次消费 ----------

test("G3 有 INBOX ⇒ 投一次、INBOX 已移走到状态根、再开一次不再投", () => {
	const cwd = makeProject({ inbox: "今天先做 A-05 地址栏同步" });
	const u = makeUnit(cwd);
	try {
		u.call("startup");
		assert.equal(u.sent.length, 1);
		assert.match(u.sent[0].text, /今天先做 A-05 地址栏同步/);
		assert.equal(u.sent[0].at, cwd);
		assert.deepEqual(u.sent[0].options, { deliverAs: "steer" });
		// 项目里不再有 INBOX；状态根里有已认领的一份
		assert.equal(existsSync(join(cwd, ".pi", "boot", "INBOX.md")), false);
		const consumed = readdirSync(bootConsumedRoot(cwd));
		assert.equal(consumed.length, 1);
		assert.match(consumed[0], /INBOX\.md$/);
		// 同状态根再开一次：没有 INBOX、没有指针 ⇒ no-brief，不重投
		u.call("startup");
		assert.equal(u.sent.length, 1);
		assert.match(u.audit(), /no-brief/);
	} finally {
		u.restore();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("G3b 指针每次开机都重读（工作面指针不是一次性）", () => {
	const cwd = makeProject({ pointers: "docs/STATUS.md:2", files: { "docs/STATUS.md": "第一行\n第二行\n第三行\n" } });
	const u = makeUnit(cwd);
	try {
		u.call("startup");
		u.call("startup");
		assert.equal(u.sent.length, 2);
		assert.match(u.sent[0].text, /先读 docs\/STATUS\.md 前 2 行/);
		assert.doesNotMatch(u.sent[0].text, /第一行|第二行|第三行/, "正文不进开机简报");
	} finally {
		u.restore();
		rmSync(cwd, { recursive: true, force: true });
	}
});

// ---------- G4 认领优先 + 回滚 ----------

test("G4 注入同步抛 ⇒ 认领不回滚：原件留在状态根，审计 inject-failed 带路径", () => {
	const cwd = makeProject({ inbox: "投不出去的指令" });
	const u = makeUnit(cwd, {
		inject: () => {
			throw new Error("session already shut down");
		},
	});
	try {
		u.call("startup");
		// 生产装配里 inject 是 waker 入队（不抛；真投递在 flush 且那里已 catch），所以这条回滚路径不可达。
		// 认领不回滚：rename 回去只会在「其实已经投了」时让下一次开机再投一遍。
		assert.equal(existsSync(join(cwd, ".pi", "boot", "INBOX.md")), false, "不回滚到项目里");
		assert.equal(readdirSync(bootConsumedRoot(cwd)).length, 1, "认领件留在状态根可人工找回");
		assert.match(u.audit(), /inject-failed/);
		assert.match(u.audit(), /consumedPath/);
	} finally {
		u.restore();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("G5 INBOX 超龄（>24h）⇒ 归档陈旧指令，但照投指针（A1-F1：指针是工作面入口，不能连带丢）", () => {
	const cwd = makeProject({
		inbox: "上周写的：今天先做 A",
		pointers: "docs/STATUS.md:2",
		files: { "docs/STATUS.md": "r2 待办：先看这里\n第二行不投\n" },
	});
	const u = makeUnit(cwd);
	try {
		const file = join(cwd, ".pi", "boot", "INBOX.md");
		const old = new Date(Date.now() - BOOT_INBOX_STALE_MS - 3_600_000);
		utimesSync(file, old, old);
		u.call("startup");
		assert.equal(u.sent.length, 1, "陈旧 INBOX + 有效指针 ⇒ 必须仍投一条（指针不能陪衬）");
		assert.match(u.sent[0].text, /先读 docs\/STATUS\.md 前 2 行/, "指针只发路径+行数");
		assert.doesNotMatch(u.sent[0].text, /r2 待办/, "指针正文不内联");
		assert.doesNotMatch(u.sent[0].text, /今天先做 A/, "陈旧指令不许当本轮任务投出去");
		assert.match(u.audit(), /inbox-stale/);
		assert.match(u.audit(), /"inbox":"stale-archived"/, "审计要能和「本来就没指令」区分开");
		assert.equal(existsSync(file), false, "陈旧件也要归档，否则每次开机重复判一次");
		assert.equal(readdirSync(bootConsumedRoot(cwd)).length, 1);
	} finally {
		u.restore();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("G5a 陈旧 INBOX + 无指针 ⇒ 归档后什么都不投（阴性对照）", () => {
	const cwd = makeProject({ inbox: "上周写的：今天先做 A" });
	const u = makeUnit(cwd);
	try {
		const file = join(cwd, ".pi", "boot", "INBOX.md");
		const old = new Date(Date.now() - BOOT_INBOX_STALE_MS - 3_600_000);
		utimesSync(file, old, old);
		u.call("startup");
		assert.equal(u.sent.length, 0, "没有指针就没有可投的东西");
		assert.match(u.audit(), /"reason":"no-brief"/);
		assert.match(u.audit(), /"inbox":"stale-archived"/);
	} finally {
		u.restore();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("G5b 阴性对照：1 小时内的 INBOX 照投（年龄闸不误伤新指令）", () => {
	const cwd = makeProject({ inbox: "刚写的：今天先做 B" });
	const u = makeUnit(cwd);
	try {
		const file = join(cwd, ".pi", "boot", "INBOX.md");
		const fresh = new Date(Date.now() - 3_600_000);
		utimesSync(file, fresh, fresh);
		u.call("startup");
		assert.equal(u.sent.length, 1);
		assert.match(u.sent[0].text, /今天先做 B/);
		assert.doesNotMatch(u.audit(), /inbox-stale/);
	} finally {
		u.restore();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("G5c 认领后重验年龄：预判旧件过期但 rename 前已换成新件 ⇒ 照投新指令", () => {
	const cwd = makeProject({ inbox: "旧指令（上周写的）" });
	const file = join(cwd, ".pi", "boot", "INBOX.md");
	const base = Date.now();
	const old = new Date(base - BOOT_INBOX_STALE_MS - 3_600_000);
	utimesSync(file, old, old);
	let calls = 0;
	const u = makeUnit(cwd, {
		now: () => {
			calls += 1;
			// 第 2 次 now() 发生在 claim() 里、rename 之前：模拟旧件被换成刚写的新件
			if (calls === 2) writeFileSync(file, "新指令（刚刚写的）");
			return base;
		},
	});
	try {
		u.call("startup");
		assert.equal(u.sent.length, 1, "认领到的新件必须照投（不能按旧件时间误判过期）");
		assert.match(u.sent[0].text, /新指令（刚刚写的）/);
		assert.doesNotMatch(u.sent[0].text, /旧指令（上周写的）/);
		assert.doesNotMatch(u.audit(), /inbox-stale/, "重验后不过期，不得记 inbox-stale");
		assert.equal(existsSync(file), false, "认领件仍已移走");
	} finally {
		u.restore();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("G4b 认领竞争：existsSync 之后文件被别人 rename 走 ⇒ 输家 skip claimed-by-other，不重投", () => {
	const cwd = makeProject({ inbox: "并发只能投一次" });
	const stateRoot = mkdtempSync(join(tmpdir(), "pi-auto-boot-state-"));
	const previous = process.env.PI_AUTO_AGENT_STATE;
	process.env.PI_AUTO_AGENT_STATE = stateRoot;
	const sent = [];
	const unit = createBootBriefUnit({
		inject: (text, options, at) => sent.push({ text, options, at }),
		env: { PI_HUB_BOOT: "1" },
		// 精确模拟「另一个实例在 existsSync 与 rename 之间赢下 CAS」：时钟回调里把文件抢走。
		now: () => {
			rmSync(join(cwd, ".pi", "boot", "INBOX.md"));
			return Date.parse("2026-12-08T00:00:00Z");
		},
	});
	try {
		unit.onSessionStart({ reason: "startup" }, cwd);
		assert.equal(sent.length, 0, "输家不许投");
		assert.match(readFileSync(join(stateRoot, "audit.log"), "utf8"), /claimed-by-other/);
		// 原件确实不在了（被赢家拿走），本地也没有再写回
		assert.equal(existsSync(join(cwd, ".pi", "boot", "INBOX.md")), false);
	} finally {
		if (previous === undefined) delete process.env.PI_AUTO_AGENT_STATE;
		else process.env.PI_AUTO_AGENT_STATE = previous;
		rmSync(stateRoot, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("G1c 开关位：PI_BOOT=1 注入；PI_HUB_BOOT=1 兼容别名仍注入；历史 id 标记不当开关位", () => {
	for (const env of [{ PI_BOOT: "1" }, { PI_HUB_BOOT: "1" }, { PI_BOOT: " 1 " }]) {
		const cwd = makeProject({ inbox: "通用开关位也投" });
		const u = makeUnit(cwd, { env });
		try {
			u.call("startup");
			assert.equal(u.sent.length, 1, `${JSON.stringify(env)} 应注入`);
			assert.match(u.sent[0].text, /通用开关位也投/);
		} finally {
			u.restore();
			rmSync(cwd, { recursive: true, force: true });
		}
	}
	for (const env of [{ PI_BOOT: "true" }, { PI_BOOT: "0" }, { PI_HUB_BOOT: "true" }, { PI_BOOT_SESSION_ID: "boot-1" }]) {
		const cwd = makeProject({ inbox: "不该投" });
		const u = makeUnit(cwd, { env });
		try {
			u.call("startup");
			assert.equal(u.sent.length, 0, `${JSON.stringify(env)} 不是开关位，不该注入`);
		} finally {
			u.restore();
			rmSync(cwd, { recursive: true, force: true });
		}
	}
});

// ---------- 装配面（走真实入口 + waker） ----------

test("装配：hub 开机会话收到简报，走的是 waker（不是另写投递路径）", async () => {
	const cwd = makeProject({ inbox: "装配面指令", pointers: "NOTES.md:1", files: { "NOTES.md": "指针一行\n第二行\n" } });
	const h = createBootHost({ cwd });
	process.env.PI_HUB_BOOT = "1";
	try {
		await h.boot({ reason: "startup" });
		assert.ok(await waitFor(() => h.woken().length > 0), "没有收到开机简报");
		const text = h.woken()[0].text;
		assert.match(text, /装配面指令/);
		assert.match(text, /先读 NOTES\.md 前 1 行/);
		assert.doesNotMatch(text, /指针一行|第二行/);
		assert.equal(h.woken()[0].opts.deliverAs, "steer");
	} finally {
		h.cleanup();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("装配：PI_BOOT=1（通用开关位）同样收到开机简报", async () => {
	const cwd = makeProject({ inbox: "通用 boot 简报" });
	const h = createBootHost({ cwd });
	process.env.PI_BOOT = "1";
	try {
		await h.boot({ reason: "startup" });
		assert.ok(await waitFor(() => h.woken().length > 0), "没有收到开机简报");
		assert.match(h.woken()[0].text, /通用 boot 简报/);
	} finally {
		h.cleanup();
		rmSync(cwd, { recursive: true, force: true });
	}
});
