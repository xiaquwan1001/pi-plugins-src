// fileMtimeMs 自测：真实 mtime 口径 + 缺失回落 fallbackMs（阳性 + 阴性）。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { fileMtimeMs } from "../index.mjs";

test("fileMtimeMs：存在文件/目录返回真实 mtime 毫秒", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-plugin-kit-mtime-"));
	try {
		const file = join(dir, "a.txt");
		writeFileSync(file, "x");
		const fixed = new Date(1_700_000_000_000);
		utimesSync(file, fixed, fixed);
		assert.ok(Math.abs(fileMtimeMs(file) - fixed.getTime()) < 1, "文件 mtime 与 utimes 设定一致");
		assert.equal(typeof fileMtimeMs(dir), "number", "目录也支持");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fileMtimeMs：缺失/读不到返回 undefined（不抛；fallback 由调用方自接）", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-plugin-kit-mtime-miss-"));
	try {
		assert.equal(fileMtimeMs(join(dir, "missing")), undefined, "缺失路径返回 undefined，不抛");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
