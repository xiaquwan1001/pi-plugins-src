// pi-plugin-kit 自测：每个导出一个正例 + 一个失败口径（不抛）。零宿主、零状态，只在临时目录里动盘。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import {
	DEFAULT_LOG_MAX_BYTES,
	agentDir,
	localDate,
	once,
	pidAlive,
	procStart,
	readJson,
	rotateLog,
	shellQuote,
	writeJsonAtomic,
} from "../index.mjs";

let dir;
before(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-plugin-kit-"));
});
after(() => {
	rmSync(dir, { recursive: true, force: true });
});

test("agentDir：env 优先，其次 HOME，再退 homedir", () => {
	assert.equal(agentDir({ PI_CODING_AGENT_DIR: "  /x/agent  " }), "/x/agent");
	assert.equal(agentDir({ HOME: "/home/u" }), "/home/u/.pi/agent");
	assert.match(agentDir({}), /\.pi\/agent$/);
	assert.match(agentDir(), /\.pi\/agent$/);
});

test("readJson：坏 JSON / 缺文件返回 undefined，不抛", () => {
	const file = join(dir, "bad.json");
	writeFileSync(file, "{not json");
	assert.equal(readJson(file), undefined);
	assert.equal(readJson(join(dir, "nope.json")), undefined);
	writeFileSync(file, '{"a":1}');
	assert.deepEqual(readJson(file), { a: 1 });
});

test("writeJsonAtomic：写入成功且不留下 .tmp", () => {
	const file = join(dir, "state", "a.json");
	assert.equal(writeJsonAtomic(file, { ok: true }), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { ok: true });
	assert.equal(existsSync(`${file}.tmp`), false);
});

test("writeJsonAtomic：失败返回 false 且不留下 .tmp", () => {
	// 让 tmp 路径的父目录是一个普通文件 ⇒ mkdirSync 必失败。
	const blocker = join(dir, "blocker");
	writeFileSync(blocker, "x");
	const file = join(blocker, "a.json");
	assert.equal(writeJsonAtomic(file, { ok: true }), false);
	assert.equal(existsSync(`${file}.tmp`), false);
});

test("rotateLog：超阈值只留 .1，未超不动", () => {
	const file = join(dir, "audit.log");
	writeFileSync(file, "x".repeat(DEFAULT_LOG_MAX_BYTES + 1));
	assert.equal(rotateLog(file), true);
	assert.equal(existsSync(`${file}.1`), true);
	assert.equal(existsSync(`${file}.2`), false);
	assert.equal(readFileSync(`${file}.1`, "utf8").length, DEFAULT_LOG_MAX_BYTES + 1);
	assert.equal(rotateLog(file), false); // 文件已不在 = 没得轮转
	writeFileSync(file, "small");
	assert.equal(rotateLog(file, 1024), false);
	assert.equal(existsSync(`${file}.1`), true);
});

test("rotateLog：阈值可调，文件不存在不抛", () => {
	const file = join(dir, "r2.log");
	writeFileSync(file, "y".repeat(20));
	assert.equal(rotateLog(file, 10), true);
	assert.equal(rotateLog(join(dir, "missing.log"), 10), false);
});

test("procStart / pidAlive：本进程可判活，非法输入与死 pid 为假", () => {
	const own = procStart();
	assert.equal(typeof own, "string");
	assert.ok(own.length > 0);
	assert.equal(procStart(process.pid), own);
	assert.equal(pidAlive(process.pid, own), true);
	assert.equal(pidAlive(process.pid, "definitely-not-ours"), false);
	assert.equal(pidAlive(999_999_99), false);
	assert.equal(procStart(0), undefined);
	assert.equal(procStart(-1), undefined);
	assert.equal(procStart(1.5), undefined);
});

test("shellQuote：单引号转义", () => {
	assert.equal(shellQuote("plain"), "'plain'");
	assert.equal(shellQuote("a'b"), `'a'\\''b'`);
});

test("once：到点触发一次，负延时视为 0", async () => {
	let calls = 0;
	const fired = new Promise((resolve) => {
		once(-5, () => {
			calls += 1;
			resolve();
		});
	});
	await fired;
	assert.equal(calls, 1);
});

test("localDate：按本地日历日，不用 UTC", () => {
	assert.equal(localDate(new Date(2026, 0, 2, 23, 0)), "2026-01-02");
	assert.equal(localDate(new Date(2026, 0, 3, 0, 30)), "2026-01-03");
});
