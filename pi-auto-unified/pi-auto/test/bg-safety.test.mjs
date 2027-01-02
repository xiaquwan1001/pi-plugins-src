// 仅用临时状态根、虚拟时钟和假的 /proc、kill；绝不向真实进程发信号。
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHost } from "./helpers.mjs";
import { createBgUnit } from "../src/units/bg/index.ts";
import { signalJobGroup } from "../src/units/bg/signal.ts";
import { bgIndexPath, bgRoot, readJobs, writeJobs, DEAD_JOB_DIR_AGE_MS, pruneDeadBgDirs } from "../src/units/bg/store.ts";

function fixture(t) {
	const h = createHost();
	const signals = [], wakes = [], stats = new Map(), denied = new Set();
	const read = fs.readFileSync;
	t.mock.method(fs, "readFileSync", (file, ...args) => {
		const pid = Number(/^\/proc\/(\d+)\/stat$/.exec(file)?.[1]);
		if (!pid || pid === process.pid) return read(file, ...args);
		const stat = stats.get(pid);
		if (typeof stat === "string") return stat;
		throw Object.assign(new Error("fake proc"), { code: stat?.code ?? "ENOENT" });
	});
	t.mock.method(process, "kill", (pid, signal) => {
		if (signal === 0) throw Object.assign(new Error("gone"), { code: "ESRCH" });
		signals.push([pid, signal]);
		if (denied.has(pid)) throw Object.assign(new Error("denied"), { code: "EPERM" });
		return true;
	});
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: Date.now() });
	process.env.PI_AUTO_BG_POLL_MS = "100";
	let tool, sessionId = "s1";
	const unit = createBgUnit({ registerTool: (definition) => { tool = definition; } }, (m) => wakes.push(m), undefined, () => ({ sessionId, startedAt: "" }));
	t.after(() => { unit.dispose(); h.cleanup(); });
	const call = (action, id) => tool.execute("id", { action, id }, undefined, undefined, h.ctx);
	const stat = (pid, start = "1234", group = pid) => stats.set(pid, `${pid} (name ) 2) S 42 ${group} ${pid} ${"0 ".repeat(15)}${start} 0`);
	function job(name, pid, patch = {}) {
		const id = `bg-${name}`, dir = join(bgRoot(), id);
		fs.mkdirSync(dir, { recursive: true });
		stat(pid);
		return { id, pid, procStart: "1234", sessionId, origin: "session", startedAt: new Date().toISOString(),
			command: "fake command", cwd: h.dir, log: join(dir, "out.log"), rcFile: join(dir, "rc"), timeoutMs: 200, ...patch };
	}
	return { unit, call, job, stat, stats, denied, signals, wakes, audit: h.audit, tick: (ms) => t.mock.timers.tick(ms), switchTo: (s) => { sessionId = s; } };
}

test("cancel all 逐项给出结果：只发给核验通过的本会话/共享组，失败不删，外来件不动", async (t) => {
	const f = fixture(t);
	const jobs = [f.job("ok", 7001), f.job("missing", 7002, { procStart: undefined }), f.job("reuse", 7003, { procStart: "20" }),
		f.job("group", 7004), f.job("denied", 7005), f.job("unknown", 7006), f.job("other", 7007, { sessionId: "s2" }),
		f.job("shared", 7008, { sessionId: "s2", origin: "shared" }), f.job("fraction", 2.5), f.job("overflow", 2 ** 32 + 1)];
	f.stat(7004, "1234", 9000);
	f.denied.add(-7005);
	f.stats.set(7006, { code: "EACCES" });
	writeJobs(jobs);
	const res = await f.call("cancel", "all");
	assert.deepEqual(f.signals, [[-7001, "SIGTERM"], [-7005, "SIGTERM"], [-7008, "SIGTERM"]]);
	assert.equal(res.isError, true);
	assert.match(res.content[0].text, /bg-denied.*EPERM/);
	const valid = jobs.slice(0, -2);
	assert.equal(res.details.results.length, valid.length - 1);
	assert.deepEqual(readJobs().map(j => j.id), valid.filter(j => ![7001, 7008].includes(j.pid)).map(j => j.id));
	for (const job of jobs.slice(-2)) {
		assert.deepEqual(signalJobGroup(job, "SIGTERM"), { sent: false, reason: "invalid-pid" });
	}
	assert.match((await f.call("tail", "bg-ok")).content[0].text, /取消/);
	f.denied.clear();
	assert.match((await f.call("cancel", "bg-denied")).content[0].text, /已取消 1 条/);
});

test("宿主 PID 复用、未知信封、无归属和坏条目不能收养、轮询、发信号或唤醒", async (t) => {
	const f = fixture(t);
	const parent = f.job("parent", 7010, { sessionId: "source" });
	const shared = f.job("shared", 7011, { origin: "shared" });
	writeJobs([parent, shared]);
	const file = bgIndexPath(), index = JSON.parse(fs.readFileSync(file, "utf8"));
	for (const raw of ["{", JSON.stringify(index.entries), ...[
		{ v: undefined }, { v: 1 }, { v: "2" }, { v: 3 }, { pid: process.pid + 1 }, { procStart: 1 }, { entries: {} },
		{ entries: [{ ...shared, sessionId: null }, { ...parent, command: null }, { ...shared, startedAt: "bad" }] },
	].map(patch => JSON.stringify({ ...index, ...patch }))]) {
		fs.writeFileSync(file, raw);
		assert.equal(f.unit.adoptWaiting("fork", "source"), 0);
		assert.equal(f.unit.prune().jobs, 0);
		f.unit.refresh();
		assert.equal((await f.call("cancel", "all")).isError, true);
		f.tick(300);
		assert.deepEqual(readJobs(), []);
		assert.equal(fs.readFileSync(file, "utf8"), raw);
	}
	fs.writeFileSync(file, JSON.stringify({ ...index, procStart: "999999999999999" }));
	assert.equal(f.unit.adoptWaiting("fork", "source"), 0);
	assert.equal(fs.existsSync(file), false);
	assert.match(f.audit(), /bg-foreign-process-retired/);
	f.unit.refresh();
	f.tick(20_000);
	assert.deepEqual(f.signals, []);
	assert.deepEqual(f.wakes, []);
});

test("宿主 /proc 暂不可读：不收养、不发信号、不清索引；恢复可读后仍能跟踪", async (t) => {
	const f = fixture(t);
	const job = f.job("paused", 7012, { sessionId: "source" });
	writeJobs([job]);
	const file = bgIndexPath(), raw = fs.readFileSync(file, "utf8");
	const read = fs.readFileSync;
	const hold = t.mock.method(fs, "readFileSync", (file, ...args) => {
		if (file === `/proc/${process.pid}/stat`) throw Object.assign(Error("fixture"), { code: "EACCES" });
		return read(file, ...args);
	});
	assert.equal(f.unit.adoptWaiting("fork", "source"), 0);
	assert.equal(f.unit.prune().jobs, 0);
	f.unit.refresh();
	f.tick(500);
	assert.deepEqual(f.signals, []);
	assert.deepEqual(f.wakes, []);
	assert.equal(fs.readFileSync(file, "utf8"), raw);
	hold.mock.restore();
	assert.deepEqual(readJobs(), [job]);
});

test("跨宿主日志：另一存活 pid 的 v2 保护引用，其余过期目录仍可回收", (t) => {
	const f = fixture(t);
	const held = f.job("held", 7021, { sessionId: "other" }), stale = f.job("stale", 7022);
	for (const job of [held, stale]) fs.writeFileSync(job.log, job.id);
	f.stat(7020, "2345");
	fs.writeFileSync(bgIndexPath(7020), JSON.stringify({ v: 2, pid: 7020, procStart: "2345", entries: [held] }));
	f.tick(DEAD_JOB_DIR_AGE_MS + 1000);
	assert.equal(pruneDeadBgDirs(), 1);
	assert.equal(fs.readFileSync(held.log, "utf8"), held.id);
	assert.equal(fs.existsSync(stale.log), false);
	assert.deepEqual(readJobs(), []);
	f.stats.delete(7020);
	assert.equal(pruneDeadBgDirs(), 1);
	assert.equal(fs.existsSync(held.log), false);
});

test("timeout：过线前保持运行，到点 TERM 并只报告一次；宽限后重新核对 starttime、组和可读性", async (t) => {
	const f = fixture(t);
	const jobs = [1, 2, 3, 4].map(i => f.job(`test${i}`, 8000 + i));
	writeJobs(jobs);
	f.unit.refresh();
	f.tick(100);
	assert.match((await f.call("list")).content[0].text, /running/);
	assert.deepEqual(f.signals, []);
	f.tick(100);
	assert.deepEqual(f.signals, jobs.map(j => [-j.pid, "SIGTERM"]));
	assert.equal(readJobs().length, 0);
	assert.match(f.wakes[0].text, /后台命令超时.*fake command[\s\S]*auto_bg\(\{timeout/);
	assert.ok(f.wakes[0].text.includes(jobs[0].log));
	assert.ok(f.wakes[0].text.replace(tmpdir(), "<tmp>").length < 300);
	assert.match(f.audit(), /"kind":"bg-timeout-term".*"identity":"starttime"/);
	f.stat(8001, "5678");
	f.stat(8002, "1234", 999);
	f.stats.set(8003, { code: "EPERM" });
	f.tick(9999);
	assert.equal(f.signals.length, 4);
	f.tick(1);
	assert.deepEqual(f.signals.slice(4), [[-8004, "SIGKILL"]]);
	assert.match((await f.call("tail", jobs[0].id)).content[0].text, /超时/);
	assert.equal(f.wakes.length, 4);
	assert.deepEqual(readJobs().map(j => j.pid), [8002, 8003]);
});

test("宽限后 SIGKILL 返回 EPERM：恢复跟踪，不再重复超时通知", (t) => {
	const f = fixture(t);
	writeJobs([f.job("late", 8005)]);
	f.unit.refresh();
	f.tick(200);
	f.denied.add(-8005);
	f.tick(20000);
	assert.equal(readJobs()[0].timeoutError, "EPERM");
	assert.equal(f.wakes.length, 1);
	assert.deepEqual(f.signals, [[-8005, "SIGTERM"], [-8005, "SIGKILL"]]);
});

test("timeout：旧记录按 startedAt 补算；拒绝缺失/复用/不可读身份；TERM 失败继续跟踪，不重发或谎报", async (t) => {
	const f = fixture(t);
	const old = { startedAt: new Date(Date.now() - 2 * DEAD_JOB_DIR_AGE_MS).toISOString(), timeoutMs: undefined };
	const jobs = [f.job("missing", 9001, { ...old, procStart: undefined }), f.job("reuse", 9002, { ...old, procStart: "2" }),
		f.job("denied", 9003, old), f.job("unknown", 9004, old)];
	f.denied.add(-9003);
	f.stats.set(9004, { code: "EACCES" });
	writeJobs(jobs);
	f.unit.refresh();
	f.tick(20000);
	assert.deepEqual(f.signals, [[-9003, "SIGTERM"]]);
	assert.equal(f.wakes.length, 4);
	for (const m of f.wakes) assert.doesNotMatch(m.text, /已 SIGTERM/);
	assert.doesNotMatch(f.audit(), /"kind":"bg-timeout-term"/);
	assert.deepEqual(readJobs().map(j => j.pid), [9001, 9003, 9004]);
	assert.match((await f.call("list")).content[0].text, /EPERM/);
	fs.writeFileSync(jobs[2].rcFile, "4");
	f.tick(100);
	assert.match(f.wakes.at(-1).text, /rc=4/);
});

test("tail：运行中与终态均只定位读大文件尾部；归属、缺日志、过期清理、不再等待或重复叫醒", async (t) => {
	const f = fixture(t), job = f.job("tail", 9010);
	writeJobs([job]);
	fs.writeFileSync(job.log, "not-the-tail");
	fs.truncateSync(job.log, 8 * 1024 * 1024);
	fs.appendFileSync(job.log, "尾巴🌏");
	const reads = [], read = fs.readSync, whole = fs.readFileSync;
	t.mock.method(fs, "readFileSync", (file, ...args) => {
		if (file === job.log) throw Error("must not read whole file");
		return whole(file, ...args);
	});
	t.mock.method(fs, "readSync", (fd, buffer, offset, length, position) => {
		if (fs.fstatSync(fd).size > 1024 * 1024) reads.push({ length, position });
		return read(fd, buffer, offset, length, position);
	});
	const tail = async () => (await f.call("tail", job.id)).content[0].text;
	assert.match(await tail(), /running[\s\S]*尾巴🌏/);
	fs.writeFileSync(job.rcFile, "7");
	f.unit.refresh();
	f.tick(100);
	assert.match(await tail(), /rc=7[\s\S]*尾巴🌏/);
	assert.equal(reads.length, 2);
	for (const r of reads) assert.ok(r.length <= 16384 && r.position > 8_000_000);
	f.switchTo("s2");
	assert.equal((await f.call("tail", job.id)).isError, true);
	f.switchTo("s1");
	assert.equal((await f.call("tail", "../bg-tail")).isError, true);
	assert.equal((await f.call("cancel", job.id)).isError, true);
	fs.unlinkSync(job.log);
	assert.match(await tail(), /rc=7[\s\S]*日志/);
	f.unit.prune();
	f.unit.refresh();
	assert.deepEqual(f.unit.statusSegments(), []);
	assert.equal(f.unit.count(), 0);
	assert.equal((await f.call("list")).details.jobs.length, 0);
	f.tick(DEAD_JOB_DIR_AGE_MS + 10000);
	assert.equal(f.wakes.length, 1);
	assert.equal((await f.call("tail", job.id)).isError, true);
	assert.equal(pruneDeadBgDirs(), 1);
});

test("tail 拒绝越界路径及软链；已落 rc 不发取消信号，prune 收货后仍能查终态", async (t) => {
	const f = fixture(t), job = f.job("links", 9011);
	const outside = join(bgRoot(), "unexpected");
	fs.writeFileSync(outside, "outside-file");
	writeJobs([{ ...job, log: outside, rcFile: outside }]);
	assert.doesNotMatch((await f.call("tail", job.id)).content[0].text, /outside-file/);
	assert.equal((await f.call("cancel", job.id)).isError, true);
	assert.deepEqual(f.signals, []);
	writeJobs([job]);
	fs.symlinkSync(outside, job.log);
	fs.writeFileSync(job.rcFile, "5");
	await f.call("cancel", job.id);
	assert.deepEqual(f.signals, []);
	f.stats.delete(job.pid);
	f.unit.prune();
	assert.match((await f.call("tail", job.id)).content[0].text, /rc=5/);
	assert.doesNotMatch((await f.call("tail", job.id)).content[0].text, /outside-file/);
	f.unit.prune();
	assert.equal(f.wakes.length, 1);
});
