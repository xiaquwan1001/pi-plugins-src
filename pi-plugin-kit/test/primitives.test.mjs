// L0 基元自测：时长解析、周期/取消/unref、定时器兜底闸、审计落盘（建目录 + 唯一名轮转 + JSONL）。
// 零宿主、零状态；只在临时目录里动盘，时间由参数注入（不读真实时钟）。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { MAX_TIMEOUT_MS, appendAuditLine, cancel, every, guard, homeDir, once, parseAfter, parseDurationMs, unref } from "../index.mjs";

let dir;
before(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-plugin-kit-primitives-"));
});
after(() => {
	rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- homeDir
test("homeDir：导出且 env.HOME trim 后优先；空/空白/未设回落 os.homedir()", () => {
	assert.equal(typeof homeDir, "function", "从 barrel 导出");
	assert.equal(homeDir({ HOME: "  /home/u  " }), "/home/u", "HOME trim 后优先");
	for (const env of [{}, { HOME: "" }, { HOME: "   " }, { HOME: undefined }]) {
		assert.equal(homeDir(env), homedir(), `${JSON.stringify(env)} ⇒ 回落 os.homedir()`);
	}
	const expected = (process.env.HOME ?? "").trim() || homedir();
	assert.equal(homeDir(), expected, "缺省 env 用 process.env");
	assert.equal(homeDir({ HOME: "~/custom" }), "~/custom", "不展开 ~（只认字面 HOME）");
});

// ---------------------------------------------------------------- parseAfter
test("parseAfter：中英文单位 + 全角归一化 + 开头 +，按 now 累加", () => {
	const base = new Date(0);
	const cases = [
		["25m", 25 * 60_000],
		["90s", 90_000],
		["2h", 2 * 3_600_000],
		["150分钟", 150 * 60_000],
		["1天", 86_400_000],
		["40ms", 40],
		["5分", 5 * 60_000],
		["2小时", 2 * 3_600_000],
		["1d", 86_400_000],
		["2 hours", 2 * 3_600_000],
		["３０ｓ", 30_000],
		["２５ｍ", 25 * 60_000],
		["+90s", 90_000],
		[" 150min ", 150 * 60_000],
	];
	for (const [raw, ms] of cases) {
		assert.equal(parseAfter(raw, base).getTime(), ms, `${JSON.stringify(raw)} ⇒ ${ms}ms`);
	}
	assert.equal(parseAfter("2h", new Date(1_000_000)).getTime(), 1_000_000 + 2 * 3_600_000, "在 now 上累加，不另读时钟");
	assert.ok(parseAfter("1m") instanceof Date, "不传 now 默认当前时刻");
});

test("parseAfter：非法输入抛同文案错误（裸数字 / 空 / 未知单位）", () => {
	assert.throws(() => parseAfter("90", new Date(0)), /认不出时长：90（例：25m \/ 90s \/ 2h \/ 150min）/);
	assert.throws(() => parseAfter("", new Date(0)), /认不出时长：/);
	assert.throws(() => parseAfter("soon", new Date(0)), /认不出时长：soon/);
	assert.throws(() => parseAfter("5weeks", new Date(0)), /认不出时长：5weeks/);
	assert.throws(() => parseAfter(undefined, new Date(0)), /认不出时长：undefined/);
});

// ---------------------------------------------------------------- parseDurationMs
test("parseDurationMs：只吃 <数字><s|m|h|d>（大小写不敏感），返回毫秒；0s 是 0", () => {
	const cases = [
		["60s", 60_000],
		["5m", 300_000],
		["2h", 2 * 3_600_000],
		["1d", 86_400_000],
		["5M", 300_000],
		[" 5m ", 300_000],
		["0s", 0],
	];
	for (const [raw, ms] of cases) assert.equal(parseDurationMs(raw), ms, `${JSON.stringify(raw)} ⇒ ${ms}ms`);
});

test("parseDurationMs：阴性样本返回 null（空白/全角/+5m/150min/非法单位/溢出）不抛", () => {
	const bad = [
		"",
		"   ",
		"5 m",
		"５ｍ",
		"+5m",
		"-5m",
		"150min",
		"5weeks",
		"1.5h",
		"5",
		"nope",
		"9007199254740992s",
		"999999999999999999999d",
		undefined,
		null,
	];
	for (const raw of bad) assert.equal(parseDurationMs(raw), null, `${JSON.stringify(raw)} ⇒ null`);
});

test("MAX_TIMEOUT_MS：导出 2^31-1；parseDurationMs / once / every 对超上限值夹紧", () => {
	assert.equal(MAX_TIMEOUT_MS, 2_147_483_647);
	assert.equal(parseDurationMs("30d"), MAX_TIMEOUT_MS, "超上限时长夹到 32 位定时器上限，不再溢出/回退 1ms");
	assert.equal(parseDurationMs("1d"), 86_400_000, "上限以下原样");
	const origSetTimeout = globalThis.setTimeout;
	const origSetInterval = globalThis.setInterval;
	const delays = [];
	try {
		globalThis.setTimeout = (_fn, ms) => {
			delays.push(["timeout", ms]);
			return { unref() {} };
		};
		globalThis.setInterval = (_fn, ms) => {
			delays.push(["interval", ms]);
			return { unref() {} };
		};
		once(MAX_TIMEOUT_MS + 100_000, () => {});
		every(MAX_TIMEOUT_MS + 100_000, () => {});
	} finally {
		globalThis.setTimeout = origSetTimeout;
		globalThis.setInterval = origSetInterval;
	}
	assert.deepEqual(delays, [
		["timeout", MAX_TIMEOUT_MS],
		["interval", MAX_TIMEOUT_MS],
	]);
});

// ---------------------------------------------------------------- every / cancel / unref
test("every：按间隔触发；句柄已 unref（hasRef=false），下限 1ms", async () => {
	let calls = 0;
	const handle = every(0, () => {
		calls += 1;
	});
	try {
		assert.equal(typeof handle?.hasRef, "function", "拿到的是 Node Timeout 句柄");
		assert.equal(handle.hasRef(), false, "句柄必须 unref：后台轮询不能拖住进程退出");
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.ok(calls >= 1, "0ms 被钳到 1ms 下限后按周期触发");
	} finally {
		cancel(handle);
	}
	const seen = calls;
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(calls, seen, "cancel 之后不再触发");
});

test("cancel / unref：空值安全，不抛", () => {
	assert.doesNotThrow(() => cancel(undefined));
	assert.doesNotThrow(() => cancel(null));
	assert.doesNotThrow(() => unref(undefined));
	assert.doesNotThrow(() => unref(null));
	assert.doesNotThrow(() => unref({}));
	// 普通非句柄对象没有 unref 也不抛
	assert.doesNotThrow(() => unref({ unref: undefined }));
});

// ---------------------------------------------------------------- guard
test("guard：捕获 fn 抛错并回调 onError(error)，不再抛回定时器回调", () => {
	let seen;
	assert.doesNotThrow(() =>
		guard(
			() => {
				throw new Error("This extension ctx is stale after session replacement or reload.");
			},
			(error) => {
				seen = error;
			},
		),
	);
	assert.equal(seen?.message, "This extension ctx is stale after session replacement or reload.");
});

test("guard：onError 缺省空操作；正常路径照常执行；onError 自己抛也不外泄", () => {
	let ran = 0;
	guard(() => {
		ran += 1;
	});
	assert.equal(ran, 1, "不抛时 fn 正常执行");
	assert.doesNotThrow(() =>
		guard(() => {
			throw new Error("boom");
		}),
		"缺省 onError = 空操作，异常被吞掉",
	);
	assert.doesNotThrow(() =>
		guard(
			() => {
				throw new Error("a");
			},
			() => {
				throw new Error("onError boom");
			},
		),
		"onError 自己抛错也不能把异常漏回调用方",
	);
});

// ---------------------------------------------------------------- appendAuditLine
test("appendAuditLine：递归建目录 + 追加 JSONL（ts 在最前、字段按原序保全）", () => {
	const file = join(dir, "audit", "nested", "audit.log");
	const now = new Date("2026-12-18T01:02:03.000Z");
	assert.equal(
		appendAuditLine(file, { kind: "stale-ctx-skip", error: "E", nested: { ok: true } }, { now }),
		true,
	);
	const raw = readFileSync(file, "utf8");
	assert.equal(raw.endsWith("\n"), true, "一行一条 JSONL");
	const obj = JSON.parse(raw);
	assert.deepEqual(Object.keys(obj), ["ts", "kind", "error", "nested"], "ts 在最先，其余字段保持原序");
	assert.equal(obj.ts, "2026-12-18T01:02:03.000Z", "now 由 opts 注入");
	assert.equal(obj.kind, "stale-ctx-skip");
	assert.ok(raw.includes('"nested":{"ok":true}'), "字段值原样保全");

	assert.equal(appendAuditLine(file, { kind: "second" }, { now: now.getTime() }), true, "接受毫秒时间戳");
	const lines = readFileSync(file, "utf8").trim().split("\n");
	assert.equal(lines.length, 2, "追加不覆盖");
	assert.equal(JSON.parse(lines[1]).kind, "second");
	const defaultFile = join(dir, "default.log");
	assert.equal(appendAuditLine(defaultFile), true, "fields / opts 全省略也能写一行");
	assert.equal(JSON.parse(readFileSync(defaultFile, "utf8")).ts.length, 24, "只有 ts（ISO 时刻）");
});

test("appendAuditLine：超过 maxBytes 先触发唯一名轮转（<file>.<pid>），新文件只写新行", () => {
	const file = join(dir, "rotate", "audit.log");
	appendAuditLine(file, { kind: "seed" }, { now: new Date(0) });
	writeFileSync(file, "x".repeat(40));
	assert.equal(appendAuditLine(file, { kind: "fresh" }, { maxBytes: 10, now: new Date(0) }), true);
	assert.equal(existsSync(`${file}.${process.pid}`), true, "超阈值的一代搬到带 pid 的唯一名");
	assert.equal(readFileSync(`${file}.${process.pid}`, "utf8").length, 40, "搬的是整份旧文件");
	assert.deepEqual(
		readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line).kind),
		["fresh"],
		"轮转后的新文件只含本次追加",
	);
});

test("appendAuditLine：写失败返回 false 且不抛（父路径被普通文件占住）", () => {
	const blocker = join(dir, "blocker");
	writeFileSync(blocker, "x");
	const file = join(blocker, "audit.log");
	let result;
	assert.doesNotThrow(() => {
		result = appendAuditLine(file, { kind: "nope" });
	});
	assert.equal(result, false);
});
