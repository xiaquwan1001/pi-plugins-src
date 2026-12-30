// /proc 只读原语：procPpid / procComm / procCmdline / procAncestors（失败返回 undefined/"" 不抛）。
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { procAncestors, procCmdline, procComm, procPpid } from "../index.mjs";

/** 本机 /proc 可用吗（非 Linux 上没有 /proc ⇒ 只跑阴性控制）。 */
const HAS_PROC = (() => {
	try {
		return fs.readFileSync(`/proc/${process.pid}/stat`, "utf8").includes(")");
	} catch {
		return false;
	}
})();

test("procPpid / procComm / procCmdline：非法 pid 一律 undefined / \"\"（不抛）", () => {
	for (const pid of [undefined, null, 0, -1, 1.5, "1", NaN]) {
		assert.equal(procPpid(pid), undefined, `procPpid(${String(pid)})`);
		assert.equal(procComm(pid), "", `procComm(${String(pid)})`);
		assert.equal(procCmdline(pid), "", `procCmdline(${String(pid)})`);
	}
	// 不存在的 pid（比 pid_max 还大）读不到 ⇒ 阴性结果
	assert.equal(procPpid(4_194_305), undefined);
	assert.equal(procComm(4_194_305), "");
	assert.equal(procCmdline(4_194_305), "");
});

test("procPpid：是本进程的父 pid，且与 /proc/self/stat 的解析一致", () => {
	if (!HAS_PROC) return;
	const raw = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
	const rest = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/);
	const expected = Number(rest[1]);
	assert.equal(procPpid(process.pid), expected);
	assert.ok(Number.isInteger(procPpid(process.pid)), "父 pid 应是正整数");
});

test("procComm / procCmdline：本进程读到非空的 comm 与含 node 的 cmdline", () => {
	if (!HAS_PROC) return;
	const comm = procComm(process.pid);
	assert.equal(typeof comm, "string");
	assert.ok(comm.length > 0, "comm 不该为空");
	assert.equal(comm, fs.readFileSync(`/proc/${process.pid}/comm`, "utf8").trim());
	const cmdline = procCmdline(process.pid);
	assert.equal(typeof cmdline, "string");
	assert.ok(cmdline.length > 0, "cmdline 不该为空");
	assert.ok(!cmdline.includes("\0"), "NUL 已被拼成空格");
	assert.match(cmdline, /node/i);
});

test("procAncestors：从自己开始向上爬，最多 depth 跳；无重复、全正整数、止于 1", () => {
	if (!HAS_PROC) return;
	const chain = procAncestors(process.pid, { depth: 4 });
	assert.equal(chain[0], process.pid, "第一个元素是自己");
	assert.ok(chain.length <= 5, `最多 depth + 1 个元素（实际 ${chain.length}）`);
	assert.equal(new Set(chain).size, chain.length, "链上无重复（环被截断）");
	for (const pid of chain) assert.ok(Number.isInteger(pid) && pid > 0, `非法链元素 ${pid}`);
	if (chain.length > 1) assert.equal(chain[1], procPpid(process.pid), "第二个元素是父 pid");
	const last = chain[chain.length - 1];
	assert.equal(procPpid(last) !== undefined, last !== 1, "爬到 1 就停");

	// 默认 depth = 16；非法 depth 只回自己；非法 pid 回空数组
	assert.ok(procAncestors(process.pid).length >= chain.length);
	assert.deepEqual(procAncestors(process.pid, { depth: 0 }), [process.pid]);
	assert.deepEqual(procAncestors(process.pid, { depth: -3 }), [process.pid]);
	assert.deepEqual(procAncestors(0), []);
	assert.deepEqual(procAncestors("12"), []);
	assert.deepEqual(procAncestors(4_194_305, { depth: 4 }), [4_194_305], "读不到父 pid 时止于自己");
});
