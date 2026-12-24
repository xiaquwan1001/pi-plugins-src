// 通用缓存原语自测：文件 mtime 指纹 + 实例级 key/指纹快照缓存。
// 零宿主、无模块级状态；时钟与 mtime 由参数注入（不读真实时钟）。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { createFingerprintCache, fileFingerprint } from "../index.mjs";

let dir;
before(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-plugin-kit-cache-"));
});
after(() => {
	rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- fileFingerprint
test("fileFingerprint：路径顺序拼接，缺文件/读不到记 '-'，mtime 变则指纹变", () => {
	const mtimes = new Map([
		["/a", 10],
		["/b", 20],
	]);
	const mtimeOf = (path) => mtimes.get(path);
	assert.equal(fileFingerprint(["/a", "/b"], mtimeOf), "10|20", "两份都在：按顺序 join('|')");
	assert.equal(fileFingerprint(["/a", "/missing/b"], mtimeOf), "10|-", "缺文件记 '-'");
	assert.equal(fileFingerprint(["/missing/b", "/a"], mtimeOf), "-|10", "缺文件位置不同 ⇒ 指纹不同");
	assert.equal(fileFingerprint(["/a", "/b"], mtimeOf), fileFingerprint(["/a", "/b"], mtimeOf), "阴性对照：同一输入指纹稳定");
	assert.equal(fileFingerprint(["/a", "/b"], (path) => (path === "/b" ? 21 : 10)), "10|21", "mtime 变 ⇒ 指纹变");
	assert.notEqual(
		fileFingerprint(["/a", "/b"], mtimeOf),
		fileFingerprint(["/a", "/missing/b"], mtimeOf),
		"缺文件确实改变指纹",
	);

	const real = join(dir, "real.json");
	writeFileSync(real, "{}");
	const present = fileFingerprint([real, `${real}.nope`]);
	assert.match(present, /^\d+(\.\d+)?\|-$/, "默认 mtimeOf=fileMtimeMs：存在文件有数字 mtime，缺文件 '-'");
});

// ---------------------------------------------------------------- createFingerprintCache
test("createFingerprintCache：mtime 变触发重读；mtime 不变不重读", () => {
	const state = { mtime: 1, loads: 0 };
	const cache = createFingerprintCache({
		key: (cwd) => cwd,
		fingerprint: () => fileFingerprint(["/cfg"], () => state.mtime),
		load: () => {
			state.loads += 1;
			return { value: state.loads === 1 ? "v1" : "v2" };
		},
	});
	assert.equal(cache.get("/proj").value, "v1");
	assert.equal(state.loads, 1);

	// 阴性对照：mtime 没变 ⇒ 不重读（即使 minIntervalMs=0 每次都算了指纹）。
	assert.equal(cache.get("/proj").value, "v1");
	assert.equal(state.loads, 1);

	// 阳性：mtime 变了 ⇒ 重读，拿到新值。
	state.mtime = 2;
	assert.equal(cache.get("/proj").value, "v2");
	assert.equal(state.loads, 2);
});

test("createFingerprintCache：节流窗口内不重算指纹、不重读；窗口过后指纹变才重读", () => {
	const state = { clock: 1_000_000, mtime: 1, fingerprints: 0, loads: 0 };
	const cache = createFingerprintCache({
		key: (cwd) => cwd,
		fingerprint: () => {
			state.fingerprints += 1;
			return String(state.mtime);
		},
		load: () => {
			state.loads += 1;
			return state.loads;
		},
		now: () => state.clock,
		minIntervalMs: 1000,
	});
	assert.equal(cache.get("/proj"), 1);
	assert.equal(state.fingerprints, 1);
	assert.equal(state.loads, 1);

	// 阴性对照：窗口内文件变了也不重算指纹、不重读。
	state.mtime = 2;
	state.clock += 999;
	assert.equal(cache.get("/proj"), 1);
	assert.equal(state.fingerprints, 1, "窗口内不重算指纹");
	assert.equal(state.loads, 1, "窗口内不重读");

	// 阳性：窗口过去 + mtime 变了 ⇒ 重算指纹并重读。
	state.clock += 1;
	assert.equal(cache.get("/proj"), 2);
	assert.equal(state.fingerprints, 2);
	assert.equal(state.loads, 2);

	// 阴性对照 2：窗口过去但指纹没变 ⇒ 重算指纹但不重读。
	state.clock += 5000;
	assert.equal(cache.get("/proj"), 2);
	assert.equal(state.fingerprints, 3);
	assert.equal(state.loads, 2);
});

test("createFingerprintCache：key 切换必重读（不在窗口内串缓存），默认 key 取 ctx.cwd", () => {
	const state = { clock: 0, reloads: [] };
	const cache = createFingerprintCache({
		fingerprint: (ctx) => String(ctx.mtime),
		load: (ctx) => {
			state.reloads.push(ctx.cwd);
			return `${ctx.cwd}:${state.reloads.length}`;
		},
		now: () => state.clock,
		minIntervalMs: 60_000,
	});
	assert.equal(cache.get({ cwd: "/a", mtime: 1 }), "/a:1");
	// 节流窗口内切 key：不能把 /a 的缓存串给 /b。
	state.clock += 1;
	assert.equal(cache.get({ cwd: "/b", mtime: 1 }), "/b:2");
	assert.deepEqual(state.reloads, ["/a", "/b"]);
	// 切回 /a 也重读（单快照，只留最近一次 key）。
	assert.equal(cache.get({ cwd: "/a", mtime: 1 }), "/a:3");
	assert.deepEqual(state.reloads, ["/a", "/b", "/a"]);
});

test("createFingerprintCache：invalidate 清快照与节流时间戳，下次必重读", () => {
	const state = { clock: 0, loads: 0 };
	const cache = createFingerprintCache({
		key: (cwd) => cwd,
		fingerprint: () => "same",
		load: () => {
			state.loads += 1;
			return state.loads;
		},
		now: () => state.clock,
		minIntervalMs: 1000,
	});
	assert.equal(cache.get("/proj"), 1);
	state.clock += 1;
	assert.equal(cache.get("/proj"), 1, "阴性对照：窗口内无 invalidate ⇒ 命中缓存");
	cache.invalidate();
	assert.equal(cache.get("/proj"), 2, "invalidate 后窗口内也强制重读（指纹没变也重读）");
	assert.equal(state.loads, 2);
});

test("createFingerprintCache：指纹可带 env；env 变立即重读，env 不变不重读", () => {
	const state = { loads: 0 };
	const cache = createFingerprintCache({
		key: (ctx) => ctx.cwd,
		fingerprint: (ctx) => `${ctx.mtime}:${ctx.env?.LIMIT ?? ""}`,
		load: (ctx) => {
			state.loads += 1;
			return ctx.env?.LIMIT ?? "default";
		},
	});
	assert.equal(cache.get({ cwd: "/proj", mtime: 1, env: {} }), "default");
	assert.equal(state.loads, 1);

	// 阴性对照：mtime/env 都没变 ⇒ 不重读。
	assert.equal(cache.get({ cwd: "/proj", mtime: 1, env: {} }), "default");
	assert.equal(state.loads, 1);

	// 阳性：只改 env（mtime 不变）⇒ 重读，新值即时生效。
	assert.equal(cache.get({ cwd: "/proj", mtime: 1, env: { LIMIT: "30" } }), "30");
	assert.equal(state.loads, 2);
});

test("createFingerprintCache：minIntervalMs=0 每次调用都算指纹，但只有变化才 load", () => {
	const state = { fingerprints: 0, loads: 0, mtime: 1 };
	const cache = createFingerprintCache({
		fingerprint: () => {
			state.fingerprints += 1;
			return String(state.mtime);
		},
		load: () => {
			state.loads += 1;
			return state.loads;
		},
		key: (ctx) => ctx,
	});
	assert.equal(cache.get("/proj"), 1);
	assert.equal(cache.get("/proj"), 1);
	assert.equal(cache.get("/proj"), 1);
	assert.equal(state.fingerprints, 3, "不节流：每次调用都算指纹");
	assert.equal(state.loads, 1, "指纹没变 ⇒ 不重读");

	state.mtime = 2;
	assert.equal(cache.get("/proj"), 2);
	assert.equal(state.fingerprints, 4);
	assert.equal(state.loads, 2);
});

test("createFingerprintCache：load 抛错原样向上抛，不吞异常也不留下半更新快照", () => {
	let calls = 0;
	const cache = createFingerprintCache({
		key: (cwd) => cwd,
		fingerprint: () => "fp",
		load: () => {
			calls += 1;
			if (calls === 1) throw new Error("boom");
			return "ok";
		},
	});
	assert.throws(() => cache.get("/proj"), /boom/);
	assert.equal(cache.get("/proj"), "ok", "上次抛错未污染快照 ⇒ 下次正常 load");
	assert.equal(cache.get("/proj"), "ok");
	assert.equal(calls, 2);
});
