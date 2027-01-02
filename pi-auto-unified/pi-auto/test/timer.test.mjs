// pi-auto-timer 门禁（拆分自 pi-auto/test）：auto_timer 工具 / /timer 命令 / 计时器状态根与会话归属。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { bgIndexPath, procStartTime } from "pi-auto-core";
import { createHost, sleep, waitFor } from "./helpers.mjs";
import { MAX_TIMER_MS } from "../src/policy/timer.ts";
import { pruneDeadTimerFiles, readTimerFile, readTimers, timersPath } from "../src/units/timer/store.ts";

const TIMER_FILE = () => timersPath(process.pid);
const envelope = (entries) => ({ v: 2, pid: process.pid, procStart: procStartTime() ?? null, entries });
function writeTimerFile(value) {
	mkdirSync(dirname(TIMER_FILE()), { recursive: true });
	writeFileSync(TIMER_FILE(), JSON.stringify(value));
}
const entry = (id, extra = {}) => ({
	id,
	dueAt: Date.now() + 40,
	note: id,
	createdAt: new Date().toISOString(),
	source: "agent",
	cwd: "/tmp/proj-a",
	...extra,
});

test("off 后新排的 auto_timer 与 /timer 只落盘；on 后过期件各投一次", async (t) => {
	const h = createHost({ isIdle: () => false });
	t.after(() => h.cleanup());
	await h.boot();
	await h.callTool("auto_switch", { action: "off" });
	const result = await h.callTool("auto_timer", { action: "set", after: "50ms", note: "tool-note" });
	await sleep(150);
	await h.commands.timer.handler("50ms tui-note", h.ctx);
	await sleep(150);
	assert.deepEqual(h.woken(), []);
	assert.equal(readTimers().length, 2);
	assert.match(result.content[0].text, /off/);
	assert.match(h.notifies.at(-1).text, /off/);
	await h.callTool("auto_switch", { action: "on" });
	h.units.timer.reconcile();
	h.units.waker.flush();
	assert.equal(readTimers().length, 0);
	const text = h.woken().map(m => m.text).join("\n");
	for (const note of ["tool-note", "tui-note"]) assert.equal(text.split(note).length, 2);
});

test("MAX_TIMER_MS 上限 = 7 天", () => {
	assert.equal(MAX_TIMER_MS, 7 * 86_400_000);
});

test("索引落盘走 kit 原子写：不留 .tmp，`<pid>.json` 才是权威件", async () => {
	const h = createHost();
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "落盘" });
		assert.ok(existsSync(timersPath(process.pid)), "计时器必须落盘（换实例要重装）");
		assert.deepEqual(
			readdirSync(dirname(timersPath(process.pid))).filter((f) => f.endsWith(".tmp")),
			[],
			"原子写的中间件不能留下（kit 用 `<file>.<pid>.tmp` 并 rename）",
		);
		const bgDir = dirname(bgIndexPath(process.pid));
		if (existsSync(bgDir)) assert.deepEqual(readdirSync(bgDir).filter((f) => f.endsWith(".tmp")), []);
	} finally {
		h.cleanup();
	}
});


test("auto_timer：set 落盘、list 看得到、cancel 清掉；超过 7 天退回", async () => {
	const h = createHost();
	try {
		await h.boot();
		const set = await h.callTool("auto_timer", { action: "set", after: "2h", note: "看批" });
		assert.match(set.content[0].text, /计时器已排/);
		assert.equal(readTimers().length, 1);
		const list = await h.callTool("auto_timer", { action: "list" });
		assert.match(list.content[0].text, /看批/);
		const tooFar = await h.callTool("auto_timer", { action: "set", after: "8d" });
		assert.equal(tooFar.isError, true);
		await h.callTool("auto_timer", { action: "cancel", id: "all" });
		assert.equal(readTimers().length, 0);
	} finally {
		h.cleanup();
	}
});

test("auto_timer：同 cwd 默认只留一个；stack:true 才并存", async () => {
	const h = createHost();
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "1h", note: "A" });
		const r = await h.callTool("auto_timer", { action: "set", after: "2h", note: "B" });
		assert.match(r.content[0].text, /已替换/);
		assert.equal(readTimers().length, 1);
		await h.callTool("auto_timer", { action: "set", after: "3h", note: "C", stack: true });
		assert.equal(readTimers().length, 2);
	} finally {
		h.cleanup();
	}
});

test("计时器到点：投递带 cwd/kind，并从列表移除", async () => {
	const h = createHost();
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "30ms", note: "到点" });
		assert.ok(await waitFor(() => h.woken().some((m) => /计时器/.test(m.text))), "应投递 timer 消息");
		assert.match(h.woken().find((m) => /计时器/.test(m.text)).text, /到点/);
		assert.equal(readTimers().length, 0, "触发后从权威列表移除");
		assert.match(h.audit(), /timer-fired/);
	} finally {
		h.cleanup();
	}
});

test("同一 cwd 的两个计时器同批到点 ⇒ 收成一条消息但两段 note 都保留", async () => {
	const h = createHost({ wakeMs: "60" });
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "20ms", note: "A" });
		await h.callTool("auto_timer", { action: "set", after: "25ms", note: "B", stack: true });
		assert.ok(await waitFor(() => h.woken().length >= 1));
		await sleep(80);
		const timers = h.woken().filter((m) => /计时器/.test(m.text));
		assert.equal(timers.length, 1, "一次注入");
		assert.match(timers[0].text, /：A/, "先到点的 A 不被覆盖");
		assert.match(timers[0].text, /：B/, "后到点的 B 也在");
		assert.ok(timers[0].text.indexOf("：A") < timers[0].text.indexOf("：B"), "顺序确定（A 在 B 前）");
	} finally {
		h.cleanup();
	}
});

test("/timer 命令（TUI）：set / list / cancel 落同一份 timers/<pid>.json", async () => {
	const h = createHost();
	try {
		await h.boot();
		await h.commands.timer.handler("2h 看批", h.ctx);
		assert.equal(readTimers().length, 1);
		assert.match(h.notifies.at(-1).text, /计时器已排/);
		await h.commands.timer.handler("list", h.ctx);
		assert.match(h.notifies.at(-1).text, /看批/);
		await h.commands.timer.handler("cancel all", h.ctx);
		assert.equal(readTimers().length, 0);
	} finally {
		h.cleanup();
	}
});

test("重启会话：死 pid 的孤儿计时器文件被清掉", async () => {
	const h = createHost();
	try {
		await h.boot();
		const stateRoot = process.env.PI_AUTO_AGENT_STATE;
		mkdirSync(join(stateRoot, "timers"), { recursive: true });
		writeFileSync(timersPath(999_999), JSON.stringify([{ id: "dead", dueAt: Date.now() + 1e6, note: "x", createdAt: "" }]));
		assert.ok(existsSync(timersPath(999_999)));
		await h.boot();
		assert.equal(existsSync(timersPath(999_999)), false);
		assert.match(h.audit(), /timer-prune/);
	} finally {
		h.cleanup();
	}
});

test("timers 坏件：备份成 <pid>.json.bad + 审计 timers-corrupt（不再静默 []）", async () => {
	const h = createHost();
	try {
		await h.boot();
		mkdirSync(dirname(timersPath(process.pid)), { recursive: true });
		writeFileSync(timersPath(process.pid), "{ 这不是 JSON");
		assert.deepEqual(readTimers(), [], "坏件按「没有计时器」返回（不让整轮炸掉）");
		assert.equal(readFileSync(`${timersPath(process.pid)}.bad`, "utf8"), "{ 这不是 JSON", "坏件原件备份");
		assert.equal(existsSync(timersPath(process.pid)), false, "挪走而不是留下，下一次读不再重复告警");
		assert.match(h.audit(), /timers-corrupt/);
		// 阴性对照：干净文件不产生 timers-corrupt
		writeTimerFile(envelope([]));
		assert.deepEqual(readTimers(), []);
		assert.equal(h.audit().match(/timers-corrupt/g).length, 1, "只有那次坏件落审计");
	} finally {
		h.cleanup();
	}
});

test("off 清场只撤同 cwd 的计时器：TUI /timer（无 cwd）不连带撤", async () => {
	const h = createHost({ cwd: "/tmp/proj-a" });
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "agent 排的" });
		await h.commands.timer.handler("30m TUI 排的", h.ctx);
		assert.equal(readTimers().length, 2);
		await h.callTool("auto_switch", { action: "off" });
		const left = readTimers();
		assert.equal(left.length, 1, "无 cwd 的 TUI 计时器属于会话本身，收工不该撤");
		assert.equal(left[0].source, "tui");
	} finally {
		h.cleanup();
	}
});


test("死 pid 的 timers/<pid>.json.bad 在 session_start 被回收，活会话的保留（A1-F6）", async () => {
	const h = createHost();
	try {
		await h.boot();
		const root = dirname(timersPath(process.pid));
		mkdirSync(root, { recursive: true });
		const deadBad = join(root, "999997.json.bad");
		const liveBad = join(root, `${process.pid}.json.bad`);
		for (const file of [deadBad, liveBad]) writeFileSync(file, "{ 坏");
		await h.boot(); // timer.prune()
		assert.equal(existsSync(deadBad), false, "死会话的坏件没人回收过，会单调累积");
		assert.match(h.audit(), /"kind":"timers-bad-pruned","pid":999997/);
		assert.ok(existsSync(liveBad), "本进程的坏件留着供人工找回");
		// 阴性对照：判活函数说「活着」就一个都不删
		const otherBad = join(root, "999996.json.bad");
		writeFileSync(otherBad, "{ 坏");
		assert.equal(pruneDeadTimerFiles(() => true), 0);
		assert.ok(existsSync(otherBad));
	} finally {
		h.cleanup();
	}
});

// A1-F11：salvage 是读路径上的写副作用（底栏 `statusSegments` / `nextDue` 每次都调 `readTimers`）；
// rename 移不走时（权限/只读）以前每次重记一条 `timers-corrupt`。
test("坏件告警去重：rename 移不走时同一文件只告警一次（A1-F11）", async () => {
	const h = createHost();
	try {
		await h.boot();
		const file = timersPath(process.pid);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, "{ 这不是 JSON");
		rmSync(`${file}.bad`, { recursive: true, force: true });
		mkdirSync(`${file}.bad`); // 备份位被目录占住 ⇒ renameSync 必失败（只读/权限的等价物）
		writeFileSync(join(`${file}.bad`, "占位"), "x");
		assert.deepEqual(readTimers(), []);
		assert.deepEqual(readTimers(), []);
		assert.deepEqual(readTimers(), []);
		assert.equal((h.audit().match(/timers-corrupt/g) ?? []).length, 1, "读路径高频调用不许每次重记");
	} finally {
		h.cleanup();
	}
});


test("① 阴性控制：/new（无血缘）之后旧会话的计时器休眠——不叫醒、不删、计数同步", async () => {
	const a = createHost({ sessionId: "s1" });
	await a.boot({ reason: "startup" });
	const set = await a.callTool("auto_timer", { action: "set", after: "30ms", note: "旧会话的等待" });
	assert.ok(set.details.timer.sessionId, "v2 条目必须带归属");
	assert.equal(set.details.timer.origin, "session", "auto_timer 默认只属于本会话");
	await a.shutdown("new");

	// 同一 dir ⇒ 同一个 pid、同一个状态根，只是换了个会话实例（真实 /new 就是这样）。
	const b = createHost({ dir: a.dir, sessionId: "s2", cwd: "/tmp" });
	try {
		await b.boot({ reason: "new" });
		await sleep(200);
		assert.equal(b.woken().length, 0, "旧会话的计时器不许叫醒新会话");
		const timers = readTimers();
		assert.equal(timers.length, 1, "休眠不是删除：条目必须还在盘上");
		assert.equal(timers[0].sessionId, "s1", "归属不被改写（不是本会话的）");
		assert.match(b.audit(), /"kind":"timer-dormant"/);
		// 读侧口径同步：count / nextDue / 底栏 / pending 都不数别人的件。
		const status = await b.callTool("auto_switch", { action: "status" });
		assert.match(status.content[0].text, /计时器=0/, "status 只数本会话的等待件");
		assert.ok(!/tm\d/.test(b.status["pi-auto"] ?? ""), "底栏不该出现别人的计时器段");
		const list = await b.callTool("auto_timer", { action: "list" });
		assert.match(list.content[0].text, /另休眠 1 条/);
	} finally {
		b.cleanup();
	}
});

test("② 对照：/reload（同一 sessionId）必须照样叫醒——别把 reload 一起打死", async () => {
	const a = createHost({ sessionId: "s1" });
	await a.boot({ reason: "startup" });
	await a.callTool("auto_timer", { action: "set", after: "30ms", note: "reload 后要叫" });
	await a.shutdown("reload");

	const b = createHost({ dir: a.dir, sessionId: "s1" });
	try {
		await b.boot({ reason: "reload" });
		assert.ok(await waitFor(() => b.woken().some((m) => /计时器到点/.test(m.text))), "同一会话换实例必须继承");
		assert.equal(readTimers().length, 0, "到点后从权威列表移除");
	} finally {
		b.cleanup();
	}
});

test("③ /resume：sessionId 命中 ⇒ 条目原样继承（归属不被改写）", async () => {
	const a = createHost({ sessionId: "s1" });
	await a.boot({ reason: "startup" });
	await a.callTool("auto_timer", { action: "set", after: "40ms", note: "resume 后要叫" });
	await a.shutdown("resume");

	const b = createHost({ dir: a.dir, sessionId: "s1" });
	try {
		await b.boot({ reason: "resume" });
		assert.ok(await waitFor(() => b.woken().some((m) => /计时器到点/.test(m.text))), "resume 打开的是同一份会话");
	} finally {
		b.cleanup();
	}
});

test("④ /fork：收养（条目 sessionId 改写成本会话，审计 timer-adopted by=fork）", async () => {
	const a = createHost({ sessionId: "s1" });
	await a.boot({ reason: "startup" });
	await a.callTool("auto_timer", { action: "set", after: "2h", note: "分支会话还在等" });
	await a.shutdown("fork");

	const b = createHost({ dir: a.dir, sessionId: "s3", parentSession: "/tmp/s1.jsonl" });
	try {
		await b.boot({ reason: "fork" });
		const timers = readTimers();
		assert.equal(timers.length, 1);
		assert.equal(timers[0].sessionId, "s3", "fork 是同一段对话的分支：等待的是同一件事 ⇒ 改写成认领");
		assert.match(b.audit(), /"kind":"timer-adopted","by":"fork"/);
		assert.equal(b.woken().length, 0, "2h 的计时器不立刻叫");
	} finally {
		b.cleanup();
	}
});

test("⑤ /new + parentSession（交棒 / 克隆）：收养到新会话", async () => {
	const a = createHost({ sessionId: "s1" });
	await a.boot({ reason: "startup" });
	await a.callTool("auto_timer", { action: "set", after: "2h", note: "交棒出来的会话还在等" });
	await a.shutdown("new");

	const b = createHost({ dir: a.dir, sessionId: "s4", parentSession: "/tmp/s1.jsonl" });
	try {
		await b.boot({ reason: "new" });
		assert.equal(readTimers()[0].sessionId, "s4", "单看 reason 区分不了人类 /new 与交棒，判据是 parentSession");
		assert.match(b.audit(), /"kind":"timer-adopted","by":"new"/);
	} finally {
		b.cleanup();
	}
});

test("⑥ 阴性控制：/new 但 parentSession 是空串 ⇒ 不收养（审计里没有 timer-adopted）", async () => {
	const a = createHost({ sessionId: "s1" });
	await a.boot({ reason: "startup" });
	await a.callTool("auto_timer", { action: "set", after: "30ms", note: "不该被收养" });
	await a.shutdown("new");

	// 空串必须与「没有血缘」等价（宿主没设 parentSession 时就是这个形状）。
	const b = createHost({ dir: a.dir, sessionId: "s2", parentSession: "" });
	try {
		await b.boot({ reason: "new" });
		await sleep(200);
		assert.equal(b.woken().length, 0);
		assert.doesNotMatch(b.audit(), /timer-adopted/, "没有血缘就不许认领别人的等待件");
		assert.equal(readTimers()[0].sessionId, "s1", "条目休眠、归属不变");
	} finally {
		b.cleanup();
	}
});

for (const source of ["agent", "tui"]) {
	test(`v1 裸数组（${source}）：包括自称 shared / 直接来源的条目都不读、不收养、不迁移`, async (t) => {
		const h = createHost({ sessionId: "s2" });
		t.after(() => h.cleanup());
		const bare = [
			entry("old", { source, dueAt: 1, createdAt: new Date(Date.now() - 60_000).toISOString() }),
			entry("shared", { source, dueAt: 1, sessionId: "s2", origin: "shared" }),
			entry("parent", { source, dueAt: 1, sessionId: "s1" }),
		];
		writeTimerFile(bare);
		await h.boot({ reason: "new" });
		assert.equal(h.units.timer.adoptWaiting("fork", "s1"), 0);
		h.units.timer.reconcile();
		h.units.waker.flush();
		assert.deepEqual(h.woken(), []);
		assert.equal(readTimerFile(), null);
		assert.deepEqual((await h.callTool("auto_timer", { action: "list" })).details, { timers: [], dormant: [] });
		assert.equal(readFileSync(TIMER_FILE(), "utf8"), JSON.stringify(bare));
		assert.doesNotMatch(h.audit(), /timer-legacy-retired|timer-adopted|timer-fired/);
	});
}

test("⑨ v2 信封但 procStart 是别的进程（pid 复用）⇒ 整份退休：不 arm、不 wake，盘上清空", async () => {
	const h = createHost({ sessionId: "s2" });
	try {
		writeTimerFile({
			v: 2,
			pid: process.pid,
			procStart: "999999",
			entries: [
				entry("dead", { sessionId: "s2", origin: "session", dueAt: Date.now() + 40 }),
				entry("dead-tui", { sessionId: "s1", origin: "shared", source: "tui", dueAt: Date.now() + 40 }),
			],
		});
		await h.boot({ reason: "reload" });
		await sleep(300);
		assert.equal(h.woken().length, 0, "pid 复用捡起的旧 timer 不许叫醒任何会话");
		assert.match(h.audit(), /"kind":"timers-foreign-process-retired"/);
		assert.match(h.audit(), /"ids":\["dead","dead-tui"\]/);
		assert.equal(readTimers().length, 0, "上一个进程的整份索引一条不留（保留只会在下次同 pid 起来时又被误判）");
	} finally {
		h.cleanup();
	}
});

test("⑩ off = 清本会话：agent 的计时器撤掉，显式共享（/timer）保留并在文案/审计里点名", async () => {
	const h = createHost({ cwd: "/tmp/proj-a", sessionId: "s1" });
	try {
		await h.boot({ reason: "startup" });
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "agent 排的" });
		await h.commands.timer.handler("30m TUI 排的", h.ctx);
		assert.equal(readTimers().length, 2);
		const r = await h.callTool("auto_switch", { action: "off" });
		assert.equal(r.details.cleared.timers, 1, "只撤本会话（非共享）的条目");
		assert.equal(r.details.cleared.keptShared, 1);
		const left = readTimers();
		assert.equal(left.length, 1);
		assert.equal(left[0].origin, "shared", "/timer 是用户显式意图 ⇒ off 不撤");
		assert.match(h.audit(), /"kind":"off-cleared".*"keptShared":1/);
		assert.match(r.content[0].text, /保留 1 条显式共享等待件/);
	} finally {
		h.cleanup();
	}
});


test("readTimerFile：只读 v2，拒绝缺版本、未知版本、错误 pid 和坏信封，不重写", async (t) => {
	const h = createHost({ sessionId: "s2" });
	t.after(() => h.cleanup());
	await h.boot();
	const v2 = envelope([entry("parent", { sessionId: "s1" }), entry("shared", { sessionId: "s1", origin: "shared", dueAt: 1 })]);
	for (const patch of [{ v: undefined }, { v: 1 }, { v: "2" }, { v: 3 }, { pid: process.pid + 1 }, { entries: {} }, { procStart: 7 }]) {
		const disk = { ...v2, ...patch };
		writeTimerFile(disk);
		assert.equal(readTimerFile(), null);
		assert.equal(h.units.timer.adoptWaiting("fork", "s1"), 0);
		h.units.timer.reconcile();
		assert.equal(h.units.timer.count(), 0);
		assert.equal(readFileSync(TIMER_FILE(), "utf8"), JSON.stringify(disk));
	}
	h.units.waker.flush();
	assert.deepEqual(h.woken(), []);
	writeTimerFile(v2);
	assert.deepEqual(readTimerFile(), v2);
});

test("v2 混合条目：坏件和无归属共享件不参与；只收养来源，其他有效条目原样保留", async (t) => {
	const h = createHost({ sessionId: "s2" });
	t.after(() => h.cleanup());
	await h.boot();
	const keep = [entry("private", { sessionId: "s0", dueAt: 1 }), entry("shared", { sessionId: "s1", origin: "shared", dueAt: Date.now() + 60_000 })];
	const source = entry("source", { sessionId: "s1", dueAt: Date.now() + 60_000 });
	writeTimerFile(envelope([null, ...keep, source, ...[undefined, "", " ", "unknown", 123].map(sessionId =>
		entry("bad", { sessionId, dueAt: 1, origin: "shared" })),
		entry("bad-owner", { sessionId: "s1", origin: "other" }), entry("bad-note", { sessionId: "s1", note: 7, dueAt: 1 }),
	]));
	const raw = readFileSync(TIMER_FILE(), "utf8");
	assert.deepEqual(readTimers(), [...keep, source]);
	assert.equal(h.units.timer.count(), 1);
	assert.equal(readFileSync(TIMER_FILE(), "utf8"), raw);
	assert.equal(h.units.timer.adoptWaiting("fork", "s1"), 1);
	h.units.timer.reconcile();
	h.units.waker.flush();
	assert.deepEqual(h.woken(), []);
	assert.equal(h.units.timer.count(), 2);
	assert.deepEqual(JSON.parse(readFileSync(TIMER_FILE(), "utf8")), envelope([...keep, { ...source, sessionId: "s2" }]));
});

test("无法确认会话时，工具和 TUI 都不会写入无归属的计时器", async (t) => {
	const h = createHost();
	t.after(() => h.cleanup());
	await h.boot();
	h.setSessionId("");
	assert.equal((await h.callTool("auto_timer", { action: "set", after: "1h", shared: true })).isError, true);
	await h.commands.timer.handler("1h note", h.ctx);
	assert.equal(h.notifies.at(-1).level, "error");
	assert.equal(existsSync(TIMER_FILE()), false);
});

test("已武装后换成未知版本：旧句柄不唤醒、不清盘", async (t) => {
	const h = createHost();
	t.after(() => h.cleanup());
	await h.boot();
	await h.callTool("auto_timer", { action: "set", after: "40ms" });
	const unknown = { ...readTimerFile(), v: 3 };
	writeTimerFile(unknown);
	await sleep(100);
	assert.deepEqual(h.woken(), []);
	assert.equal(readFileSync(TIMER_FILE(), "utf8"), JSON.stringify(unknown));
});

test("复用 PID：收养前已拒绝，只退休旧宿主的索引", async (t) => {
	const h = createHost({ sessionId: "s2" });
	t.after(() => h.cleanup());
	await h.boot();
	writeTimerFile({ ...envelope([entry("a", { sessionId: "s1" })]), procStart: "999999999999999" });
	assert.equal(h.units.timer.adoptWaiting("fork", "s1"), 0);
	assert.equal(existsSync(TIMER_FILE()), false);
	assert.equal(readTimerFile(), null);
	assert.match(h.audit(), /timers-foreign-process-retired/);
	assert.doesNotMatch(h.audit(), /timer-adopted/);
});

// ---------------------------------------------------------------- L3 reviewer 漏网（P1-1/P1-2/P2-1/P2-2/P2-3）
// 每项都钉**行为**（磁盘/唤醒/审计），不是只改断言。


test("⑭ off 之后本会话不再被 shared 计时器叫醒，盘上保留；on 重新武装后仍能叫醒", async () => {
	const h = createHost({ cwd: "/tmp/proj-a", sessionId: "s1" });
	try {
		await h.boot({ reason: "startup" });
		await h.commands.timer.handler("200ms TUI 排的", h.ctx);
		const r = await h.callTool("auto_switch", { action: "off" });
		assert.equal(r.details.cleared.keptShared, 1);

		await sleep(400);
		assert.equal(h.woken().filter((m) => /计时器到点/.test(m.text)).length, 0, "off 之后 400ms 内不许被 shared 叫醒（句柄必须撤）");
		const left = readTimers();
		assert.equal(left.length, 1, "休眠不是删除：盘上条目仍在");
		assert.equal(left[0].origin, "shared");

		// 重新 on = 重新授权：按盘重新武装（条目已过点 ⇒ 立即按「到点」叫醒一次）
		await h.callTool("auto_switch", { action: "on" });
		assert.ok(await waitFor(() => h.woken().some((m) => /计时器到点/.test(m.text))), "on 之后重新武装，到点照样能叫醒");
		assert.equal(readTimers().length, 0, "到点后从权威列表移除");
	} finally {
		h.cleanup();
	}
});


test("㉑ off → reload（同 sessionId）：shared 计时器不得被重新武装；`on` 再重新武装并叫醒", async () => {
	const a = createHost({ sessionId: "s1", cwd: "/tmp/proj-a" });
	try {
		await a.boot({ reason: "startup" });
		await a.commands.timer.handler("200ms shared", a.ctx);
		const entry = readTimers()[0];
		assert.equal(entry.origin, "shared");
		await a.callTool("auto_switch", { action: "off" });
		await a.shutdown("reload");

		const b = createHost({ dir: a.dir, sessionId: "s1", cwd: "/tmp/proj-a" });
		try {
			await b.boot({ reason: "reload" });
			assert.equal(b.state().keepAlive, false, "off 在 reload 后仍是 off");
			await sleep(400);
			assert.equal(b.woken().filter((m) => /计时器到点/.test(m.text)).length, 0, "off 的会话 reload 后不得被 shared 计时器叫醒");
			assert.ok(readTimers().some((t) => t.id === entry.id), "休眠不是删除：条目仍在盘上");

			await b.callTool("auto_switch", { action: "on" });
			assert.ok(await waitFor(() => b.woken().some((m) => /计时器到点/.test(m.text))), "on = 重新授权：到点条目要重新武装并叫醒");
			assert.ok(!readTimers().some((t) => t.id === entry.id), "唤醒后条目回收");
		} finally {
			b.cleanup();
		}
	} finally {
		a.cleanup();
	}
});

