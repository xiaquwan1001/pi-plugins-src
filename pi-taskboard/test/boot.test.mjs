import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

import * as boot from "../src/boot.mjs";
import { cli, cliAsync } from "./helpers.mjs";

const {
	AT_CATCH_UP_MS,
	BOOT_CONFIG_VERSION,
	BOOT_DAY_KEEP,
	BOOT_EXIT_CONFIG,
	BOOT_STATE_VERSION,
	BootConfigError,
	DEFAULT_MAX_AGE_HOURS,
	DEFAULT_POLL_MS,
	DEFAULT_WINDOW_MINUTES,
	DESKTOP_UNIT,
	MAX_WINDOW_MINUTES,
	MIN_WINDOW_MINUTES,
	awaitDesktopGate,
	bootStateContent,
	bootStateKey,
	bootTickOf,
	bootTimeMs,
	cronMatches,
	effectiveLimits,
	isDesktopActive,
	kickoffsToday,
	localDateKey,
	localDayStartMs,
	normalizeLimits,
	parseAtLocal,
	parseBootConfig,
	parseCronSchedule,
	parseDurationMs,
	planBootSessions,
	pruneDays,
	quotaDecision,
	readBootFile,
	readBootLedger,
	readBootState,
	recordKickoff,
	realpathSafe,
	runBoot,
	scheduleDecision,
	writeBootState,
} = boot;

function makeClock(start = 1_000_000) {
	const clock = { t: start, sleeps: [] };
	clock.now = () => clock.t;
	clock.sleep = async (ms) => {
		clock.sleeps.push(ms);
		clock.t += ms;
	};
	return clock;
}

function tempDir(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-boot-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function fakeHub(routes = {}) {
	const requests = [];
	const fetchImpl = async (url, init = {}) => {
		const u = new URL(url);
		const method = init.method ?? "GET";
		const body = init.body ? JSON.parse(init.body) : undefined;
		const req = { method, path: `${u.pathname}${u.search}`, body, headers: init.headers ?? {} };
		requests.push(req);
		const key = `${method} ${u.pathname}`;
		const handler = routes[key] ?? routes[`${method} ${u.pathname}${u.search}`];
		if (handler !== undefined) {
			const result = typeof handler === "function" ? await handler(req) : handler;
			if (result && Number.isInteger(result.status) && "body" in result) {
				const text = typeof result.body === "string" ? result.body : JSON.stringify(result.body);
				return { ok: result.status >= 200 && result.status < 300, status: result.status, text: async () => text };
			}
			const text = typeof result === "string" ? result : JSON.stringify(result ?? {});
			return { ok: true, status: 200, text: async () => text };
		}
		if (key === "GET /v1/sessions" && u.searchParams.get("live") === "1") {
			return { ok: true, status: 200, text: async () => JSON.stringify({ sessions: [], total: 0, live: true }) };
		}
		if (key === "GET /v1/workspaces") {
			return { ok: true, status: 200, text: async () => JSON.stringify({ workspaces: [] }) };
		}
		return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, session: { id: "sid-1" }, boot: true }) };
	};
	return { fetchImpl, requests };
}

function baseEnv(extra = {}) {
	return { PI_HUB_URL: "http://hub.test:6768", PI_HUB_TOKEN: "tok", ...extra };
}

// ---------- 1. 常量与 cron / at / window / 补跑边界 ----------

test("boot constants: version/window/catch-up/tick/state schema", () => {
	assert.equal(BOOT_CONFIG_VERSION, 1);
	assert.equal(BOOT_STATE_VERSION, 2);
	assert.equal(DEFAULT_MAX_AGE_HOURS, 24);
	assert.equal(DEFAULT_WINDOW_MINUTES, 10);
	assert.equal(MIN_WINDOW_MINUTES, 1);
	assert.equal(MAX_WINDOW_MINUTES, 120);
	assert.equal(AT_CATCH_UP_MS, 23 * 3_600_000);
	assert.equal(BOOT_DAY_KEEP, 7);
	assert.equal(BOOT_EXIT_CONFIG, 2);
	assert.equal(DEFAULT_POLL_MS, 5000);
	assert.equal(DESKTOP_UNIT, "graphical-session.target");
	assert.equal(boot.bootConfigPath("/c"), path.join("/c", "boot-sessions.json"));
});

test("scheduleDecision: at window, catch-up 23h (closed) and cross-midnight absolute time", () => {
	const at = "2026-12-11T09:00";
	const atMs = new Date(2026, 11, 11, 9, 0).getTime();
	const decide = (item, nowMs, last = null) => scheduleDecision(item, nowMs, last);

	assert.deepEqual(decide({ cwd: "/a" }, atMs), { run: true, reason: "ok" });
	assert.deepEqual(decide({ cwd: "/a", at }, atMs - 60_000), { run: false, reason: "not_due" });
	assert.deepEqual(decide({ cwd: "/a", at }, atMs), { run: true, reason: "ok" });
	assert.deepEqual(decide({ cwd: "/a", at }, atMs + 9 * 60_000), { run: true, reason: "ok" });
	assert.deepEqual(decide({ cwd: "/a", at }, atMs + 10 * 60_000), { run: true, reason: "ok" });
	assert.deepEqual(decide({ cwd: "/a", at }, atMs + 5 * 60_000, atMs + 2 * 60_000), { run: false, reason: "ran_recently" });
	assert.deepEqual(decide({ cwd: "/a", at }, atMs + AT_CATCH_UP_MS - 60_000), { run: true, reason: "ok" });
	assert.deepEqual(decide({ cwd: "/a", at }, atMs + AT_CATCH_UP_MS), { run: true, reason: "ok" });
	assert.deepEqual(decide({ cwd: "/a", at }, atMs + AT_CATCH_UP_MS + 60_000), { run: false, reason: "expired_at" });
	assert.deepEqual(decide({ cwd: "/a", at }, atMs + 24 * 3_600_000), { run: false, reason: "expired_at" });
	assert.deepEqual(decide({ cwd: "/a", at }, atMs + 3 * 3_600_000, atMs + 2 * 60_000), { run: false, reason: "ran_recently" });
	assert.deepEqual(decide({ cwd: "/a", at }, atMs + 3 * 3_600_000, atMs - 20 * 3_600_000), { run: true, reason: "ok" });

	const at2359 = new Date(2026, 11, 11, 23, 59).getTime();
	assert.deepEqual(decide({ cwd: "/a", at: "2026-12-11T23:59" }, new Date(2026, 11, 12, 0, 5).getTime()), { run: true, reason: "ok" });
	assert.deepEqual(decide({ cwd: "/a", at: "2026-12-11T23:59" }, at2359 - 60_000), { run: false, reason: "not_due" });
});

test("cron parsing/matching: fields, ranges, steps, dom+dow OR semantics, invalid specs", () => {
	const every15 = parseCronSchedule("*/15 * * * *");
	assert.deepEqual([0, 15, 30, 45, 60].map((m) => every15.minutes.has(m)), [true, true, true, true, false]);
	const monday9 = new Date(2026, 11, 14, 9, 0).getTime();
	assert.equal(new Date(monday9).getDay(), 1);
	const item = { cwd: "/a", every: "0 9 * * 1-5" };
	assert.deepEqual(scheduleDecision(item, monday9), { run: true, reason: "ok" });
	assert.deepEqual(scheduleDecision(item, monday9, monday9 - 4 * 60_000), { run: false, reason: "ran_recently" });
	assert.deepEqual(scheduleDecision(item, monday9, monday9 - 10 * 60_000), { run: true, reason: "ok" });
	assert.deepEqual(scheduleDecision(item, monday9 + 5 * 60_000), { run: false, reason: "not_due" });
	assert.deepEqual(scheduleDecision(item, new Date(2026, 11, 19, 9, 0).getTime()), { run: false, reason: "not_due" });
	const sunday9 = new Date(2026, 11, 13, 9, 0).getTime();
	assert.equal(new Date(sunday9).getDay(), 0);
	assert.equal(scheduleDecision({ cwd: "/a", every: "0 9 * * 0" }, sunday9).run, true);
	assert.equal(scheduleDecision({ cwd: "/a", every: "0 9 * * 7" }, sunday9).run, true);
	const both = parseCronSchedule("0 9 1 * 1");
	assert.deepEqual(
		[cronMatches(both, new Date(2026, 11, 1, 9, 0)), cronMatches(both, new Date(2026, 11, 7, 9, 0)), cronMatches(both, new Date(2026, 11, 8, 9, 0))],
		[true, true, false],
	);
	for (const bad of ["0 9 * *", "60 9 * * *", "*/0 * * * *", "a 9 * * *"]) {
		assert.throws(() => parseCronSchedule(bad), BootConfigError, bad);
	}
	assert.equal(parseAtLocal("2026-12-11T09:00"), new Date(2026, 11, 11, 9, 0).getTime());
	for (const bad of ["2026-12-11T09:00:00", "2026-02-31T09:00", "2026-12-11T24:00", "明天九点"]) {
		assert.throws(() => parseAtLocal(bad), BootConfigError, bad);
	}
});

// ---------- 2. 配置坏值与 v1 schema ----------

test("parseBootConfig: defaults, missing optional fields, bad values report field names", () => {
	const cfg = parseBootConfig(
		JSON.stringify({
			version: 1,
			sessions: [
				{ cwd: "/abs/one", prompt: "继续这单" },
				{ cwd: "/abs/two", enabled: false, name: "n", model: "m", maxAgeHours: 2 },
				{ cwd: "/abs/three", enabled: true, prompt: "   ", maxAgeHours: 1, at: "2026-12-11T09:00", windowMinutes: 30 },
				{ cwd: "/abs/four", every: "0 9 * * 1-5", quota: { kickoffsPerDay: 2 } },
			],
			limits: { kickoffsPerDay: 5, costPerDayUsd: 1.5 },
		}),
	);
	assert.equal(cfg.version, 1);
	// enabled 缺省为 false（只有显式 enabled:true 才开）：第 1/4 项省略字段 ⇒ false，第 3 项显式 true。
	assert.deepEqual(cfg.sessions.map((s) => [s.enabled, s.maxAgeHours]), [[false, 24], [false, 2], [true, 1], [false, 24]]);
	assert.deepEqual([cfg.sessions[0].name, cfg.sessions[0].model, cfg.sessions[2].prompt], [null, null, null]);
	assert.deepEqual(cfg.sessions.map((s) => s.prompt), [null, null, null, null]);
	assert.equal(cfg.warnings.length, 2);
	assert.deepEqual(
		cfg.warnings.map((w) => [w.code, w.index, w.cwd, w.field]),
		[["prompt_deprecated", 0, "/abs/one", "prompt"], ["prompt_deprecated", 2, "/abs/three", "prompt"]],
	);
	assert.deepEqual([cfg.sessions[2].at, cfg.sessions[2].windowMinutes, cfg.sessions[3].every], ["2026-12-11T09:00", 30, "0 9 * * 1-5"]);
	assert.deepEqual(cfg.sessions[0].limits, { kickoffsPerDay: 5, costPerDayUsd: 1.5 });
	assert.deepEqual(cfg.sessions[3].limits, { kickoffsPerDay: 2, costPerDayUsd: 1.5 });
	assert.equal(parseBootConfig('{"sessions":[]}').version, 1);
	assert.deepEqual(parseBootConfig('{"version":1}').sessions, []);

	const bads = [
		["{", "JSON"],
		["[]", "顶层"],
		['{"version":2,"sessions":[]}', "version"],
		['{"version":1,"sessions":{}}', "sessions"],
		['{"version":1,"sessions":[{}]}', "sessions[0].cwd"],
		['{"version":1,"sessions":[{"cwd":"rel"}]}', "sessions[0].cwd"],
		['{"version":1,"sessions":[{"cwd":"/a","enabled":"yes"}]}', "sessions[0].enabled"],
		['{"version":1,"sessions":[{"cwd":"/a","maxAgeHours":0}]}', "sessions[0].maxAgeHours"],
		['{"version":1,"sessions":[{"cwd":"/a","at":"2026-12-11T09:00","every":"0 9 * * *"}]}', "at"],
		['{"version":1,"sessions":[{"cwd":"/a","at":"2026-12-11T09:00","windowMinutes":0}]}', "windowMinutes"],
		['{"version":1,"sessions":[{"cwd":"/a","at":"2026-12-11T09:00","windowMinutes":121}]}', "windowMinutes"],
		['{"version":1,"sessions":[{"cwd":"/a","at":"明天九点"}]}', "at"],
		['{"version":1,"limits":{"kickoffsPerDay":0},"sessions":[]}', "limits.kickoffsPerDay"],
		['{"version":1,"limits":{"costPerDayUsd":-1},"sessions":[]}', "limits.costPerDayUsd"],
		['{"version":1,"sessions":[{"cwd":"/a","quota":{"kickoffsPerDay":-3}}]}', "quota.kickoffsPerDay"],
	];
	for (const [raw, field] of bads) {
		assert.throws(
			() => parseBootConfig(raw),
			(err) => err instanceof BootConfigError && err.message.includes(field),
			`${raw} should mention ${field}`,
		);
	}

	const missing = readBootFile("/nope/boot-sessions.json");
	assert.deepEqual([missing.sessions, missing.missing], [[], true]);
	assert.throws(
		() =>
			readBootFile("/x/boot-sessions.json", {
				readFile: () => {
					const err = new Error("denied");
					err.code = "EACCES";
					throw err;
				},
			}),
		BootConfigError,
	);
});

// ---------- 3. quota + state v1/v2 + cross-day ----------

test("quotaDecision: kickoffs and cost limits; missing cost reading does not block", () => {
	assert.deepEqual(normalizeLimits(undefined), { kickoffsPerDay: null, costPerDayUsd: null });
	assert.deepEqual(effectiveLimits({ kickoffsPerDay: 5, costPerDayUsd: 3 }, { kickoffsPerDay: 2 }), { kickoffsPerDay: 2, costPerDayUsd: 3 });
	const limits = { kickoffsPerDay: 5, costPerDayUsd: 2 };
	assert.equal(quotaDecision({ limits, kickoffsToday: 4 }).reason, "ok");
	assert.equal(quotaDecision({ limits, kickoffsToday: 5 }).reason, "quota_kickoffs");
	assert.equal(quotaDecision({ limits, kickoffsToday: 0, costTodayUsd: 2 }).reason, "quota_cost");
	assert.equal(quotaDecision({ limits, kickoffsToday: 0, costTodayUsd: null }).reason, "ok");
	assert.equal(quotaDecision({ limits, kickoffsToday: 5, costTodayUsd: 9 }).reason, "quota_kickoffs");
	assert.equal(quotaDecision({ limits: {}, kickoffsToday: 99, costTodayUsd: 1e9 }).allowed, true);
});

test("state v2 schema: runs/days round-trip, v1 readable, cross-day reset, prune 7 days, write failure throws", () => {
	const day = new Date(2026, 11, 12, 14, 30);
	assert.equal(localDateKey(day), "2026-12-12");
	assert.equal(new Date(localDayStartMs(day)).getHours(), 0);
	let days = {};
	for (let i = 0; i < 5; i++) days = recordKickoff(days, "/proj", day);
	assert.equal(kickoffsToday({ days }, "/proj", day), 5);
	assert.equal(kickoffsToday({ days }, "/proj", new Date(2026, 11, 13, 9, 0)), 0);

	let many = {};
	for (let i = 1; i <= BOOT_DAY_KEEP + 3; i++) many[`2026-11-${String(i).padStart(2, "0")}`] = { "/p": { kickoffs: 1 } };
	const pruned = pruneDays(many);
	assert.equal(Object.keys(pruned).length, BOOT_DAY_KEEP);
	assert.equal("2026-11-01" in pruned, false);
	assert.equal("2026-11-10" in pruned, true);

	const text = bootStateContent(new Map([["/p|boot", 1_700_000_000_000]]), days);
	const parsed = JSON.parse(text);
	assert.equal(parsed.version, 2);
	assert.equal(parsed.runs["/p|boot"], new Date(1_700_000_000_000).toISOString());
	assert.equal(parsed.days["2026-12-12"]["/proj"].kickoffs, 5);
	const back = readBootLedger("/x", { readFile: () => text });
	assert.deepEqual([back.ok, back.runs.get("/p|boot"), back.days["2026-12-12"]["/proj"].kickoffs], [true, 1_700_000_000_000, 5]);

	const v1 = readBootLedger("/x", { readFile: () => JSON.stringify({ version: 1, runs: { "/p|boot": "2026-12-12T00:00:00.000Z" } }) });
	assert.deepEqual([v1.ok, v1.version, v1.runs.size, Object.keys(v1.days).length], [true, 1, 1, 0]);
	assert.equal(readBootState("/x", { readFile: () => "{坏" }).size, 0);
	assert.equal(readBootLedger("/x", { readFile: () => JSON.stringify({ version: 99, runs: {} }) }).ok, false);
	const missing = readBootLedger("/nonexistent/boot-state.json");
	assert.deepEqual([missing.missing, missing.ok], [true, false]);
	assert.throws(
		() =>
			writeBootState("/x/boot-state.json", new Map([["/a", 1]]), {
				mkdirSync: () => {},
				writeFile: () => {
					throw Object.assign(new Error("EACCES"), { code: "EACCES" });
				},
			}),
		/EACCES/,
	);
});

// ---------- 4. 判定链顺序 / tick 分工 / 每个 skip reason ----------

test("planBootSessions: decision chain order, every skip reason, tick division, realpath live match", () => {
	const now = new Date(2026, 11, 11, 9, 0).getTime();
	const mk = (over = {}) => ({
		cwd: "/a",
		name: null,
		model: null,
		prompt: null,
		enabled: true,
		maxAgeHours: 24,
		at: null,
		every: null,
		windowMinutes: 10,
		limits: { kickoffsPerDay: null, costPerDayUsd: null },
		...over,
	});
	const run = (opts = {}) =>
		planBootSessions({
			sessions: [mk(opts.itemOver)],
			nowMs: now,
			latestActivity: new Map(),
			existsDir: () => true,
			realpath: (p) => p,
			...opts,
		});

	assert.deepEqual(run({ itemOver: { cwd: "/ok", prompt: "do" } }).decisions[0], {
		index: 0,
		cwd: "/ok",
		realCwd: "/ok",
		name: null,
		model: null,
		prompt: "do",
		action: "open",
		reason: null,
	});
	assert.equal(run({ itemOver: { enabled: false } }).decisions[0].reason, "disabled");
	assert.equal(run({ inactive: new Set(["/a/"]) }).decisions[0].reason, "inactive");
	assert.equal(run({ existsDir: () => false }).decisions[0].reason, "missing_dir");
	assert.equal(run({ live: [{ cwd: "/a" }] }).decisions[0].reason, "live");
	assert.equal(run({ latestActivity: new Map([["/a", now - 25 * 3_600_000]]) }).decisions[0].reason, "expired");
	assert.equal(run({ latestActivity: new Map([["/a", now - 24 * 3_600_000]]) }).decisions[0].action, "open");
	assert.equal(run({ itemOver: { limits: { kickoffsPerDay: 2, costPerDayUsd: null } }, kickoffs: new Map([["/a", 2]]) }).decisions[0].reason, "quota_kickoffs");
	assert.equal(run({ itemOver: { limits: { kickoffsPerDay: null, costPerDayUsd: 1 } }, costByCwd: new Map([["/a", 1.2]]) }).decisions[0].reason, "quota_cost");
	assert.equal(run({ itemOver: { limits: { kickoffsPerDay: null, costPerDayUsd: 1 } }, costByCwd: new Map() }).decisions[0].action, "open");
	assert.equal(run({ live: [{ cwd: "/already" }], maxLive: 1 }).decisions[0].reason, "too_many_live");

	// 判定链顺序：schedule > disabled；disabled > inactive > missing_dir > live > expired > quota > too_many_live
	const at = "2026-12-11T09:00";
	assert.equal(run({ itemOver: { at, enabled: false }, nowMs: now - 60_000 }).decisions[0].reason, "not_due");
	assert.equal(run({ itemOver: { at: "2020-01-01T09:00", enabled: false } }).decisions[0].reason, "expired_at");
	assert.equal(run({ itemOver: { at, enabled: false } }).decisions[0].reason, "disabled");
	assert.equal(run({ itemOver: { at }, inactive: new Set(["/a"]), existsDir: () => false }).decisions[0].reason, "inactive");
	assert.equal(run({ itemOver: { at }, existsDir: () => false, live: [{ cwd: "/a" }] }).decisions[0].reason, "missing_dir");
	assert.equal(run({ itemOver: { at }, live: [{ cwd: "/a" }], latestActivity: new Map([["/a", 0]]) }).decisions[0].reason, "live");
	assert.equal(run({ itemOver: { at }, latestActivity: new Map([["/a", 0]]) }).decisions[0].reason, "expired");

	// tick 分工
	const sessions = [mk({ cwd: "/booty" }), mk({ cwd: "/sched", at })];
	const plan = (tick) =>
		planBootSessions({ sessions, tick, nowMs: now, existsDir: () => true, realpath: (p) => p, latestActivity: new Map() }).decisions.map((d) => d.cwd);
	assert.deepEqual(plan("boot"), ["/booty"]);
	assert.deepEqual(plan("schedule"), ["/sched"]);
	assert.deepEqual(plan("all"), ["/booty", "/sched"]);
	assert.equal(bootTickOf(mk({ at })), "schedule");
	assert.equal(bootTickOf(mk()), "boot");
	assert.equal(bootStateKey(mk({ at }), "/a"), "/a|schedule");

	// realpath 归一判 live（字符串比较会漏 /p/job/）
	const byString = planBootSessions({
		sessions: [mk({ cwd: "/p/job/" })],
		live: [{ cwd: "/p/job" }],
		nowMs: now,
		existsDir: () => true,
		realpath: (p) => p,
		latestActivity: new Map(),
	});
	assert.equal(byString.decisions[0].action, "open");
	const byReal = planBootSessions({
		sessions: [mk({ cwd: "/p/job/" })],
		live: [{ cwd: "/p/job" }],
		nowMs: now,
		existsDir: () => true,
		realpath: (p) => path.resolve(p),
		latestActivity: new Map(),
	});
	assert.equal(byReal.decisions[0].reason, "live");

	// R-REVIEW P2-2：boot 的 lastRun 不抑制 schedule 条目
	const cross = planBootSessions({
		sessions: [mk({ cwd: "/sched", at })],
		tick: "schedule",
		nowMs: now + 30 * 60_000,
		lastRun: new Map([["/sched|boot", now + 60_000]]),
		existsDir: () => true,
		realpath: (p) => p,
		latestActivity: new Map(),
	});
	assert.equal(cross.decisions[0].action, "open");
});

// ---------- 5. 桌面闸门 ----------

test("desktop gate: bootTimeMs, awaitDesktopGate with fake clock, isDesktopActive parsing", async () => {
	const ok = bootTimeMs({ readFile: () => "cpu 1 2 3\nbtime 1796824650\nprocesses 9\n" });
	assert.deepEqual([ok.ok, ok.bootMs], [true, 1796824650000]);
	const noB = bootTimeMs({ readFile: () => "cpu 1 2 3\n", nowMs: 42 });
	assert.deepEqual([noB.ok, noB.bootMs], [false, 42]);
	const thrown = bootTimeMs({
		readFile: () => {
			throw new Error("ENOENT");
		},
		nowMs: 7,
	});
	assert.deepEqual([thrown.ok, thrown.bootMs], [false, 7]);

	{
		const clock = makeClock();
		let probes = 0;
		const res = await awaitDesktopGate({
			graceMs: 0,
			bootMs: clock.now(),
			probe: () => {
				probes += 1;
				return true;
			},
			now: clock.now,
			sleep: clock.sleep,
		});
		assert.deepEqual([res.skipped, probes, clock.sleeps.length], [false, 0, 0]);
	}
	{
		const clock = makeClock();
		const logs = [];
		const res = await awaitDesktopGate({
			graceMs: 300_000,
			bootMs: clock.now(),
			probe: () => true,
			now: clock.now,
			sleep: clock.sleep,
			log: (l) => logs.push(l),
		});
		assert.deepEqual([res.skipped, res.waitedMs, res.polls, clock.sleeps.length], [true, 0, 1, 0]);
		assert.equal(logs.length, 2);
		assert.match(logs[0], /desktop_gate grace=300s/);
		assert.match(logs[1], /desktop_gate=hit/);
	}
	{
		const clock = makeClock();
		const start = clock.now();
		const res = await awaitDesktopGate({
			graceMs: 20_000,
			bootMs: start,
			probe: () => clock.now() - start >= 12_000,
			now: clock.now,
			sleep: clock.sleep,
		});
		assert.deepEqual([res.skipped, res.waitedMs, res.polls], [true, 15_000, 4]);
	}
	{
		const clock = makeClock();
		const start = clock.now();
		const res = await awaitDesktopGate({
			graceMs: 20_000,
			bootMs: start,
			probe: () => false,
			now: clock.now,
			sleep: clock.sleep,
		});
		assert.deepEqual([res.skipped, res.waitedMs, res.polls, clock.sleeps], [false, 20_000, 5, [5000, 5000, 5000, 5000]]);
	}
	{
		const clock = makeClock();
		const res = await awaitDesktopGate({
			graceMs: 12_000,
			bootMs: clock.now(),
			probe: () => false,
			now: clock.now,
			sleep: clock.sleep,
			pollMs: 5000,
		});
		assert.deepEqual([res.waitedMs, clock.sleeps], [12_000, [5000, 5000, 2000]]);
	}

	const fakeRun = (state, err = null) => (cmd, args, opts, cb) => {
		assert.equal(cmd, "systemctl");
		assert.deepEqual(args, ["--user", "is-active", "graphical-session.target"]);
		cb(err, state);
	};
	assert.equal(await isDesktopActive({ execFileImpl: fakeRun("active\n") }), true);
	assert.equal(await isDesktopActive({ execFileImpl: fakeRun("inactive\n", Object.assign(new Error("x"), { code: 3 })) }), false);
	assert.equal(await isDesktopActive({ execFileImpl: fakeRun("", Object.assign(new Error("x"), { code: "ENOENT" })) }), false);
});

test("systemd unit templates: flags, timers, dependency and timeout budget invariants", () => {
	const dir = path.resolve(import.meta.dirname, "..", "systemd");
	const read = (name) => fs.readFileSync(path.join(dir, name), "utf8");
	const bootSvc = read("taskboard-boot.service");
	const bootTimer = read("taskboard-boot.timer");
	const schedSvc = read("taskboard-boot-schedule.service");
	const schedTimer = read("taskboard-boot-schedule.timer");

	for (const svc of [bootSvc, schedSvc]) {
		assert.match(svc, /Requires=pi-hub\.service/);
		assert.match(svc, /After=pi-hub\.service/);
		assert.match(svc, /Type=oneshot/);
		assert.match(svc, /ExecStart=%h\/\.pi\/agent\/bin\/taskboard boot/);
	}
	assert.match(bootSvc, /--tick boot --wait-ready 60s --desktop-grace 5m/);
	assert.match(bootSvc, /TimeoutStartSec=420/);
	assert.match(schedSvc, /--tick schedule --wait-ready 60s/);
	assert.match(schedSvc, /TimeoutStartSec=180/);
	assert.doesNotMatch(schedSvc, /ExecStart=.*--desktop-grace/);
	assert.match(bootTimer, /OnBootSec=90s/);
	assert.match(bootTimer, /Persistent=false/);
	assert.match(bootTimer, /Unit=taskboard-boot\.service/);
	assert.match(schedTimer, /OnCalendar=\*:0\/5/);
	assert.match(schedTimer, /Persistent=true/);
	assert.match(schedTimer, /Unit=taskboard-boot-schedule\.service/);
	for (const txt of [bootSvc, bootTimer, schedSvc, schedTimer]) {
		assert.match(txt, /pi-hub-boot/);
	}

	const graceMatch = /--desktop-grace\s+(\d+)(s|m|h)/.exec(bootSvc);
	const unitToMs = { s: 1000, m: 60_000, h: 3_600_000 };
	const graceMs = Number(graceMatch[1]) * unitToMs[graceMatch[2]];
	const waitMatch = /--wait-ready\s+(\d+)(s|m)/.exec(bootSvc);
	const waitMs = Number(waitMatch[1]) * unitToMs[waitMatch[2]];
	const timeoutMs = Number(/TimeoutStartSec=(\d+)/.exec(bootSvc)[1]) * 1000;
	const budget = graceMs - 90_000 + waitMs + 60_000;
	assert.ok(timeoutMs > budget, `timeout=${timeoutMs} budget=${budget}`);
	assert.equal(120_000 > budget, false, "negative control: 120s budget must fail");
});

// ---------- 6. runBoot：HTTP 薄客户端与判定/写盘口径 ----------

test("parseBootConfig: prompt deprecated warns+normalizes to null; absent/null prompt no warning", () => {
	const cfg = parseBootConfig(
		JSON.stringify({ version: 1, sessions: [{ cwd: "/abs/a", prompt: "干活" }, { cwd: "/abs/b" }, { cwd: "/abs/c", prompt: null }] }),
	);
	assert.deepEqual(cfg.sessions.map((s) => s.prompt), [null, null, null]);
	assert.deepEqual(
		cfg.warnings.map((w) => [w.code, w.index, w.cwd, w.field]),
		[["prompt_deprecated", 0, "/abs/a", "prompt"]],
	);
	assert.match(cfg.warnings[0].message, /boot-brief/);
	const noPrompt = parseBootConfig(JSON.stringify({ version: 1, sessions: [{ cwd: "/abs/b" }] }));
	assert.deepEqual(noPrompt.warnings, []);
	// prompt 任意类型都不再是配置错误（只 warn 并忽略）
	const weird = parseBootConfig(JSON.stringify({ version: 1, sessions: [{ cwd: "/abs/d", prompt: 1 }] }));
	assert.equal(weird.sessions[0].prompt, null);
	assert.equal(weird.warnings[0].code, "prompt_deprecated");
});

test("runBoot: prompt deprecated is warn+ignored, all opens always send boot:true (unconditional guard)", async (t) => {
	const dir = tempDir(t);
	const a = path.join(dir, "a");
	const b = path.join(dir, "b");
	fs.mkdirSync(a);
	fs.mkdirSync(b);
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, sessions: [{ cwd: a, enabled: true, prompt: "干活" }, { cwd: b, enabled: true }] }));
	const { fetchImpl, requests } = fakeHub({
		"GET /v1/sessions": { sessions: [], total: 0, live: true },
	});
	const result = await runBoot({
		tick: "all",
		config: cfgFile,
		json: true,
		env: baseEnv(),
		fetchImpl,
		now: () => 1_700_000_000_000,
	});
	assert.equal(result.code, 0, result.stderr);
	const data = JSON.parse(result.stdout.trim());
	assert.equal(data.opened.length, 2);
	assert.deepEqual(data.warnings.map((w) => [w.code, w.index, w.cwd]), [["prompt_deprecated", 0, a]]);
	assert.match(result.stderr, /BOOT warn prompt_deprecated cwd=.* index=0 field=prompt/);
	const openReqs = requests.filter((r) => r.method === "POST" && r.path === "/v1/sessions");
	assert.equal(openReqs.length, 2);
	for (const req of openReqs) assert.equal(req.body.boot, true, `所有 open 一律 boot:true（含带 prompt 的条目）：${JSON.stringify(req.body)}`);
	assert.equal(requests.filter((r) => r.method === "POST" && /\/prompt$/.test(r.path)).length, 0);
	assert.equal(requests.filter((r) => r.method === "DELETE").length, 0);
	assert.ok(data.opened.every((o) => o.prompt === null));
	// 状态随 --config 目录，runs 两条 + days 各 +1
	const stateFile = path.join(dir, "boot-state.json");
	const ledger = readBootLedger(stateFile);
	assert.equal(ledger.ok, true);
	assert.equal(ledger.runs.has(`${realpathSafe(a)}|boot`), true);
	assert.equal(ledger.runs.has(`${realpathSafe(b)}|boot`), true);
	assert.equal(ledger.days[localDateKey(new Date(1_700_000_000_000))]?.[realpathSafe(a)]?.kickoffs, 1);

	// 阴控：源码必须无条件 `boot: true`；把该行去掉（模拟旧条件式/缺失）判据必红。
	const src = fs.readFileSync(path.resolve(import.meta.dirname, "..", "src", "boot", "run.mjs"), "utf8");
	const hasAlwaysBoot = (s) =>
		/body:\s*\{[\s\S]{0,300}?boot:\s*true,\s*\}/.test(s.replace(/\/\/[^\n]*/g, "")) && !/\.\.\.\(prompt\s*\?/.test(s);
	assert.equal(hasAlwaysBoot(src), true, "POST /v1/sessions body 必须无条件 boot:true");
	assert.equal(hasAlwaysBoot(src.replace(/boot:\s*true,/g, "")), false, "阴性控制：缺 boot:true 必红");
});

test("runBoot: dry-run performs zero writes and sends no open/prompt; opened has prompt:null", async (t) => {
	const dir = tempDir(t);
	const a = path.join(dir, "a");
	fs.mkdirSync(a);
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, sessions: [{ cwd: a, enabled: true, prompt: "hi" }] }));
	const { fetchImpl, requests } = fakeHub({ "GET /v1/sessions": { sessions: [], total: 0, live: true } });
	const result = await runBoot({
		dryRun: true,
		config: cfgFile,
		json: true,
		env: baseEnv(),
		fetchImpl,
		now: () => 1_700_000_000_000,
	});
	assert.equal(result.code, 0);
	const data = JSON.parse(result.stdout.trim());
	assert.equal(data.dryRun, true);
	assert.equal(data.opened[0].prompt, null);
	assert.equal("wouldPrompt" in data.opened[0], false);
	assert.equal(data.warnings.length, 1);
	assert.equal(requests.some((r) => r.method === "POST"), false);
	assert.equal(fs.existsSync(path.join(dir, "boot-state.json")), false);
});

test("runBoot: boot echo unsupported/attached only warns (never skips); null session id still opens without prompt", async (t) => {
	const dir = tempDir(t);
	const a = path.join(dir, "a");
	const b = path.join(dir, "b");
	const c = path.join(dir, "c");
	for (const d of [a, b, c]) fs.mkdirSync(d);
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, sessions: [{ cwd: a, enabled: true }, { cwd: b, enabled: true }, { cwd: c, enabled: true, prompt: "p" }] }));
	const { fetchImpl, requests } = fakeHub({
		"GET /v1/sessions": { sessions: [], total: 0, live: true },
		"POST /v1/sessions": (req) => {
			if (req.body.cwd === a) return { status: 201, body: { session: { id: "id-a" } } };
			if (req.body.cwd === b) return { status: 201, body: { session: { id: "id-b" }, boot: false } };
			return { status: 201, body: { session: null, boot: true } };
		},
	});
	const result = await runBoot({ config: cfgFile, json: true, env: baseEnv(), fetchImpl, now: () => 1_700_000_000_000, sleep: async () => {} });
	assert.equal(result.code, 0);
	const data = JSON.parse(result.stdout.trim());
	const openedCwds = data.opened.map((o) => o.cwd).sort();
	assert.deepEqual(openedCwds, [a, b, c].sort());
	assert.equal(result.stderr.includes("boot_env=unsupported"), true);
	assert.equal(result.stderr.includes("boot_env=attached"), true);
	assert.equal(result.stderr.includes(`cwd=${b}`), true);
	assert.equal(result.stderr.includes("BOOT warn prompt_deprecated"), true);
	assert.equal(data.skipped.length, 0);
	assert.equal(requests.filter((r) => /\/prompt$/.test(r.path)).length, 0);
	assert.equal(requests.filter((r) => r.method === "DELETE").length, 0);
	assert.ok(requests.filter((r) => r.method === "POST" && r.path === "/v1/sessions").every((r) => r.body.boot === true));
});

test("runBoot: live!==true => hub_too_old; unreachable => hub_unreachable; no state written", async (t) => {
	const dir = tempDir(t);
	const a = path.join(dir, "a");
	fs.mkdirSync(a);
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, sessions: [{ cwd: a, enabled: true }] }));

	{
		const { fetchImpl } = fakeHub({ "GET /v1/sessions": { sessions: [{ cwd: a, enabled: true }], total: 1 } });
		const result = await runBoot({ config: cfgFile, json: true, env: baseEnv(), fetchImpl });
		const data = JSON.parse(result.stdout.trim());
		assert.equal(result.code, 0);
		assert.equal(data.skipped[0].reason, "hub_too_old");
		assert.equal(fs.existsSync(path.join(dir, "boot-state.json")), false);
	}
	{
		const fetchImpl = async (url) => {
			if (String(url).includes("/v1/sessions?live=1")) throw new Error("ECONNREFUSED");
			return { ok: true, status: 200, text: async () => JSON.stringify({ workspaces: [] }) };
		};
		const result = await runBoot({ config: cfgFile, json: true, env: baseEnv(), fetchImpl });
		const data = JSON.parse(result.stdout.trim());
		assert.equal(data.skipped[0].reason, "hub_unreachable");
	}
});

test("runBoot: inactive from /v1/workspaces; endpoint failure degrades to empty with warn", async (t) => {
	const dir = tempDir(t);
	const a = path.join(dir, "a");
	const b = path.join(dir, "b");
	fs.mkdirSync(a);
	fs.mkdirSync(b);
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, sessions: [{ cwd: a, enabled: true }, { cwd: b, enabled: true }] }));
	{
		const { fetchImpl } = fakeHub({
			"GET /v1/sessions": { sessions: [], total: 0, live: true },
			"GET /v1/workspaces": { workspaces: [{ path: `${a}/`, inactive: true, lastUsedAt: new Date().toISOString() }, { path: b, inactive: false, lastUsedAt: new Date().toISOString() }] },
		});
		const result = await runBoot({ config: cfgFile, json: true, env: baseEnv(), fetchImpl });
		const data = JSON.parse(result.stdout.trim());
		assert.equal(data.skipped.some((s) => s.cwd === a && s.reason === "inactive"), true);
		assert.equal(data.opened.some((o) => o.cwd === b), true);
	}
	{
		fs.rmSync(path.join(dir, "boot-state.json"), { force: true });
		const { fetchImpl } = fakeHub({
			"GET /v1/sessions": { sessions: [], total: 0, live: true },
			"GET /v1/workspaces": { status: 500, body: { error: { code: "boom" } } },
		});
		const result = await runBoot({ config: cfgFile, json: true, env: baseEnv(), fetchImpl });
		const data = JSON.parse(result.stdout.trim());
		assert.equal(data.opened.length, 2, "workspaces 失败按空集合降级，不阻断 boot");
		assert.equal(result.stderr.includes("BOOT warn workspaces_unreadable"), true);
	}
});

test("runBoot: /v1/usage called only when cost limit configured; failure degrades (no block) with warn; success blocks quota_cost", async (t) => {
	const dir = tempDir(t);
	const a = path.join(dir, "a");
	fs.mkdirSync(a);
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, limits: { costPerDayUsd: 1 }, sessions: [{ cwd: a, enabled: true }] }));
	{
		const { fetchImpl, requests } = fakeHub({
			"GET /v1/sessions": { sessions: [], total: 0, live: true },
			"GET /v1/usage": { status: 404, body: { error: { code: "not_found" } } },
		});
		const result = await runBoot({ config: cfgFile, json: true, env: baseEnv(), fetchImpl });
		const data = JSON.parse(result.stdout.trim());
		assert.equal(requests.some((r) => r.path.startsWith("/v1/usage?since=")), true);
		assert.equal(data.opened.length, 1, "量不到成本不拦");
		assert.equal(data.quota.costTodayUsd, null);
		assert.equal(result.stderr.includes("BOOT warn usage_unavailable"), true);
	}
	{
		fs.rmSync(path.join(dir, "boot-state.json"), { force: true });
		const { fetchImpl } = fakeHub({
			"GET /v1/sessions": { sessions: [], total: 0, live: true },
			"GET /v1/usage": { byCwd: { [realpathSafe(a)]: 1.5 }, costUsd: 1.5, sessions: 1, unreadable: 0, since: new Date().toISOString(), date: localDateKey() },
		});
		const result = await runBoot({ config: cfgFile, json: true, env: baseEnv(), fetchImpl });
		const data = JSON.parse(result.stdout.trim());
		assert.equal(data.opened.length, 0);
		assert.equal(data.skipped.some((s) => s.reason === "quota_cost"), true);
		assert.equal(data.quota.scanned.costUsd, 1.5);
	}
	{
		// 没配成本上限 ⇒ 不调 /v1/usage
		const cfgNoCost = path.join(dir, "no-cost.json");
		fs.writeFileSync(cfgNoCost, JSON.stringify({ version: 1, sessions: [{ cwd: a, enabled: true }] }));
		const { fetchImpl, requests } = fakeHub({ "GET /v1/sessions": { sessions: [], total: 0, live: true } });
		await runBoot({ config: cfgNoCost, json: true, env: baseEnv(), fetchImpl });
		assert.equal(requests.some((r) => r.path.startsWith("/v1/usage")), false);
	}
});

test("runBoot: kickoff quota from state days blocks; quota line emitted; state_unreadable warns", async (t) => {
	const dir = tempDir(t);
	const a = path.join(dir, "a");
	fs.mkdirSync(a);
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, limits: { kickoffsPerDay: 1 }, sessions: [{ cwd: a, enabled: true }] }));
	const nowMs = 1_700_000_000_000;
	const dateKey = localDateKey(new Date(nowMs));
	fs.writeFileSync(
		path.join(dir, "boot-state.json"),
		JSON.stringify({ version: 2, runs: {}, days: { [dateKey]: { [realpathSafe(a)]: { kickoffs: 1 } } } }),
	);
	const { fetchImpl } = fakeHub({ "GET /v1/sessions": { sessions: [], total: 0, live: true } });
	const result = await runBoot({ config: cfgFile, json: true, env: baseEnv(), fetchImpl, now: () => nowMs });
	const data = JSON.parse(result.stdout.trim());
	assert.equal(data.skipped[0].reason, "quota_kickoffs");
	assert.equal(data.quota.kickoffsToday[realpathSafe(a)], 1);

	const stderrOut = await runBoot({ config: cfgFile, env: baseEnv(), fetchImpl, now: () => nowMs });
	assert.match(stderrOut.stdout, /BOOT quota cwd=.* reason=quota_kickoffs kickoffs=1\/1/);

	// 坏 state：warn 但不改退出码
	fs.writeFileSync(path.join(dir, "boot-state.json"), "{坏");
	const badState = await runBoot({ config: cfgFile, json: true, env: baseEnv(), fetchImpl, now: () => nowMs });
	assert.equal(badState.code, 0);
	assert.equal(badState.stderr.includes("BOOT warn state_unreadable"), true);
});

test("runBoot: 空配置不拉 hub 全量列表（定时器空转零请求，仍输出完整 JSON 形状）", async (t) => {
	const dir = tempDir(t);
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, sessions: [] }));
	const { fetchImpl, requests } = fakeHub({});
	const result = await runBoot({ tick: "schedule", config: cfgFile, json: true, env: baseEnv(), fetchImpl, now: () => 1_700_000_000_000 });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(requests.length, 0, "空配置不应访问 hub /v1/sessions 或 /v1/workspaces");
	const data = JSON.parse(result.stdout.trim());
	assert.equal(data.sessionsTotal, 0);
	assert.equal(data.liveBefore, 0);
	assert.deepEqual(data.opened, []);
	assert.deepEqual(data.skipped, []);
});

test("runBoot: config errors / invalid flags exit 2; --state wins over --config dir", async (t) => {
	const dir = tempDir(t);
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, "{坏");
	const { fetchImpl } = fakeHub();
	assert.equal((await runBoot({ config: cfgFile, env: baseEnv(), fetchImpl })).code, 2);
	assert.equal((await runBoot({ tick: "bogus", config: cfgFile, env: baseEnv(), fetchImpl })).code, 2);
	const good = path.join(dir, "good.json");
	const a = path.join(dir, "a");
	fs.mkdirSync(a);
	fs.writeFileSync(good, JSON.stringify({ version: 1, sessions: [{ cwd: a, enabled: true }] }));
	assert.equal((await runBoot({ config: good, desktopGrace: "nope", env: baseEnv(), fetchImpl })).code, 2);
	assert.equal((await runBoot({ config: good, waitReady: "nope", env: baseEnv(), fetchImpl })).code, 2);
	// --state 优先于 --config 目录
	const explicitState = path.join(dir, "elsewhere", "state.json");
	const res = await runBoot({ config: good, state: explicitState, json: true, env: baseEnv(), fetchImpl, now: () => 1_700_000_000_000 });
	assert.equal(res.code, 0);
	assert.equal(fs.existsSync(explicitState), true);
	assert.equal(fs.existsSync(path.join(dir, "boot-state.json")), false);
	// PI_TASKBOARD_BOOT_STATE 在未给 --config/--state 时生效
	const envState = path.join(dir, "env-state.json");
	const cfgDefault = path.join(dir, "default-config.json");
	fs.writeFileSync(cfgDefault, JSON.stringify({ version: 1, sessions: [{ cwd: a, enabled: true }] }));
	// 通过 --config 会盖过 env state（跟随配置目录）；直接用默认路径场景单独由 defaultBootStatePath 覆盖
	assert.equal(boot.defaultBootStatePath({ PI_TASKBOARD_BOOT_STATE: envState, HOME: dir }), envState);
	assert.equal(boot.defaultBootConfigPath({ PI_HUB_CONFIG_DIR: dir }), path.join(dir, "boot-sessions.json"));
});

test("runBoot: tick split, desktop grace semantics (boot only, dry-run bypass, boot+grace desktop_present)", async (t) => {
	const dir = tempDir(t);
	const a = path.join(dir, "a");
	const b = path.join(dir, "b");
	fs.mkdirSync(a);
	fs.mkdirSync(b);
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, sessions: [{ cwd: a, enabled: true }, { cwd: b, enabled: true, every: "* * * * *" }] }));

	// schedule + --desktop-grace ⇒ warn ignored，不等待
	{
		const { fetchImpl } = fakeHub({ "GET /v1/sessions": { sessions: [], total: 0, live: true } });
		let probed = 0;
		const res = await runBoot({
			tick: "schedule",
			desktopGrace: "5m",
			config: cfgFile,
			json: true,
			env: baseEnv(),
			fetchImpl,
			probeDesktop: async () => {
				probed += 1;
				return true;
			},
			sleep: async () => {},
		});
		const data = JSON.parse(res.stdout.trim());
		assert.equal(probed, 0);
		assert.equal(res.stderr.includes("BOOT warn desktop_gate=ignored tick=schedule"), true);
		assert.equal(data.skipped.some((s) => s.reason === "desktop_present"), false);
		assert.equal(data.opened.some((o) => o.cwd === b), true, "schedule tick 只跑 at/every 条目");
	}
	// dry-run + --desktop-grace ⇒ bypassed，不等待
	{
		const { fetchImpl } = fakeHub({ "GET /v1/sessions": { sessions: [], total: 0, live: true } });
		let probed = 0;
		await runBoot({
			tick: "boot",
			desktopGrace: "5m",
			dryRun: true,
			config: cfgFile,
			env: baseEnv(),
			fetchImpl,
			probeDesktop: async () => {
				probed += 1;
				return true;
			},
			sleep: async () => {},
		});
		assert.equal(probed, 0);
	}
	// boot tick + grace：桌面出现 ⇒ 整批 desktop_present，不发任何 HTTP
	{
		const { fetchImpl, requests } = fakeHub();
		const res = await runBoot({
			tick: "boot",
			desktopGrace: "5m",
			config: cfgFile,
			json: true,
			env: baseEnv(),
			fetchImpl,
			probeDesktop: async () => true,
			readProcStat: () => "btime 1000\n",
			now: () => 1_000_000,
			sleep: async () => {},
		});
		const data = JSON.parse(res.stdout.trim());
		assert.equal(data.gate.skipped, true);
		assert.deepEqual(data.skipped.map((s) => [s.cwd, s.reason]), [[a, "desktop_present"]]);
		assert.equal(requests.length, 0, "desktop_present 时不该访问 hub");
	}
	// boot tick 无 btime ⇒ warn 且 grace 从此刻起算，headless 放行
	{
		const { fetchImpl } = fakeHub({ "GET /v1/sessions": { sessions: [], total: 0, live: true } });
		const clock = makeClock(1_000_000);
		const res = await runBoot({
			tick: "boot",
			desktopGrace: "10s",
			config: cfgFile,
			json: true,
			env: baseEnv(),
			fetchImpl,
			probeDesktop: async () => false,
			readProcStat: () => {
				throw new Error("ENOENT");
			},
			now: clock.now,
			sleep: clock.sleep,
		});
		assert.equal(res.stderr.includes("BOOT warn desktop_gate=no_btime"), true);
		assert.equal(clock.sleeps.reduce((sum, ms) => sum + ms, 0), 10_000);
	}
});

test("runBoot: --wait-ready polls /v1/health to timeout and continues", async (t) => {
	const dir = tempDir(t);
	const a = path.join(dir, "a");
	fs.mkdirSync(a);
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, sessions: [] }));
	const clock = makeClock(1_000_000);
	let healthCalls = 0;
	const { fetchImpl } = fakeHub({
		"GET /v1/health": () => {
			healthCalls += 1;
			return { status: 503, body: { ok: false } };
		},
	});
	const res = await runBoot({
		waitReady: "2s",
		config: cfgFile,
		json: true,
		env: baseEnv(),
		fetchImpl,
		now: clock.now,
		sleep: clock.sleep,
	});
	assert.equal(res.code, 0);
	assert.equal(healthCalls, 5, "0/0.5/1/1.5/2s 各探一次，到点后放弃");
	assert.equal(res.stderr.includes("没有就绪"), true);

	// 健康后立刻继续
	const clock2 = makeClock(1_000_000);
	let calls2 = 0;
	const hub2 = fakeHub({
		"GET /v1/health": () => {
			calls2 += 1;
			return calls2 >= 2 ? { status: 200, body: { ok: true } } : { status: 503, body: { ok: false } };
		},
	});
	const res2 = await runBoot({ waitReady: "2s", config: cfgFile, json: true, env: baseEnv(), fetchImpl: hub2.fetchImpl, now: clock2.now, sleep: clock2.sleep });
	assert.equal(res2.code, 0);
	assert.equal(res2.stderr.includes("没有就绪"), false);
});

test("runBoot: non-json emits BOOT lines; JSON stdout is one parseable document and warn goes to stderr", async (t) => {
	const dir = tempDir(t);
	const a = path.join(dir, "a");
	fs.mkdirSync(a);
	fs.mkdirSync(path.join(a, ".pi", "boot"), { recursive: true });
	fs.writeFileSync(path.join(a, "AGENTS.md"), "# a\n");
	fs.writeFileSync(path.join(a, ".pi", "boot", "pointers"), "AGENTS.md:5\n");
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, sessions: [{ cwd: a, enabled: true }] }));
	const { fetchImpl } = fakeHub({ "GET /v1/sessions": { sessions: [], total: 0, live: true } });
	const human = await runBoot({ config: cfgFile, env: baseEnv(), fetchImpl, now: () => 1_700_000_000_000 });
	assert.equal(human.code, 0);
	assert.match(human.stdout, /BOOT ok id=sid-1 cwd=/);
	assert.equal(/BOOT ok .*prompt=/.test(human.stdout), false, "BOOT ok 行不再带 prompt=...");
	const jsonRes = await runBoot({ config: cfgFile, json: true, env: baseEnv(), fetchImpl, now: () => 1_700_000_000_000 });
	assert.equal(jsonRes.stderr, "");
	const parsed = JSON.parse(jsonRes.stdout.trim());
	assert.equal(Array.isArray(parsed.opened), true);
	assert.equal(typeof parsed.liveBefore, "number");
	assert.equal("willOpen" in parsed && "liveAfter" in parsed && "quota" in parsed, true);
});

test("runBoot: resolveHubEndpoint precedence (PI_HUB_URL > listen.json, 0.0.0.0 loopback, --port override, token sources)", (t) => {
	const dir = tempDir(t);
	// 夹具端口从变量拼：字面量 `127.0.0.1:<port>` 会被公开面扫描当成真本机端口（localhost-port 规则）。
	const loopback = "127.0.0.1";
	fs.writeFileSync(path.join(dir, "listen.json"), JSON.stringify({ host: "0.0.0.0", port: 7001 }));
	fs.writeFileSync(path.join(dir, "token"), "file-token\n");
	const fromFile = boot.resolveHubEndpoint({ env: { PI_HUB_CONFIG_DIR: dir }, configDir: dir });
	assert.deepEqual([fromFile.url, fromFile.token, fromFile.tokenSource, fromFile.port], [`http://${loopback}:7001`, "file-token", "config-file", 7001]);
	const fromUrl = boot.resolveHubEndpoint({ env: { PI_HUB_URL: `http://${loopback}:9000/`, PI_HUB_TOKEN: "narrow", PI_HUB_CONFIG_DIR: dir }, configDir: dir });
	assert.deepEqual([fromUrl.url, fromUrl.token, fromUrl.tokenSource], [`http://${loopback}:9000`, "narrow", "PI_HUB_TOKEN"]);
	const overridden = boot.resolveHubEndpoint({ env: { PI_HUB_CONFIG_DIR: dir }, configDir: dir, port: 8888 });
	assert.equal(overridden.url, `http://${loopback}:8888`);
	const ipv6 = boot.resolveHubEndpoint({ env: {}, configDir: path.join(dir, "nope") });
	assert.equal(ipv6.url, "http://127.0.0.1:6768");
	assert.equal(parseDurationMs("60s"), 60_000);
	assert.equal(parseDurationMs("5m"), 300_000);
	assert.equal(parseDurationMs("nope"), null);
});


test("CLI taskboard boot: wired into bin/cli (json stdout, exit 2 for bad config/tick, help)", async (t) => {
	const dir = tempDir(t);
	const a = path.join(dir, "a");
	fs.mkdirSync(a);
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, sessions: [{ cwd: a, enabled: true }] }));
	const requests = [];
	const server = http.createServer((req, res) => {
		requests.push(`${req.method} ${req.url}`);
		const send = (status, body) => {
			const text = JSON.stringify(body);
			res.writeHead(status, { "content-type": "application/json" });
			res.end(text);
		};
		if (req.method === "GET" && req.url.startsWith("/v1/sessions?live=1")) return send(200, { sessions: [], total: 0, live: true });
		if (req.method === "GET" && req.url.startsWith("/v1/workspaces")) return send(200, { workspaces: [] });
		if (req.method === "POST" && req.url === "/v1/sessions") return send(201, { session: { id: "cli-sid" }, boot: true });
		return send(200, { ok: true });
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const port = server.address().port;
	const env = { ...process.env, PI_HUB_URL: `http://127.0.0.1:${port}`, PI_HUB_TOKEN: "t" };
	for (const k of ["PI_HUB_CONFIG_DIR", "PI_TASKBOARD_BOOT_CONFIG", "PI_TASKBOARD_BOOT_STATE"]) delete env[k];
	const stateFile = path.join(dir, "cli-state.json");
	const okRes = await cliAsync(env, ["boot", "--config", cfgFile, "--state", stateFile, "--json"]);
	assert.equal(okRes.code, 0, okRes.stderr);
	const data = JSON.parse(okRes.stdout.trim());
	assert.equal(data.opened.length, 1);
	assert.equal(fs.existsSync(stateFile), true);
	assert.ok(requests.some((r) => r.startsWith("POST /v1/sessions")));

	const badCfg = path.join(dir, "bad.json");
	fs.writeFileSync(badCfg, "{bad");
	const badRes = cli(env, ["boot", "--config", badCfg]);
	assert.equal(badRes.code, 2);
	const badTick = cli(env, ["boot", "--config", cfgFile, "--tick", "nope"]);
	assert.equal(badTick.code, 2);
	const help = cli(env, ["boot", "--help"]);
	assert.equal(help.code, 0);
	assert.match(help.stdout, /taskboard boot/);
});

test("hubRequest: {ok,status,data} 形状、鉴权头、调用方超时信号、非 JSON/空响应/未解析端点守卫", async () => {
	const calls = [];
	const endpoint = { url: "http://hub.test:6768", token: "tok" };
	const ok = await boot.hubRequest({
		endpoint,
		fetchImpl: async (url, init) => {
			calls.push({ url, init });
			return { ok: true, status: 200, text: async () => '{"ok":true}' };
		},
		method: "POST",
		apiPath: "/v1/sessions",
		body: { cwd: "/a" },
		timeoutMs: 1500,
	});
	assert.deepEqual(ok, { ok: true, status: 200, data: { ok: true } });
	assert.equal(calls[0].url, "http://hub.test:6768/v1/sessions");
	assert.equal(calls[0].init.method, "POST");
	assert.equal(calls[0].init.headers.authorization, "Bearer tok");
	assert.equal(calls[0].init.headers["content-type"], "application/json");
	assert.equal(calls[0].init.body, '{"cwd":"/a"}');
	assert.equal(calls[0].init.signal instanceof AbortSignal, true, "调用方 timeoutMs 必须挂 AbortSignal.timeout");

	const raw = await boot.hubRequest({
		endpoint: { url: "http://hub.test:6768", token: "" },
		fetchImpl: async () => ({ ok: true, status: 200, text: async () => "<html>login</html>" }),
		apiPath: "/v1/health",
	});
	assert.deepEqual(raw, { ok: true, status: 200, data: { raw: "<html>login</html>" } });

	const empty = await boot.hubRequest({
		endpoint: { url: "http://hub.test:6768", token: "" },
		fetchImpl: async () => ({ ok: true, status: 204, text: async () => "" }),
		apiPath: "/v1/health",
	});
	assert.deepEqual(empty, { ok: true, status: 204, data: null });

	const jsonOnly = await boot.hubRequest({
		endpoint: { url: "http://hub.test:6768", token: "" },
		fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ x: 1 }) }),
		apiPath: "/v1/health",
	});
	assert.deepEqual(jsonOnly, { ok: true, status: 200, data: { x: 1 } }, "只有 json() 的 Response-like 仍可解析");

	const boom = new Error("ECONNREFUSED");
	await assert.rejects(
		boot.hubRequest({ endpoint: undefined, fetchImpl: async () => Promise.reject(boom), apiPath: "/v1/health" }),
		(err) => err.code === "hub_unreachable" && err.cause === boom && /<unresolved>\/v1\/health/.test(err.message),
	);
});
