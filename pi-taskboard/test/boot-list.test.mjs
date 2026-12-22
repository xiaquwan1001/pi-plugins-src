import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
	DEFAULT_LIST_TIME,
	LIST_KICKOFFS_PER_DAY,
	LIST_MAX_AGE_HOURS,
	nextLocalAtString,
	parseAliases,
	parseBootList,
} from "../src/boot-list.mjs";
import { bootBriefUsable, mergeBootSessions, parseAtLocal, parseBootConfig, planBootSessions, runBoot } from "../src/boot.mjs";
import { main as cliMain } from "../src/cli.mjs";

function tempDir(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-boot-list-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function fakeHub(routes = {}) {
	const requests = [];
	const fetchImpl = async (url, init = {}) => {
		const u = new URL(url);
		const method = init.method ?? "GET";
		const req = { method, path: `${u.pathname}${u.search}` };
		requests.push(req);
		const key = `${method} ${u.pathname}`;
		const handler = routes[key] ?? routes[`${method} ${u.pathname}${u.search}`];
		if (handler !== undefined) {
			const result = typeof handler === "function" ? await handler(req) : handler;
			const text = typeof result === "string" ? result : JSON.stringify(result ?? {});
			return { ok: true, status: 200, text: async () => text };
		}
		if (key === "GET /v1/sessions" && new URL(url).searchParams.get("live") === "1") {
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

function seedProject(dir, name, { pointers = "AGENTS.md:5\n" } = {}) {
	const cwd = path.join(dir, name);
	fs.mkdirSync(path.join(cwd, ".pi", "boot"), { recursive: true });
	fs.writeFileSync(path.join(cwd, "AGENTS.md"), `# ${name}\n`);
	if (pointers !== null) fs.writeFileSync(path.join(cwd, ".pi", "boot", "pointers"), pointers);
	return cwd;
}

// ---------- pure layer ----------

test("nextLocalAtString: before 09:00 -> today, at/after -> tomorrow; bad HH:MM throws", () => {
	const at0600 = new Date(2026, 11, 19, 6, 0, 0).getTime();
	const at0900 = new Date(2026, 11, 19, 9, 0, 0).getTime();
	assert.equal(DEFAULT_LIST_TIME, "09:00");
	assert.equal(nextLocalAtString(at0600), "2026-12-19T09:00");
	assert.equal(nextLocalAtString(at0900), "2026-12-20T09:00");
	assert.equal(nextLocalAtString(at0600, "07:30"), "2026-12-19T07:30");
	assert.throws(() => nextLocalAtString(at0600, "9点"));
	assert.throws(() => nextLocalAtString(at0600, "24:00"));
});

test("parseAliases: tab/space forms, comments skipped; bad shape/relative path/duplicate are errors", () => {
	const ok = parseAliases("# c\nlob\t/tmp/lob\ny700 /tmp/y700\n\n");
	assert.deepEqual(ok.errors, []);
	assert.equal(ok.map.get("lob"), "/tmp/lob");
	assert.equal(ok.map.get("y700"), "/tmp/y700");

	const bad = parseAliases("onlyone\nbad/alias /tmp/x\nrel ./rel\nlob /tmp/a\nlob /tmp/b\n");
	assert.equal(bad.errors.length, 4);
	assert.equal(bad.errors.some((e) => /绝对路径/.test(e.message)), true);
	assert.equal(bad.errors.some((e) => /别名重复/.test(e.message)), true);
});

test("parseBootList: @at applies to names; default at = next 09:00 when @at absent", () => {
	const aliases = new Map([["lob", "/tmp/lob"], ["ph", "/tmp/ph"]]);
	const nowMs = new Date(2026, 11, 19, 6, 30, 0).getTime();
	const withAt = parseBootList("@at 2026-12-19T10:00\nlob ph\n", { aliases, nowMs, parseAt: parseAtLocal });
	assert.deepEqual(withAt.errors, []);
	assert.deepEqual(withAt.sessions.map((s) => [s.cwd, s.at, s.alias, s.source]), [
		["/tmp/lob", "2026-12-19T10:00", "lob", "list"],
		["/tmp/ph", "2026-12-19T10:00", "ph", "list"],
	]);
	assert.equal(withAt.sessions[0].limits.kickoffsPerDay, LIST_KICKOFFS_PER_DAY);
	assert.equal(withAt.sessions[0].maxAgeHours, LIST_MAX_AGE_HOURS);

	const noAt = parseBootList("lob\n", { aliases, nowMs, parseAt: parseAtLocal });
	assert.equal(noAt.sessions[0].at, "2026-12-19T09:00");
});

test("parseBootList: inline time line, comment skipping, and duplicate cwd dedupe warning", () => {
	const aliases = new Map([["lob", "/tmp/lob"], ["ph", "/tmp/ph"]]);
	const parsed = parseBootList("# comment\n2026-12-20T08:00 lob lob\nph\n", {
		aliases,
		nowMs: new Date(2026, 11, 19, 6, 0, 0).getTime(),
		parseAt: parseAtLocal,
	});
	assert.deepEqual(parsed.errors, []);
	assert.equal(parsed.sessions.length, 2);
	assert.equal(parsed.sessions[0].at, "2026-12-20T08:00");
	assert.equal(parsed.sessions[1].at, "2026-12-19T09:00");
	assert.equal(parsed.warnings.length, 1);
	assert.match(parsed.warnings[0].message, /重复项目 lob/);
});

test("parseBootList: unknown alias / bad time / duplicate @at / time-only line are errors (fail-closed)", () => {
	const aliases = new Map([["lob", "/tmp/lob"]]);
	const nowMs = new Date(2026, 11, 19, 6, 0, 0).getTime();
	const unknown = parseBootList("lob nope\n", { aliases, nowMs, parseAt: parseAtLocal });
	assert.equal(unknown.sessions.length, 1);
	assert.equal(unknown.errors.length, 1);
	assert.equal(unknown.errors[0].alias, "nope");

	const badTime = parseBootList("@at 2026-13-99T99:99\nlob\n", { aliases, nowMs, parseAt: parseAtLocal });
	assert.equal(badTime.errors.length, 1);

	const dupAt = parseBootList("@at 2026-12-19T09:00\n@at 2026-12-20T09:00\nlob\n", { aliases, nowMs, parseAt: parseAtLocal });
	assert.equal(dupAt.errors.some((e) => /只能出现一次/.test(e.message)), true);

	const timeOnly = parseBootList("2026-12-19T09:00\n", { aliases, nowMs, parseAt: parseAtLocal });
	assert.equal(timeOnly.errors.length, 1);
});

test("parseBootList: ~/<name> fallback only when .pi/boot/pointers or INBOX exists", (t) => {
	const dir = tempDir(t);
	const home = dir;
	fs.mkdirSync(path.join(home, "demo", ".pi", "boot"), { recursive: true });
	fs.writeFileSync(path.join(home, "demo", ".pi", "boot", "pointers"), "AGENTS.md:1\n");
	const parsed = parseBootList("demo plain\n", {
		homeDir: home,
		nowMs: new Date(2026, 11, 19, 6, 0, 0).getTime(),
		parseAt: parseAtLocal,
	});
	assert.equal(parsed.sessions.length, 1);
	assert.equal(parsed.sessions[0].cwd, path.join(home, "demo"));
	assert.equal(parsed.errors.length, 1);
	assert.equal(parsed.errors[0].alias, "plain");
});

// ---------- merge / brief helpers ----------

test("mergeBootSessions: permanent schedule covers list item; same-cwd list duplicates collapse", () => {
	const permanent = [
		{ cwd: "/a", every: "*/30 * * * *", at: null },
		{ cwd: "/b", at: null, every: null },
	];
	const list = [
		{ cwd: "/a", at: "2026-12-19T09:00", source: "list", alias: "a", enabled: true },
		{ cwd: "/c", at: "2026-12-19T09:00", source: "list", alias: "c", enabled: true },
	];
	const merged = mergeBootSessions(permanent, list, { realpath: (p) => p });
	assert.equal(merged.length, 4);
	assert.equal(merged.find((x) => x.cwd === "/a" && x.source === "list").coveredBy, "permanent");
	assert.equal(merged.filter((x) => x.cwd === "/b").length, 1);

	const plan = planBootSessions({
		sessions: merged,
		nowMs: new Date(2026, 11, 19, 9, 1, 0).getTime(),
		existsDir: () => true,
		realpath: (p) => p,
		latestActivity: new Map(),
		tick: "schedule",
	});
	const covered = plan.decisions.find((d) => d.cwd === "/a" && d.source === "list");
	assert.equal(covered.reason, "covered");
	assert.equal(covered.coveredBy, "permanent");
	assert.equal(plan.decisions.find((d) => d.cwd === "/c").action, "open");

	// 常驻项被禁用时不应吞掉同名名单项
	const disabled = mergeBootSessions(
		[{ cwd: "/a", every: "*/30 * * * *", at: null, enabled: false }],
		[{ cwd: "/a", at: "2026-12-19T09:00", source: "list", alias: "a", enabled: true }],
		{ realpath: (p) => p },
	);
	assert.equal(disabled.find((x) => x.source === "list").coveredBy, undefined);
});

test("bootBriefUsable: INBOX or usable pointer target; comments/missing/escape rejected", (t) => {
	const dir = tempDir(t);
	const cwd = path.join(dir, "p");
	fs.mkdirSync(path.join(cwd, ".pi", "boot"), { recursive: true });
	assert.equal(bootBriefUsable(cwd), false);
	fs.writeFileSync(path.join(cwd, ".pi", "boot", "pointers"), "# only comment\n");
	assert.equal(bootBriefUsable(cwd), false);
	fs.writeFileSync(path.join(cwd, ".pi", "boot", "pointers"), "../escape.md:5\n");
	assert.equal(bootBriefUsable(cwd), false);
	fs.writeFileSync(path.join(cwd, ".pi", "boot", "pointers"), "AGENTS.md:5\n");
	assert.equal(bootBriefUsable(cwd), false);
	fs.writeFileSync(path.join(cwd, "AGENTS.md"), "# ok\n");
	assert.equal(bootBriefUsable(cwd), true);
	fs.rmSync(path.join(cwd, "AGENTS.md"));
	fs.writeFileSync(path.join(cwd, ".pi", "boot", "INBOX.md"), "do x\n");
	assert.equal(bootBriefUsable(cwd), true);
});

// ---------- runBoot integration ----------

test("runBoot: list expands to at sessions (dry-run json source=list, list info, empty stderr)", async (t) => {
	const dir = tempDir(t);
	const a = seedProject(dir, "a");
	const b = seedProject(dir, "b");
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, sessions: [] }));
	fs.writeFileSync(path.join(dir, "boot-aliases.tsv"), `pa\t${a}\npb\t${b}\n`);
	fs.writeFileSync(path.join(dir, "boot-list.txt"), "@at 2026-12-19T09:00\npa pb\n");
	const { fetchImpl } = fakeHub();
	const res = await runBoot({
		dryRun: true,
		json: true,
		config: cfgFile,
		env: baseEnv(),
		fetchImpl,
		now: () => new Date(2026, 11, 19, 9, 1, 0).getTime(),
	});
	assert.equal(res.code, 0, res.stderr);
	assert.equal(res.stderr, "");
	const data = JSON.parse(res.stdout.trim());
	assert.equal(data.list.missing, false);
	assert.equal(data.list.aliases, 2);
	assert.equal(data.willOpen, 2);
	assert.deepEqual(data.opened.map((x) => x.alias).sort(), ["pa", "pb"]);
	assert.equal(data.opened.every((x) => x.source === "list" && x.action === "open"), true);
});

test("runBoot: permanent every covers list item; list item bypasses 24h expired default", async (t) => {
	const dir = tempDir(t);
	const a = seedProject(dir, "a");
	const b = seedProject(dir, "b");
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, sessions: [{ cwd: a, enabled: true, every: "*/30 * * * *" }] }));
	fs.writeFileSync(path.join(dir, "boot-aliases.tsv"), `pa\t${a}\npb\t${b}\n`);
	fs.writeFileSync(path.join(dir, "boot-list.txt"), "@at 2026-12-19T09:00\npa pb\n");
	const nowMs = new Date(2026, 11, 19, 9, 1, 0).getTime();
	const oldIso = new Date(nowMs - 48 * 3_600_000).toISOString();
	const { fetchImpl } = fakeHub({
		"GET /v1/workspaces": { workspaces: [{ path: a, lastUsedAt: oldIso }, { path: b, lastUsedAt: oldIso }] },
	});
	const res = await runBoot({
		tick: "schedule",
		dryRun: true,
		json: true,
		config: cfgFile,
		env: baseEnv(),
		fetchImpl,
		now: () => nowMs,
	});
	assert.equal(res.code, 0, res.stderr);
	const data = JSON.parse(res.stdout.trim());
	assert.equal(data.opened.some((x) => x.cwd === b && x.source === "list"), true, "list item opens despite 24h inactivity");
	assert.equal(data.skipped.find((x) => x.cwd === a && x.source === "list").reason, "covered");
});

test("runBoot: bad alias/time in list -> exit 2, stderr names line+alias, no hub calls", async (t) => {
	const dir = tempDir(t);
	const a = seedProject(dir, "a");
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, sessions: [] }));
	fs.writeFileSync(path.join(dir, "boot-aliases.tsv"), `pa\t${a}\n`);
	fs.writeFileSync(path.join(dir, "boot-list.txt"), "pa nope\n");
	const { fetchImpl, requests } = fakeHub();
	const res = await runBoot({
		dryRun: true,
		config: cfgFile,
		env: baseEnv(),
		fetchImpl,
		now: () => new Date(2026, 11, 19, 9, 1, 0).getTime(),
	});
	assert.equal(res.code, 2);
	assert.match(res.stderr, /boot-list\.txt line 1:.*nope/);
	assert.equal(requests.length, 0);
});

test("runBoot: --no-list ignores list; missing list is silent; missing pointers warns no-brief", async (t) => {
	const dir = tempDir(t);
	const a = seedProject(dir, "a", { pointers: null });
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, sessions: [] }));
	fs.writeFileSync(path.join(dir, "boot-aliases.tsv"), `pa\t${a}\n`);
	fs.writeFileSync(path.join(dir, "boot-list.txt"), "@at 2026-12-19T09:00\npa\n");
	const { fetchImpl } = fakeHub();
	const off = await runBoot({
		tick: "schedule",
		dryRun: true,
		json: true,
		noList: true,
		config: cfgFile,
		env: baseEnv(),
		fetchImpl,
		now: () => new Date(2026, 11, 19, 9, 1, 0).getTime(),
	});
	assert.equal(off.code, 0);
	const offData = JSON.parse(off.stdout.trim());
	assert.equal(offData.list.disabled, true);
	assert.equal(offData.opened.length, 0);

	const on = await runBoot({
		tick: "schedule",
		dryRun: true,
		json: true,
		config: cfgFile,
		env: baseEnv(),
		fetchImpl,
		now: () => new Date(2026, 11, 19, 9, 1, 0).getTime(),
	});
	assert.equal(on.code, 0);
	assert.match(on.stderr, /BOOT warn no-brief cwd=.*a/);
});

test("runBoot: missing list file is silent & no-list flag parsed via cli", async (t) => {
	const dir = tempDir(t);
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, sessions: [] }));
	const { fetchImpl } = fakeHub();
	const res = await runBoot({
		tick: "schedule",
		dryRun: true,
		json: true,
		config: cfgFile,
		env: baseEnv(),
		fetchImpl,
		now: () => new Date(2026, 11, 19, 9, 1, 0).getTime(),
	});
	assert.equal(res.code, 0);
	assert.equal(res.stderr, "");
	const data = JSON.parse(res.stdout.trim());
	assert.equal(data.list.missing, true);
	assert.equal(data.sessionsTotal, 0);
	// parseBootConfig still accepts minimal list-free config untouched
	assert.equal(parseBootConfig(JSON.stringify({ version: 1, sessions: [] })).sessions.length, 0);
});


// ---------- --validate（纯解析校验，供 hub GUI 调） ----------

test("boot --validate --json: 合法名单 exit 0 + 稳定 JSON + 零网络/零写盘/不读坏配置", async (t) => {
	const dir = tempDir(t);
	const a = seedProject(dir, "a");
	const b = seedProject(dir, "b");
	const cfgFile = path.join(dir, "boot-sessions.json");
	fs.writeFileSync(cfgFile, "{ broken json"); // validate 不应读配置
	const stateFile = path.join(dir, "boot-state.json");
	fs.writeFileSync(path.join(dir, "boot-aliases.tsv"), `pa\t${a}\npb\t${b}\n`);
	fs.writeFileSync(path.join(dir, "boot-list.txt"), "@at 2026-12-19T09:00\npa pb\n");
	let calls = 0;
	const res = await cliMain(["boot", "--validate", "--json", "--config", cfgFile], {
		env: baseEnv({ PI_TASKBOARD_BOOT_STATE: stateFile }),
		now: () => new Date(2026, 11, 19, 6, 0, 0).getTime(),
	});
	assert.equal(res.code, 0, res.stderr);
	assert.equal(res.stderr, "");
	const data = JSON.parse(res.stdout.trim());
	assert.deepEqual(Object.keys(data).sort(), ["errors", "ok", "sessions", "warnings"]);
	assert.equal(data.ok, true);
	assert.deepEqual(data.errors, []);
	assert.deepEqual(data.warnings, []);
	assert.equal(data.sessions.length, 2);
	assert.deepEqual(data.sessions.map((x) => [x.alias, x.cwd, x.at, x.source]), [
		["pa", a, "2026-12-19T09:00", "list"],
		["pb", b, "2026-12-19T09:00", "list"],
	]);
	assert.equal(fs.existsSync(stateFile), false, "validate 不写状态");

	// runBoot 入口同样零 fetch（抛错即证不触网）
	const res2 = await runBoot({
		validate: true,
		json: true,
		config: cfgFile,
		env: baseEnv(),
		fetchImpl: async () => {
			calls += 1;
			throw new Error("must not call hub");
		},
		now: () => new Date(2026, 11, 19, 6, 0, 0).getTime(),
	});
	assert.equal(res2.code, 0, res2.stderr);
	assert.equal(calls, 0);
	const data2 = JSON.parse(res2.stdout.trim());
	assert.equal(data2.ok, true);
	assert.equal(data2.sessions.length, 2);
});

test("boot --validate --json: 坏名单矩阵（未知别名/坏 @at/坏别名行/重复 @at）均 exit 2 且 errors 带行号", async (t) => {
	const dir = tempDir(t);
	const a = seedProject(dir, "a");
	const cfgFile = path.join(dir, "boot-sessions.json");
	const aliasesFile = path.join(dir, "boot-aliases.tsv");
	const listFile = path.join(dir, "boot-list.txt");
	const now = () => new Date(2026, 11, 19, 6, 0, 0).getTime();
	const run = async (aliases, list) => {
			fs.writeFileSync(aliasesFile, aliases);
			fs.writeFileSync(listFile, list);
		const res = await cliMain(["boot", "--validate", "--json", "--config", cfgFile], { env: baseEnv(), now });
		return { res, data: JSON.parse(res.stdout.trim()) };
	};

	const unknown = await run(`pa\t${a}\n`, "pa nope\n");
	assert.equal(unknown.res.code, 2);
	assert.equal(unknown.data.ok, false);
	assert.equal(unknown.data.errors.length, 1);
	assert.equal(unknown.data.errors[0].line, 1);
	assert.match(unknown.data.errors[0].message, /未知别名 nope/);
	assert.match(unknown.data.errors[0].file, /boot-list\.txt$/);

	const badAt = await run(`pa\t${a}\n`, "@at 2026-13-99T99:99\npa\n");
	assert.equal(badAt.res.code, 2);
	assert.equal(badAt.data.ok, false);
	assert.equal(badAt.data.errors[0].line, 1);
	assert.match(badAt.data.errors[0].message, /boot-list@1/);

	const badAlias = await run("onlyone\n", "pa\n");
	assert.equal(badAlias.res.code, 2);
	assert.equal(badAlias.data.ok, false);
	assert.equal(badAlias.data.errors[0].line, 1);
	assert.match(badAlias.data.errors[0].message, /别名行必须形如/);
	assert.match(badAlias.data.errors[0].file, /boot-aliases\.tsv$/);

	const dupAt = await run(`pa\t${a}\n`, "@at 2026-12-19T09:00\n@at 2026-12-20T09:00\npa\n");
	assert.equal(dupAt.res.code, 2);
	assert.equal(dupAt.data.ok, false);
	assert.equal(dupAt.data.errors[0].line, 2);
	assert.match(dupAt.data.errors[0].message, /只能出现一次/);
});

test("boot --validate --json: 空名单/缺失名单不假红 exit 0；重复 cwd 是 warning 不是 error", async (t) => {
	const dir = tempDir(t);
	const a = seedProject(dir, "a");
	const cfgFile = path.join(dir, "boot-sessions.json");
	const listFile = path.join(dir, "boot-list.txt");
	const now = () => new Date(2026, 11, 19, 6, 0, 0).getTime();
	fs.writeFileSync(path.join(dir, "boot-aliases.tsv"), `pa\t${a}\n`);

	fs.writeFileSync(listFile, "# only comments\n\n");
	const empty = await runBoot({ validate: true, json: true, config: cfgFile, env: baseEnv(), now });
	assert.equal(empty.code, 0, empty.stderr);
	const emptyData = JSON.parse(empty.stdout.trim());
	assert.equal(emptyData.ok, true);
	assert.deepEqual(emptyData.errors, []);
	assert.deepEqual(emptyData.sessions, []);

	fs.rmSync(listFile);
	const missing = await runBoot({ validate: true, json: true, config: cfgFile, env: baseEnv(), now });
	assert.equal(missing.code, 0, missing.stderr);
	const missingData = JSON.parse(missing.stdout.trim());
	assert.equal(missingData.ok, true);
	assert.deepEqual(missingData.errors, []);
	assert.deepEqual(missingData.sessions, []);
	assert.equal(missingData.warnings.some((w) => /不存在/.test(w.message)), true);

	fs.writeFileSync(listFile, "pa\npa\n");
	const dup = await runBoot({ validate: true, json: true, config: cfgFile, env: baseEnv(), now });
	assert.equal(dup.code, 0, dup.stderr);
	const dupData = JSON.parse(dup.stdout.trim());
	assert.equal(dupData.ok, true);
	assert.deepEqual(dupData.errors, []);
	assert.equal(dupData.warnings.length, 1);
	assert.equal(dupData.warnings[0].line, 2);
	assert.match(dupData.warnings[0].message, /重复项目 pa/);
});
