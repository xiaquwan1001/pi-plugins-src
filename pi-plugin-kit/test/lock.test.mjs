// 跨进程文件锁原语（src/lock.mjs）：token + 陈旧回收 + TOCTOU 复核 + 无默认 attempts。
// 只在临时目录里动盘；不碰真实时钟（陈旧判据用写入的 at / utimes 构造）。
import assert from "node:assert/strict";
import fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { acquireFileLock, reclaimFileLock, releaseFileLock, withFileLock } from "../index.mjs";

let dir;
before(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-plugin-kit-lock-"));
});
after(() => {
	rmSync(dir, { recursive: true, force: true });
});

let seq = 0;
function target(name = `t${seq++}.json`) {
	const file = join(dir, "sub", name);
	mkdirSync(join(dir, "sub"), { recursive: true });
	return file;
}

test("acquireFileLock：拿锁 → 锁文件存在且写着 token → release 删自己的锁", () => {
	const file = target();
	const lockPath = `${file}.lock`;
	const handle = acquireFileLock(file, { attempts: 1 });
	assert.ok(handle, "空锁必拿到");
	assert.equal(handle.lockPath, lockPath);
	assert.equal(existsSync(lockPath), true);
	const record = JSON.parse(readFileSync(lockPath, "utf8"));
	assert.equal(record.token, handle.token);
	assert.equal(record.pid, process.pid);
	assert.equal(releaseFileLock(handle), true);
	assert.equal(existsSync(lockPath), false, "释放后不残留锁文件");
	assert.equal(releaseFileLock(handle), true, "锁文件已不在 ⇒ 视作成功");
	assert.equal(releaseFileLock(undefined), false, "无效 handle ⇒ false");
});

test("attempts 没有默认值：缺省/非法 ⇒ 0 次尝试 ⇒ undefined，不碰锁文件", () => {
	const file = target();
	const lockPath = `${file}.lock`;
	for (const opts of [undefined, {}, { attempts: 0 }, { attempts: -1 }, { attempts: 1.5 }, { attempts: "2" }]) {
		assert.equal(acquireFileLock(file, opts), undefined, JSON.stringify(opts));
		assert.equal(existsSync(lockPath), false, "缺 attempts 不得创建锁文件");
	}
});

test("活锁占用：attempts 用尽返回 undefined、不删别人的锁、不执行 fn", () => {
	const file = target();
	const lockPath = `${file}.lock`;
	writeFileSync(lockPath, JSON.stringify({ token: "other-live", pid: process.pid, at: Date.now() }));
	const startedAt = Date.now();
	assert.equal(acquireFileLock(file, { attempts: 2, retryDelayMs: 1 }), undefined);
	assert.ok(Date.now() - startedAt < 2_000, "有限重试后放弃");
	assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "other-live", "不得误删别人的活锁");
	let ran = 0;
	const result = withFileLock(file, { attempts: 1, retryDelayMs: 1 }, () => {
		ran += 1;
		return "x";
	});
	assert.deepEqual(result, { locked: false });
	assert.equal(ran, 0, "拿不到锁不得执行 fn");
	rmSync(lockPath, { force: true });
});

test("陈旧锁：at 超过 staleMs 或 mtime 超过 staleMs 都可回收（reclaimFileLock + acquire）", () => {
	const file = target();
	const lockPath = `${file}.lock`;
	writeFileSync(lockPath, JSON.stringify({ token: "stale-at", pid: 999_999, at: Date.now() - 6_000 }));
	assert.equal(reclaimFileLock(lockPath, { staleMs: 5_000 }), true);
	assert.equal(existsSync(lockPath), false);

	writeFileSync(lockPath, JSON.stringify({ token: "stale-mtime", pid: 999_999, at: Date.now() }));
	const old = new Date(Date.now() - 6_000);
	utimesSync(lockPath, old, old);
	const handle = acquireFileLock(file, { attempts: 1, staleMs: 5_000 });
	assert.ok(handle, "陈旧锁被回收后可拿到锁");
	assert.equal(releaseFileLock(handle), true);
	assert.equal(existsSync(lockPath), false);
});

test("reclaimFileLock：新鲜锁不回收；不存在的锁返回 false（不抛）", () => {
	const file = target();
	const lockPath = `${file}.lock`;
	writeFileSync(lockPath, JSON.stringify({ token: "fresh", pid: process.pid, at: Date.now() }));
	assert.equal(reclaimFileLock(lockPath, { staleMs: 5_000 }), false);
	assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "fresh", "新鲜锁不得删");
	assert.equal(reclaimFileLock(join(dir, "nope.lock"), { staleMs: 5_000 }), false);
	rmSync(lockPath, { force: true });
});

test("release 按 token 校验：锁已换成别人的 token ⇒ false 且不删", () => {
	const file = target();
	const lockPath = `${file}.lock`;
	const handle = acquireFileLock(file, { attempts: 1 });
	assert.ok(handle);
	writeFileSync(lockPath, JSON.stringify({ token: "someone-else", pid: process.pid, at: Date.now() }));
	assert.equal(releaseFileLock(handle), false);
	assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "someone-else");
	rmSync(lockPath, { force: true });
});

test("TOCTOU：写锁后被并发回收者替换/删除 ⇒ 本次不视为持锁，重试可重新拿到", () => {
	const file = target();
	const lockPath = `${file}.lock`;
	const origWriteFileSync = fs.writeFileSync;

	// ① 写入本 token 后立刻被替换成别人的 token。
	let replaced = false;
	fs.writeFileSync = function (target, data, ...rest) {
		const result = origWriteFileSync.call(this, target, data, ...rest);
		if (typeof target === "number" && !replaced) {
			replaced = true;
			origWriteFileSync.call(this, lockPath, JSON.stringify({ token: "stolen", pid: process.pid, at: Date.now() }));
		}
		return result;
	};
	let wrote = 0;
	let stolen;
	try {
		stolen = withFileLock(file, { attempts: 2, retryDelayMs: 1 }, () => {
			wrote += 1;
			return "written";
		});
	} finally {
		fs.writeFileSync = origWriteFileSync;
	}
	assert.deepEqual(stolen, { locked: false });
	assert.equal(wrote, 0, "被抢走后不得当作持锁");
	assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "stolen", "不得 unlink 别人 token 的锁");
	rmSync(lockPath, { force: true });

	// ② 写入本 token 后立刻被删除；本次不视为持锁，重试仍能拿到。
	let deleted = false;
	fs.writeFileSync = function (target, data, ...rest) {
		const result = origWriteFileSync.call(this, target, data, ...rest);
		if (typeof target === "number" && !deleted) {
			deleted = true;
			rmSync(lockPath, { force: true });
		}
		return result;
	};
	let handle;
	try {
		handle = acquireFileLock(file, { attempts: 2, retryDelayMs: 1 });
	} finally {
		fs.writeFileSync = origWriteFileSync;
	}
	assert.ok(handle, "被删后可重试拿到锁");
	assert.equal(releaseFileLock(handle), true);
	assert.equal(existsSync(lockPath), false);
});

test("withFileLock：返回 fn 的值并释放锁；fn 抛错原样上抛但锁仍被释放", () => {
	const file = target();
	const lockPath = `${file}.lock`;
	const ok = withFileLock(file, { attempts: 1 }, () => {
		assert.equal(existsSync(lockPath), true, "临界区内锁在位");
		return 42;
	});
	assert.deepEqual(ok, { locked: true, value: 42 });
	assert.equal(existsSync(lockPath), false);

	assert.throws(
		() =>
			withFileLock(file, { attempts: 1 }, () => {
				throw new Error("boom");
			}),
		/boom/,
	);
	assert.equal(existsSync(lockPath), false, "fn 抛错也要释放锁");
});
