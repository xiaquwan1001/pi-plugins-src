// pi-auto-bg 门禁（拆分自 pi-auto/test）：auto_bg 工具 / 后台命令状态根 / 超时保底 / 会话归属。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";

import { createHost, sleep, waitFor } from "./helpers.mjs";
import { bgDeadlineAt, DEFAULT_BG_TIMEOUT_MS } from "pi-auto-core/policy";
import { bgTimeoutMs, bgPollIntervalMs } from "../src/policy/bg.ts";
import { bgIndexPath, bgRoot, pruneDeadBgDirs, readJobs, retireLegacyBgJobs, writeJobs } from "../src/units/bg/store.ts";
import { createBgUnit } from "../src/units/bg/index.ts";
import { MAX_TIMEOUT_MS } from "pi-auto-core";

/** 读 pid 的 starttime（与生产侧同一份实现：kit 的 `procStart`）。 */
function procStartOf(pid) {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
	} catch {
		return undefined;
	}
}

/** pid 是否还活着（测试侧只做 ESRCH 判定；/proc 的 starttime 校验由 kit 负责）。 */
function pidAliveOf(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test("bgPollIntervalMs：默认 5s、正常覆盖生效、超 2^31-1 夹到 MAX_TIMEOUT_MS", () => {
	assert.equal(bgPollIntervalMs({}), 5_000);
	assert.equal(bgPollIntervalMs({ PI_AUTO_BG_POLL_MS: "20" }), 20);
	for (const bad of ["", "abc", "0", "-5", "Infinity", "NaN"]) {
		assert.equal(bgPollIntervalMs({ PI_AUTO_BG_POLL_MS: bad }), 5_000, `坏值 ${JSON.stringify(bad)} 回落默认`);
	}
	for (const huge of [String(MAX_TIMEOUT_MS + 1), String(MAX_TIMEOUT_MS * 10), "1e300"]) {
		assert.equal(bgPollIntervalMs({ PI_AUTO_BG_POLL_MS: huge }), MAX_TIMEOUT_MS, `超上限 ${huge} 夹到 MAX_TIMEOUT_MS`);
	}
});

test("auto_bg：起进程、结束带回 rc 与日志路径指针（不内联长日志尾），并从 list 里移除", async () => {
	const h = createHost({ cwd: "/tmp" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		await h.boot();
		const r = await h.callTool("auto_bg", {
			action: "run",
			command: "sleep 0.05; for i in $(seq 1 40); do echo tail-line-$i; done; exit 7",
		});
		const job = r.details.job;
		assert.match(r.content[0].text, /后台命令已起/);
		assert.equal(readJobs().length, 1);
		assert.ok(await waitFor(() => h.woken().some((m) => /rc=7/.test(m.text))), "应带回 rc=7");
		const msg = h.woken().find((m) => /rc=7/.test(m.text));
		assert.ok(msg.text.includes(job.log), "唤醒消息必须包含日志路径");
		assert.ok(msg.text.length < 300, `唤醒消息要短（实得 ${msg.text.length} 字符）`);
		assert.doesNotMatch(msg.text, /tail-line-1\b/, "日志尾不内联进模型消息");
		assert.match(readFileSync(job.log, "utf8"), /tail-line-40/, "日志文件本身仍有尾部现场");
		assert.equal(readJobs().length, 0);
	} finally {
		h.cleanup();
	}
});

test("auto_bg：list / tail / cancel（kill 整个进程组）", async () => {
	const h = createHost({ cwd: "/tmp" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "50";
		await h.boot();
		const run = await h.callTool("auto_bg", { action: "run", command: "sleep 30" });
		const job = run.details.job;
		const list = await h.callTool("auto_bg", { action: "list" });
		assert.match(list.content[0].text, /running/);
		const tail = await h.callTool("auto_bg", { action: "tail", id: job.id });
		assert.match(tail.content[0].text, /日志/);
		const cancel = await h.callTool("auto_bg", { action: "cancel", id: "all" });
		assert.match(cancel.content[0].text, /已取消 1 条/);
		assert.equal(readJobs().length, 0);
	} finally {
		h.cleanup();
	}
});

test("auto_bg：rc 缺失但 pid 已死 ⇒ 按命令消失结单（bg-lost），索引移除并唤醒（P1-4）", async () => {
	const h = createHost();
	const wakes = [];
	// 归属判据按真实注入给（生产里 startedAt 一定有值）；缺它的旧口径会把 v1 条目当自己的。
	const ownScope = () => ({ sessionId: "s1", startedAt: new Date(Date.now() - 60_000).toISOString() });
	const unit = createBgUnit({ registerTool: () => undefined }, (m) => wakes.push(m), () => undefined, ownScope);
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		const dir = join(bgRoot(), "bg-lost");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "out.log"), "lost-tail-content");
		writeJobs([
			{
				id: "bg-lost",
				pid: 999_999,
				command: "long-command --flag",
				cwd: "/tmp",
				log: join(dir, "out.log"),
				rcFile: join(dir, "rc"),
				startedAt: new Date().toISOString(),
				// v2 起每条必带归属（v1 条目现在会被 retireLegacyBgJobs 退休，不再参与叫醒判定）。
				sessionId: "s1",
				origin: "session",
			},
		]);
		unit.refresh();
		assert.ok(await waitFor(() => wakes.some((m) => /后台命令消失/.test(m.text))), "死 pid 且无 rc 必须结单唤醒");
		const msg = wakes.find((m) => /后台命令消失/.test(m.text));
		assert.match(msg.text, /long-command --flag/);
		assert.ok(msg.text.includes(join(dir, "out.log")), "唤醒消息必须包含日志路径");
		assert.ok(msg.text.length < 300, `唤醒消息要短（实得 ${msg.text.length} 字符）`);
		assert.doesNotMatch(msg.text, /lost-tail-content/, "日志尾不内联进模型消息");
		assert.equal(msg.kind, "bg");
		assert.equal(readJobs().length, 0, "索引条目必须移除");
		assert.equal(existsSync(bgIndexPath()), false, "空索引落盘即删");
		assert.match(h.audit(), /"kind":"bg-lost","id":"bg-lost","pid":999999/);
	} finally {
		unit.dispose();
		h.cleanup();
	}
});

test("auto_bg 超时保底：到点仍在跑 ⇒ SIGTERM 进程组、结单唤醒、条目移除（bg-timeout）", async () => {
	const h = createHost({ cwd: "/tmp" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		await h.boot();
		const r = await h.callTool("auto_bg", { action: "run", command: "sleep 30", timeout: "300ms" });
		assert.match(r.content[0].text, /超时保底/);
		const job = r.details.job;
		assert.equal(job.timeoutMs, 300, "timeout 参数要落到条目里");
		assert.ok(await waitFor(() => h.woken().some((m) => /后台命令超时/.test(m.text)), { timeoutMs: 5_000 }), "过线必须叫醒，不能无限等");
		const msg = h.woken().find((m) => /后台命令超时/.test(m.text));
		assert.match(msg.text, /sleep 30/, "消息要带命令");
		assert.ok(msg.text.includes(job.log), "唤醒消息必须包含日志路径");
		assert.ok(msg.text.length < 300, `唤醒消息要短（实得 ${msg.text.length} 字符）`);
		assert.match(msg.text, /auto_bg\(\{timeout/, "消息要给出放大保底的办法");
		assert.equal(readJobs().length, 0, "超时条目必须移除（否则每条轮询都再叫一次）");
		assert.match(h.audit(), /"kind":"bg-timeout","id":"bg-/, "审计要落 bg-timeout");
		// 进程组真被杀：等一拍后 pid 不再活着（SIGTERM 对小 sleep 立即生效）
		assert.ok(await waitFor(() => !pidAliveOf(job.pid), { timeoutMs: 5_000 }), "进程组必须被杀掉");
	} finally {
		h.cleanup();
	}
});

test("auto_bg 超时保底：还没到线的活任务不许被误杀；旧条目按 startedAt 补算超时线", async () => {
	const h = createHost();
	const wakes = [];
	const ownScope = () => ({ sessionId: "s1", startedAt: new Date(Date.now() - 60_000).toISOString() });
	const unit = createBgUnit({ registerTool: () => undefined }, (m) => wakes.push(m), () => undefined, ownScope);
	const child = spawn("/bin/bash", ["-c", "sleep 30"], { detached: true, stdio: "ignore" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		const dir = join(bgRoot(), "bg-future");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "out.log"), "still-running");
		const now = Date.now();
		writeJobs([
			{
				id: "bg-future",
				pid: child.pid,
				command: "sleep 30",
				cwd: "/tmp",
				log: join(dir, "out.log"),
				rcFile: join(dir, "rc"),
				startedAt: new Date(now).toISOString(),
				timeoutMs: 3_600_000,
				deadlineAt: new Date(now + 3_600_000).toISOString(),
				sessionId: "s1",
				origin: "session",
			},
		]);
		unit.refresh();
		await sleep(200);
		assert.equal(wakes.length, 0, "离超时线还有 1h，不许叫醒");
		assert.equal(readJobs().length, 1, "还在跑的任务必须留在索引里");

		// 旧条目（没有 deadlineAt/timeoutMs）：startedAt 是 2 天前 ⇒ 默认 6h 保底已经过线
		const legacy = { ...readJobs()[0], id: "bg-legacy", startedAt: new Date(now - 2 * 86_400_000).toISOString() };
		delete legacy.deadlineAt;
		delete legacy.timeoutMs;
		writeJobs([legacy]);
		assert.ok(bgDeadlineAt(legacy) < now, "缺字段时按 startedAt + 默认值补算");
		assert.ok(await waitFor(() => wakes.some((m) => /后台命令超时/.test(m.text)), { timeoutMs: 5_000 }), "旧条目过线也要结单");
		assert.equal(readJobs().length, 0);
	} finally {
		unit.dispose();
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			/* 已被超时路径杀掉 */
		}
		h.cleanup();
	}
});

test("bgTimeoutMs：空/非法/≤0 回落 6h，正数按 env 值", () => {
	assert.equal(bgTimeoutMs({}), DEFAULT_BG_TIMEOUT_MS);
	assert.equal(DEFAULT_BG_TIMEOUT_MS, 6 * 3_600_000);
	assert.equal(bgTimeoutMs({ PI_AUTO_BG_TIMEOUT_MS: "" }), DEFAULT_BG_TIMEOUT_MS);
	assert.equal(bgTimeoutMs({ PI_AUTO_BG_TIMEOUT_MS: "0" }), DEFAULT_BG_TIMEOUT_MS, "保底不能被关掉");
	assert.equal(bgTimeoutMs({ PI_AUTO_BG_TIMEOUT_MS: "-5" }), DEFAULT_BG_TIMEOUT_MS);
	assert.equal(bgTimeoutMs({ PI_AUTO_BG_TIMEOUT_MS: "abc" }), DEFAULT_BG_TIMEOUT_MS);
	assert.equal(bgTimeoutMs({ PI_AUTO_BG_TIMEOUT_MS: "7200000" }), 7_200_000);
});

test("session_start 清孤儿 bg：索引里 pid≤1 或已死的条目删掉，现场目录留到 1 天", async () => {
	const h = createHost();
	try {
		await h.boot();
		const root = bgRoot();
		mkdirSync(root, { recursive: true });
		const fresh = join(root, "bg-live");
		const stale = join(root, "bg-stale");
		for (const dir of [fresh, stale]) {
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "rc"), "0");
		}
		const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
		utimesSync(stale, twoDaysAgo, twoDaysAgo);
		// 归属必填（v2）：没有 sessionId 的 v1 条目按「startedAt >= 会话开始」判领，测试不该靠那条兜底。
		const entry = (id, pid, dir) => ({
			id,
			pid,
			command: "sleep 1",
			cwd: "/tmp",
			log: join(dir, "out.log"),
			rcFile: join(dir, "rc"),
			startedAt: new Date().toISOString(),
			sessionId: "sess-1",
			origin: "session",
		});
		// 一条真活（当前进程）、一条已死 pid、两条脏 pid≤1；目录一个有人认领、一个超过 1 天没人认领。
		writeFileSync(
			bgIndexPath(),
			JSON.stringify([
				entry("bg-live", process.pid, fresh),
				// 已死且**没落 rc** 的条目才是「命令消失」；rc 还在的死条目按完成收货（见 session-scope ⑱#）。
				{ ...entry("bg-dead", 999_999, stale), rcFile: join(root, "bg-dead-missing.rc") },
				entry("bg-zero", 0, stale),
				entry("bg-neg", -1, stale),
			]),
		);

		await h.boot();
		assert.deepEqual(
			readJobs().map((j) => j.id),
			["bg-live"],
			"死 pid 与 pid≤1 的条目都该删",
		);
		assert.ok(existsSync(fresh), "还有条目的目录不能动");
		assert.equal(existsSync(stale), false, "没人认领且超过 1 天的目录该清掉");
		assert.match(h.audit(), /bg-prune/);
		// 删掉的死条目要留 `bg-lost` 审计（否则「命令被 kill」与「还在跑」在磁盘上不可区分，A3-P1-2）
		assert.match(h.audit(), /"kind":"bg-lost","id":"bg-dead","pid":999999/);
		assert.ok(
			await waitFor(() => h.woken().some((m) => /后台命令消失/.test(m.text))),
			"启动清理也要在本会话叫醒一次，否则命没了也没人收",
		);
	} finally {
		h.cleanup();
	}
});


test("bg 死索引被回收：不再钉住 job 目录，并落 bg-index-pruned（A3-P1-2）", async () => {
	const h = createHost();
	try {
		await h.boot();
		const root = bgRoot();
		mkdirSync(root, { recursive: true });
		const dir = join(root, "bg-pinned");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "rc"), "0");
		const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
		utimesSync(dir, twoDaysAgo, twoDaysAgo);
		const deadIndex = join(root, "999997.json");
		writeFileSync(
			deadIndex,
			JSON.stringify([
				{
					id: "bg-pinned",
					pid: 999_997,
					command: "sleep 1",
					cwd: "/tmp",
					log: join(dir, "out.log"),
					rcFile: join(dir, "rc"),
					startedAt: "",
				},
			]),
		);
		await h.boot();
		assert.equal(existsSync(deadIndex), false, "死会话的索引没人再收货");
		assert.equal(existsSync(dir), false, "索引没了才算「没人认领」，目录才能按年龄清");
		assert.match(h.audit(), /"kind":"bg-index-pruned","pid":999997/);
	} finally {
		h.cleanup();
	}
});


test("auto_bg 超时保底：procStart 核不上（pid 复用）⇒ 一律不发信号；核对得上才杀", async () => {
	const h = createHost();
	const wakes = [];
	const ownScope = () => ({ sessionId: "s1", startedAt: new Date(Date.now() - 60_000).toISOString() });
	const unit = createBgUnit({ registerTool: () => undefined }, (m) => wakes.push(m), () => undefined, ownScope);
	const victim = spawn("/bin/bash", ["-c", "sleep 60"], { detached: true, stdio: "ignore" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		const dir = join(bgRoot(), "bg-stale-id");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "out.log"), "reused pid");
		const past = new Date(Date.now() - 60_000).toISOString();
		const base = {
			id: "bg-stale-id",
			pid: victim.pid,
			command: "sleep 60",
			cwd: "/tmp",
			log: join(dir, "out.log"),
			rcFile: join(dir, "rc"),
			startedAt: past,
			timeoutMs: 1,
			deadlineAt: past,
			sessionId: "s1",
			origin: "session",
		};
		// 阴性控制：starttime 是别人的（旧 pid 的记录，pid 现在被 victim 复用）⇒ 不许杀
		writeJobs([{ ...base, procStart: "1" }]);
		unit.refresh();
		assert.ok(await waitFor(() => wakes.some((m) => /后台命令超时/.test(m.text)), { timeoutMs: 5_000 }), "过线仍要结单（叫醒不依赖杀）");
		assert.ok(!h.audit().includes('"kind":"bg-timeout-term"'), "身份不符时不许发 SIGTERM（审计里也不该有 bg-timeout-term）");
		assert.ok(pidAliveOf(victim.pid), "victim 必须还活着（阴性控制：去掉身份核对这条会变红）");
		assert.equal(readJobs().length, 0, "结单后条目照常移除");

		// 阳性：starttime 对得上 ⇒ 真的发 TERM 并杀掉进程组
		const dir2 = join(bgRoot(), "bg-real-id");
		mkdirSync(dir2, { recursive: true });
		writeFileSync(join(dir2, "out.log"), "mine");
		const victim2 = spawn("/bin/bash", ["-c", "sleep 60"], { detached: true, stdio: "ignore" });
		writeJobs([
			{
				...base,
				id: "bg-real-id",
				pid: victim2.pid,
				log: join(dir2, "out.log"),
				rcFile: join(dir2, "rc"),
				procStart: procStartOf(victim2.pid),
			},
		]);
		unit.refresh();
		assert.ok(
			await waitFor(() => !pidAliveOf(victim2.pid), { timeoutMs: 5_000 }),
			"身份核对通过 ⇒ 必须把这条命令的进程组杀掉",
		);
		assert.match(h.audit(), /"kind":"bg-timeout-term".*"identity":"starttime"/, "审计要写清用的是哪种身份判据");
	} finally {
		unit.dispose();
		for (const child of [victim]) {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				/* 已退出 */
			}
		}
		h.cleanup();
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


test("⑮ v1 老 bg 条目（无 sessionId）一律退休：不认领、不叫醒，落 bg-legacy-retired 后索引只剩 v2 条目", async () => {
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
		writeFileSync(
			bgIndexPath(),
			JSON.stringify([
				v1("bg-legacy-old", before, new Date(Date.now() - 3_600_000).toISOString()),
				v1("bg-legacy-new", after, new Date(Date.now() + 1_000).toISOString()),
			]),
		);
		await b.boot({ reason: "new" });
		await sleep(400);
		assert.equal(b.woken().length, 0, "v1 条目一条都不叫醒（旧口径会把「晚于会话开始」的那条认领）");
		assert.match(b.audit(), /"kind":"bg-legacy-retired","ids":\["bg-legacy-old","bg-legacy-new"\]/);
		assert.equal(readJobs().length, 0, "退休 = 从索引移除，不再长期挂着「休眠」条目");
		// 现场目录按年龄回收（条目没了就不再「有人认领」）：一天内的现场仍在，够人看。
		assert.ok(existsSync(before) && existsSync(after), "现场目录不在退休时删（out.log/rc 留一天）");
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

test("⑰ bg 退休审计按批指纹去重：同一批不重复刷，同进程第二批不同的老条目照常落审计", () => {
	const h = createHost({ sessionId: "s2" });
	try {
		const oldEntry = (id) => ({
			id,
			pid: process.pid,
			command: "sleep 1",
			cwd: "/tmp",
			log: "/tmp/out.log",
			rcFile: "/tmp/rc",
			startedAt: new Date(Date.now() - 60_000).toISOString(),
		});
		const retiredAudits = () => h.audit().match(/"kind":"bg-legacy-retired"/g)?.length ?? 0;

		writeJobs([oldEntry("d1")]);
		assert.equal(retireLegacyBgJobs().retired, 1);
		assert.equal(retiredAudits(), 1);

		// 同一批再来一遍（重复 reconcile / 写失败重试的等价场景）：没有可退休的 ⇒ 不再刷。
		writeJobs([oldEntry("d1")]);
		assert.equal(retireLegacyBgJobs().retired, 1);
		assert.equal(retiredAudits(), 1, "同一批重复退休不重复刷审计");

		// 同进程第二批（/new 后又来一份老索引）：旧键 `${pid}:${kind}` 会把它整批吞掉。
		writeJobs([oldEntry("d2")]);
		assert.equal(retireLegacyBgJobs().retired, 1);
		assert.equal(retiredAudits(), 2, "不同批必须各记一次");
		assert.match(h.audit(), /"kind":"bg-legacy-retired","ids":\["d2"\]/);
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



test("⑯b 冷启动收货 wake 有宽限：boot 不立刻注入（不抢用户 kickoff），宽限到点后才收货", async () => {
	const h = createHost({ sessionId: "s-grace", cwd: "/tmp" });
	try {
		await h.boot({ reason: "startup" });
		const dir = join(bgRoot(), "bg-grace");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "rc"), "9");
		writeJobs([
			{
				id: "bg-grace",
				pid: 999_999,
				command: "grace-cmd",
				cwd: "/tmp",
				log: join(dir, "out.log"),
				rcFile: join(dir, "rc"),
				startedAt: new Date(Date.now() - 60_000).toISOString(),
				sessionId: "s-grace",
				origin: "session",
				settledAt: new Date().toISOString(),
				rc: "9",
			},
		]);
		process.env.PI_AUTO_STARTUP_WAKE_MS = "80";
		await h.boot({ reason: "reload" });
		assert.equal(h.woken().filter((m) => /后台命令收货/.test(m.text)).length, 0, "宽限内不得立刻收货叫醒");
		assert.ok(await waitFor(() => h.woken().some((m) => /后台命令收货/.test(m.text))), "宽限到点后收货叫醒一次");
		const received = h.woken().find((m) => /后台命令收货/.test(m.text));
		assert.match(received.text, /rc=9/);
	} finally {
		h.cleanup();
	}
});
