// L3「等待件按会话归属」（session-scope lane，2026-12-11）。
//
// 根因：pi-auto 的等待件落点（`timers/<pid>.json`、`bg/<pid>.json`）按 **pid** 命名，而 `/new`、`/fork`、
// `/reload`、`resume`、交棒在宿主里是**同进程换扩展实例**（pid 不变）。旧实现 `session_start` 之后
// `reconcile()` 见盘就 arm ⇒ 上一会话的计时器会叫醒新会话；`rehydrateState` 保留 idle 次数与交接 stage
// ⇒ 新会话继承上一会话的预算；`off` 之后 `/reload` 还会因为 `removeState` 静默变回 on。
//
// 判据全部来自宿主（`session_start.reason` + 新会话头的 `parentSession`）：startup 不继承 / new(无血缘) 丢弃 /
// new(parentSession)、fork 收养 / reload、resume 继承。**休眠不是删除**：条目留在盘上，只是不 arm、不 fire。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { bgIndexPath, bgRoot, readJobs, readTimers, timersPath, writeJobs } from "../src/contract.ts";
import { pruneDeadBgDirs } from "../src/units/bg/store.ts";
import { claimLegacyTimers, classifyLegacyEntry, readTimerFile } from "../src/units/timer/store.ts";
import { inheritPolicyFor } from "../src/units/session/start.ts";
import { createHost, sleep, waitFor } from "./helpers.mjs";

const TIMER_FILE = () => timersPath(process.pid);

function writeTimerFile(value) {
	mkdirSync(dirname(TIMER_FILE()), { recursive: true });
	writeFileSync(TIMER_FILE(), JSON.stringify(value));
}

function readTimerFileJson() {
	return JSON.parse(readFileSync(TIMER_FILE(), "utf8"));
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

test("⑦ 阴性控制：无 sessionId 的老文件休眠而不是被静默删除（也不叫醒）", async () => {
	const h = createHost({ sessionId: "s2" });
	try {
		writeTimerFile([
			entry("legacy-1", {
				// 早于本会话开始（boot 之后 startedAt 才写入状态）⇒ 不是本会话排的 agent checkpoint。
				createdAt: new Date(Date.now() - 60_000).toISOString(),
				source: "agent",
			}),
		]);
		await h.boot({ reason: "new" });
		await sleep(400);
		assert.equal(h.woken().length, 0, "老条目不许叫醒本会话");
		const disk = readTimerFileJson();
		assert.equal(disk.entries.length, 1, "不许静默删除（v1 裸数组已被改写成 v2 信封）");
		assert.equal(disk.entries[0].sessionId, "legacy-unknown");
		assert.match(h.audit(), /"kind":"timer-legacy-dormant"/);
		const list = await h.callTool("auto_timer", { action: "list" });
		assert.match(list.content[0].text, /旧版本遗留/, "休眠条目必须在 list 里点名，不能是黑洞");
	} finally {
		h.cleanup();
	}
});

test("⑧ 老文件里的用户 /timer（source:tui）在 /new 之后仍叫醒（不许静默丢用户意图）", async () => {
	const h = createHost({ sessionId: "s2" });
	try {
		writeTimerFile([
			entry("legacy-tui", {
				createdAt: new Date(Date.now() - 60_000).toISOString(),
				source: "tui",
				cwd: undefined,
			}),
		]);
		await h.boot({ reason: "new" });
		assert.ok(await waitFor(() => h.woken().some((m) => /计时器到点/.test(m.text))), "用户显式排的跨会话成立");
		assert.match(h.audit(), /"kind":"timer-legacy-adopted-user"/);
		assert.equal(readTimers().length, 0);
	} finally {
		h.cleanup();
	}
});

test("⑨ 阴性控制：v2 信封但 procStart 是别的进程（pid 复用）⇒ 不 arm、不 wake，用户 tui 条目改休眠", async () => {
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
		assert.match(h.audit(), /"kind":"timers-legacy-pruned"/);
		const disk = readTimerFileJson();
		assert.deepEqual(disk.entries.map((t) => t.id), ["dead-tui"], "非用户条目回收，用户 /timer 条目留存");
		assert.equal(disk.entries[0].sessionId, "legacy-unknown", "留存的那条是休眠（origin 不是 shared）");
		assert.equal(disk.entries[0].origin, "session");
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

test("⑪ off 之后 /new 关闭归零、/reload 保留 off（修「off 后 reload 变 on」）", async () => {
	// 第一段：off 的会话被 /new 换掉 ⇒ 新会话按默认开关（on），预算从 0 起算。
	const a = createHost({ sessionId: "s1" });
	await a.boot({ reason: "startup" });
	await a.callTool("auto_switch", { action: "off" });
	await a.shutdown("new");
	const b = createHost({ dir: a.dir, sessionId: "s2", cwd: "/tmp" });
	try {
		await b.boot({ reason: "new" });
		assert.equal(b.state().keepAlive, true, "新会话回到默认开关（off 不该被 /new 带走）");
		assert.equal(b.state().idleNudges, undefined, "新会话不继承上一会话的 idle 预算");
		assert.match(b.audit(), /"kind":"session-start".*"sessionId":"s2"/);
	} finally {
		b.cleanup();
	}

	// 第二段：off 的会话被 /reload 换实例 ⇒ off 必须留着（旧实现在 shutdown 里 removeState，reload 后变 on）。
	const c = createHost({ sessionId: "s1" });
	await c.boot({ reason: "startup" });
	await c.callTool("auto_switch", { action: "off" });
	await c.shutdown("reload");
	const d = createHost({ dir: c.dir, sessionId: "s1" });
	try {
		await d.boot({ reason: "reload" });
		assert.equal(d.state().keepAlive, false, "同一个会话换实例：off 是会话的账，不能丢");
		assert.ok(!d.state().idleDueAt, "off 会话不许排 idle");
		assert.match(d.audit(), /"kind":"skip","reason":"off-after-start"/);
	} finally {
		d.cleanup();
	}
});

test("⑫ 阴性控制：/new 之后别人的后台命令结单留档，不叫醒新会话；prune 也不批量叫醒", async () => {
	const a = createHost({ sessionId: "s1", cwd: "/tmp" });
	process.env.PI_AUTO_BG_POLL_MS = "20";
	await a.boot({ reason: "startup" });
	const run = await a.callTool("auto_bg", { action: "run", command: "sleep 0.4; exit 3" });
	assert.equal(run.details.job.sessionId, "s1", "v2 条目必须带归属");
	const jobId = run.details.job.id;
	await a.shutdown("new");

	const b = createHost({ dir: a.dir, sessionId: "s2", cwd: "/tmp" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		await b.boot({ reason: "new" });
		assert.ok(await waitFor(() => readJobs().some((j) => j.id === jobId && j.settledAt)), "终态留档（settledAt）");
		assert.equal(b.woken().filter((m) => /后台命令结束|后台命令消失|后台命令超时/.test(m.text)).length, 0, "别人的命令不许叫醒本会话");
		assert.match(b.audit(), /"kind":"bg-done-foreign"/);
		const archived = readJobs().find((j) => j.id === jobId);
		assert.equal(archived.sessionId, "s1", "归属不变，只多一个结单时间");
		assert.equal(archived.rc, "3");

		// prune 路径：别人的死 job 静默回收（审计 foreign:true），一次 wake 都不发。
		const raw = JSON.parse(readFileSync(bgIndexPath(process.pid), "utf8"));
		const entries = (Array.isArray(raw) ? raw : raw.entries).concat([
			{
				id: "bg-foreign-dead",
				pid: 999_999,
				command: "dead",
				cwd: "/tmp",
				log: "/tmp/none.log",
				rcFile: "/tmp/none.rc",
				startedAt: new Date().toISOString(),
				sessionId: "s1",
				origin: "session",
			},
		]);
		writeFileSync(bgIndexPath(process.pid), JSON.stringify(Array.isArray(raw) ? entries : { ...raw, entries }));
		await b.boot({ reason: "new" });
		await sleep(50);
		assert.ok(!readJobs().some((j) => j.id === "bg-foreign-dead"), "别人的死条目静默回收");
		assert.match(b.audit(), /"kind":"bg-lost","id":"bg-foreign-dead","pid":999999,"via":"prune","foreign":true/);
		assert.equal(b.woken().filter((m) => /后台命令消失/.test(m.text)).length, 0, "回收不等于叫醒");
	} finally {
		b.cleanup();
	}
});

// ---------------------------------------------------------------- 辅助单测（不启宿主）

test("inheritPolicyFor 策略矩阵：startup:none / reload,resume:own / fork:adopt / new(parent?):adopt|none / 未知:none", () => {
	assert.equal(inheritPolicyFor("startup"), "none");
	assert.equal(inheritPolicyFor("reload"), "own");
	assert.equal(inheritPolicyFor("resume"), "own");
	assert.equal(inheritPolicyFor("fork"), "adopt");
	assert.equal(inheritPolicyFor("fork", "/tmp/p.jsonl"), "adopt");
	assert.equal(inheritPolicyFor("new"), "none");
	assert.equal(inheritPolicyFor("new", ""), "none", "空串 = 没有血缘");
	assert.equal(inheritPolicyFor("new", "/tmp/p.jsonl"), "adopt");
	assert.equal(inheritPolicyFor("whatever"), "none", "未知 reason 一律保守");
});

test("readTimerFile：v2 信封 / v1 裸数组 / 坏 JSON 三种形状", () => {
	const h = createHost({ sessionId: "s1" });
	try {
		writeTimerFile([entry("bare", { sessionId: "s1" })]);
		const v1 = readTimerFile();
		assert.equal(v1.v, 1);
		assert.equal(v1.procStart, null, "v1 没有进程身份 ⇒ 由 claimLegacyTimers 判废");

		writeTimerFile({ v: 2, pid: process.pid, procStart: "123", entries: [entry("env", { sessionId: "s1" })] });
		const v2 = readTimerFile();
		assert.equal(v2.v, 2);
		assert.equal(v2.procStart, "123");
		assert.deepEqual(v2.entries.map((t) => t.id), ["env"]);
	} finally {
		h.cleanup();
	}
});

test("classifyLegacyEntry 四分支：认领 / 用户 tui 收养 / 休眠 / 超龄回收", () => {
	const scope = { sessionId: "s2", startedAt: new Date(Date.now() - 10_000).toISOString() };
	const fresh = new Date().toISOString();
	const old = new Date(Date.now() - 60_000).toISOString();

	const claimed = classifyLegacyEntry(entry("a", { createdAt: fresh }), scope);
	assert.equal(claimed.verdict, "claimed");
	assert.equal(claimed.entry.sessionId, "s2");
	assert.equal(claimed.entry.origin, "session");

	const claimedTui = classifyLegacyEntry(entry("b", { createdAt: fresh, source: "tui" }), scope);
	assert.equal(claimedTui.entry.origin, "shared", "用户 /timer 跨会话成立");

	const adopted = classifyLegacyEntry(entry("c", { createdAt: old, source: "tui" }), scope);
	assert.equal(adopted.verdict, "adopted-user");
	assert.equal(adopted.entry.origin, "shared");

	const dormant = classifyLegacyEntry(entry("d", { createdAt: old }), scope);
	assert.equal(dormant.verdict, "dormant");
	assert.equal(dormant.entry.sessionId, "legacy-unknown");
	assert.equal(dormant.entry.origin, "session", "休眠 = 不 arm 也不删");

	const noStamp = classifyLegacyEntry(entry("e", { createdAt: "不是时间" }), scope);
	assert.equal(noStamp.verdict, "dormant");
	assert.equal(noStamp.reason, "no-timestamp");

	const expired = classifyLegacyEntry(entry("f", { createdAt: old, dueAt: Date.now() - 8 * 86_400_000 }), scope);
	assert.equal(expired.verdict, "expired", "休眠件只有超上限才回收（先审计）");
	assert.equal(expired.entry, null);
});

// ---------------------------------------------------------------- L3 reviewer 漏网（P1-1/P1-2/P2-1/P2-2/P2-3）
// 每项都钉**行为**（磁盘/唤醒/审计），不是只改断言。

test("⑬ bg 索引两种形状都钉住 job 目录：v1 裸数组与 v2 信封各自 pruneDeadBgDirs 返回 0", () => {
	const h = createHost({ sessionId: "s1" });
	try {
		const root = bgRoot();
		mkdirSync(root, { recursive: true });
		const job = (id) => ({
			id,
			pid: process.pid,
			command: "sleep 1",
			cwd: "/tmp",
			log: join(root, id, "out.log"),
			rcFile: join(root, id, "rc"),
			startedAt: new Date().toISOString(),
			sessionId: "s1",
			origin: "session",
		});
		const mdDir = (id) => {
			const dir = join(root, id);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "rc"), "0");
			const old = new Date(Date.now() - 2 * 86_400_000);
			utimesSync(dir, old, old);
			return dir;
		};

		// v1 裸数组（手写老索引）：id 有人认领 ⇒ 目录不许动。
		const d1 = mdDir("bg-v1-ref");
		writeFileSync(bgIndexPath(), JSON.stringify([job("bg-v1-ref")]));
		assert.equal(pruneDeadBgDirs(), 0, "v1 裸数组里的 id 也算「有人认领」");
		assert.ok(existsSync(d1));

		// v2 信封（写口现在的形状）：以前 referencedJobIds 只认裸数组 ⇒ 引用集为空 ⇒ 活 job 目录被删。
		writeJobs([job("bg-v1-ref")]);
		assert.deepEqual(Object.keys(JSON.parse(readFileSync(bgIndexPath(), "utf8"))), ["v", "pid", "procStart", "entries"]);
		assert.equal(pruneDeadBgDirs(), 0, "v2 信封同样必须钉住目录");
		assert.ok(existsSync(d1), "仍在索引、进程还活着的 job 目录不许删（否则 out.log/rc 丢 ⇒ 假超时）");

		// 阴性控制：条目真的从索引消失 ⇒ 目录按年龄回收（别把清理本身打死）。
		writeJobs([]);
		assert.equal(pruneDeadBgDirs(), 1);
		assert.equal(existsSync(d1), false);
	} finally {
		h.cleanup();
	}
});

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

test("⑮ v1 老 bg 条目（无 sessionId）按时间窗认领：早于本会话的休眠不叫醒，晚于的认领照常叫醒", async () => {
	const a = createHost({ sessionId: "s1", cwd: "/tmp" });
	await a.boot({ reason: "startup" });
	await a.shutdown("new");
	const b = createHost({ dir: a.dir, sessionId: "s2", cwd: "/tmp" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		const root = bgRoot();
		const mkDir = (id) => {
			const dir = join(root, id);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "rc"), "0");
			return dir;
		};
		const before = mkDir("bg-legacy-old");
		const after = mkDir("bg-legacy-new");
		const v1 = (id, dir, startedAt) => ({
			id,
			pid: process.pid,
			command: "sleep 1",
			cwd: "/tmp",
			log: join(dir, "out.log"),
			rcFile: join(dir, "rc"),
			startedAt,
		});
		// v1 裸数组：一条排在本会话开始之前（休眠），一条之后（认领）。
		writeFileSync(
			bgIndexPath(),
			JSON.stringify([
				v1("bg-legacy-old", before, new Date(Date.now() - 3_600_000).toISOString()),
				v1("bg-legacy-new", after, new Date(Date.now() + 1_000).toISOString()),
			]),
		);
		await b.boot({ reason: "new" });
		assert.ok(await waitFor(() => b.woken().some((m) => /后台命令结束/.test(m.text))), "后于会话开始的 v1 条目要认领并叫醒");
		assert.equal(b.woken().filter((m) => /后台命令结束/.test(m.text)).length, 1, "早于会话开始的条目不许叫醒新会话");
		assert.match(b.audit(), /"kind":"bg-legacy-claimed","ids":\["bg-legacy-new"\]/);
		assert.match(b.audit(), /"kind":"bg-legacy-dormant","ids":\["bg-legacy-old"\]/);
		const dormant = readJobs().find((j) => j.id === "bg-legacy-old");
		assert.ok(dormant, "休眠不是删除：条目仍在索引里");
		assert.equal(dormant.sessionId, "legacy-unknown", "休眠条目获得明确归属占位（不再「恒真」且永远无归属）");
		assert.equal(dormant.settledAt, undefined, "休眠条目不写 settledAt");
	} finally {
		b.cleanup();
	}
});

test("⑯ 已结单（settledAt）条目有归宿：外来件 pruner 带审计回收，归属会话回来则收货一次后移除", async () => {
	const h = createHost({ sessionId: "s2", cwd: "/tmp" });
	try {
		await h.boot({ reason: "startup" });
		const dir = join(bgRoot(), "bg-settled");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "rc"), "7");
		const settled = (id, sessionId) => ({
			id,
			pid: 999_999,
			command: "batch --run",
			cwd: "/tmp",
			log: join(dir, "out.log"),
			rcFile: join(dir, "rc"),
			startedAt: new Date(Date.now() - 60_000).toISOString(),
			sessionId,
			origin: "session",
			settledAt: new Date().toISOString(),
			rc: "7",
		});
		writeJobs([settled("bg-settled-foreign", "s1"), settled("bg-settled-mine", "s2")]);

		await h.boot({ reason: "reload" });
		assert.ok(!readJobs().some((j) => j.id === "bg-settled-foreign"), "外来已结单条目不许无限堆在索引里");
		assert.match(h.audit(), /"kind":"bg-settled-pruned","id":"bg-settled-foreign".*"sessionId":"s1"/);
		assert.ok(!readJobs().some((j) => j.id === "bg-settled-mine"), "归属会话回来 ⇒ 收货后移除条目");
		assert.match(h.audit(), /"kind":"bg-received","id":"bg-settled-mine","rc":"7"/);
		assert.ok(await waitFor(() => h.woken().some((m) => /后台命令收货/.test(m.text))), "收货必须报告一次（否则 rc=7 永远没人看）");
		const received = h.woken().find((m) => /后台命令收货/.test(m.text));
		assert.match(received.text, /rc=7/);
		assert.match(received.text, /batch --run/);
	} finally {
		h.cleanup();
	}
});

test("⑰ legacy 迁移审计按批指纹去重：同一批重复迁移只记一次，同进程第二批不同的 dormant 照常落审计", () => {
	const h = createHost({ sessionId: "s2" });
	try {
		const scope = { sessionId: "s2", startedAt: new Date().toISOString() };
		const oldEntry = (id) => ({
			id,
			dueAt: Date.now() + 60_000,
			note: id,
			createdAt: new Date(Date.now() - 60_000).toISOString(),
			source: "agent",
			cwd: "/tmp/proj-a",
		});
		const dormantAudits = () => h.audit().match(/"kind":"timer-legacy-dormant"/g)?.length ?? 0;

		writeTimerFile([oldEntry("d1")]);
		assert.equal(claimLegacyTimers(scope).dormant, 1);
		assert.equal(dormantAudits(), 1);

		// 同一批再来一遍（写失败重试/重复 reconcile 的等价场景）⇒ 去重，不许刷第二条。
		writeTimerFile([oldEntry("d1")]);
		assert.equal(claimLegacyTimers(scope).dormant, 1);
		assert.equal(dormantAudits(), 1, "同一批重复迁移不重复刷审计");

		// 同进程第二批（/new 换了会话又来一份老文件）：旧键 `${pid}:${kind}` 会把它整批吞掉。
		writeTimerFile([oldEntry("d2")]);
		assert.equal(claimLegacyTimers(scope).dormant, 1);
		assert.equal(dormantAudits(), 2, "不同批必须各记一次");
		assert.match(h.audit(), /"kind":"timer-legacy-dormant","ids":\["d2"\]/);
	} finally {
		h.cleanup();
	}
});

test("⑱ off = 本会话不再被 shared 后台命令叫醒：轮询立即撤，进程照跑完、索引与 out.log/rc 照留", async () => {
	const h = createHost({ sessionId: "s1", cwd: "/tmp" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		await h.boot({ reason: "startup" });
		const run = await h.callTool("auto_bg", { action: "run", command: "sleep 0.06; exit 0", shared: true });
		const job = run.details.job;
		assert.equal(job.origin, "shared", "显式 shared 是跨会话条目");
		await h.callTool("auto_switch", { action: "off" });

		await sleep(400);
		const bgWakes = h.woken().filter((m) => /后台命令结束|后台命令收货|后台命令消失|后台命令超时/.test(m.text));
		assert.equal(bgWakes.length, 0, "off 之后 400ms 内不许被后台命令叫醒（句柄必须立即撤，不等 5s 窗口）");
		const left = readJobs().find((j) => j.id === job.id);
		assert.ok(left, "休眠不是删除：索引条目仍在盘上");
		assert.equal(left.settledAt, undefined, "off 不是结单：不写 settledAt");
		assert.ok(existsSync(job.log), "out.log 是现场，必须保留");
		assert.equal(readFileSync(job.rcFile, "utf8").trim(), "0", "rc 是现场，必须保留");
	} finally {
		h.cleanup();
	}
});

test("⑲ 对照：不 off，同会话内 shared 后台命令仍收到恰 1 条完成通知（防一斧头砍掉正常链路）", async () => {
	const h = createHost({ sessionId: "s1", cwd: "/tmp" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		await h.boot({ reason: "startup" });
		await h.callTool("auto_bg", { action: "run", command: "sleep 0.06; exit 0", shared: true });
		assert.ok(await waitFor(() => h.woken().some((m) => /后台命令结束/.test(m.text))), "正常链路必须叫醒");
		await sleep(80);
		assert.equal(h.woken().filter((m) => /后台命令结束/.test(m.text)).length, 1, "同一 job 只报一次");
		assert.equal(readJobs().length, 0, "收到后条目回收");
	} finally {
		h.cleanup();
	}
});

test("⑳ off 后换新会话（new，同 pid 新 sessionId）：未报告的 shared 完成补发恰 1 条，再 reload 不重复", async () => {
	const a = createHost({ sessionId: "s1", cwd: "/tmp" });
	process.env.PI_AUTO_BG_POLL_MS = "20";
	await a.boot({ reason: "startup" });
	const run = await a.callTool("auto_bg", { action: "run", command: "sleep 0.06; exit 3", shared: true });
	const jobId = run.details.job.id;
	await a.callTool("auto_switch", { action: "off" });
	await sleep(200);
	assert.equal(a.woken().filter((m) => /后台命令/.test(m.text)).length, 0, "off 期间结束的命令不叫醒旧会话");
	await a.shutdown("new");

	const b = createHost({ dir: a.dir, sessionId: "s2", cwd: "/tmp" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		await b.boot({ reason: "new" });
		assert.ok(await waitFor(() => b.woken().some((m) => /后台命令收货/.test(m.text))), "已结束未报告的 shared job 要补发完成通知");
		const received = b.woken().find((m) => /后台命令收货/.test(m.text));
		assert.equal(b.woken().filter((m) => /后台命令收货/.test(m.text)).length, 1, "补发恰 1 条");
		assert.match(received.text, /rc=3/);
		assert.match(b.audit(), new RegExp(`"kind":"bg-received","id":"${jobId}"`));
		assert.ok(!readJobs().some((j) => j.id === jobId), "补发后按既有逻辑回收");

		await b.boot({ reason: "reload" });
		await sleep(100);
		assert.equal(b.woken().filter((m) => /后台命令收货/.test(m.text)).length, 1, "再 reload 不得重复补发（notifiedAt/回收幂等）");
	} finally {
		b.cleanup();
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
