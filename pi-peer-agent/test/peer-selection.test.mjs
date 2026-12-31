import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	canonPath, isDescendantProcess, isSubagentRunSessionFile, peerSessionPresence, peersInCwd, pickReusablePeer,
} from "../src/peer-selection.mjs";

test("canonPath：realpath 归一（不存在退回 resolve）", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-registry-canon-"));
	try {
		const real = fs.realpathSync(root);
		assert.equal(canonPath(root), real);
		assert.equal(canonPath(path.join(root, ".", "sub", "..")), real);
		assert.equal(canonPath(""), "");
		const missing = path.join(root, "does-not-exist");
		assert.equal(canonPath(missing), path.resolve(missing));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("isSubagentRunSessionFile：只认 subagent-artifacts 或 run-<n> 路径段", () => {
	assert.equal(isSubagentRunSessionFile("/x/subagent-artifacts/abc/run-0/session.jsonl"), true);
	assert.equal(isSubagentRunSessionFile("/x/sessions/abc/run-12/session.jsonl"), true);
	assert.equal(isSubagentRunSessionFile("/x/sessions/normal/session.jsonl"), false);
	assert.equal(isSubagentRunSessionFile(null), false);
	assert.equal(isSubagentRunSessionFile(""), false);
});

test("isDescendantProcess：/proc ppid 链识别真后代；自己/非法/爬不到一律 false", async () => {
	assert.equal(isDescendantProcess(process.pid, process.pid), false);
	assert.equal(isDescendantProcess(-1, process.pid), false);
	assert.equal(isDescendantProcess(process.pid, -1), false);
	if (!existsSync(`/proc/${process.pid}/stat`)) {
		assert.equal(isDescendantProcess(999999, process.pid), false);
		return;
	}
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	try {
		// 等 /proc/<child.pid>/stat 出现（spawn 返回时子进程可能还没 exec 完）
		for (let i = 0; i < 100 && !existsSync(`/proc/${child.pid}/stat`); i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.equal(isDescendantProcess(child.pid, process.pid), true, "子进程的 ppid 链能爬到本进程");
	} finally {
		child.kill("SIGKILL");
		await new Promise((resolve) => child.once("exit", resolve));
	}
});

test("peerSessionPresence / peersInCwd：排除自己/无效 pid/子代理归档；同 cwd realpath 精确匹配", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-registry-peers-"));
	try {
		const sub = path.join(root, "sub");
		mkdirSync(sub, { recursive: true });
		const entries = [
			{ pid: process.pid, cwd: root, sessionFile: "/x/s.jsonl" },
			{ pid: 0, cwd: root },
			{ pid: -1, cwd: root },
			{ pid: 1.5, cwd: root },
			null,
			{ pid: 9_999_999, cwd: root, sessionFile: "/x/subagent-artifacts/r/run-0/session.jsonl" },
			{ pid: 9_999_999, cwd: root, sessionFile: "/x/s.jsonl", tag: "same" },
			{ pid: 9_999_998, cwd: sub, sessionFile: "/x/s.jsonl", tag: "nested" },
			{ pid: 9_999_997, cwd: "/elsewhere", sessionFile: "/x/s.jsonl", tag: "other" },
		];
		const peers = peerSessionPresence(entries, { selfPid: process.pid });
		assert.deepEqual(
			peers.map((e) => e.tag),
			["same", "nested", "other"],
			"排除自己/无效 pid/子代理归档；其余保留（死活在 listLivePresence 判）",
		);
		const sameDir = peersInCwd(peers, canonPath(root));
		assert.deepEqual(sameDir.map((e) => e.tag), ["same"], "同 cwd 按 realpath 精确匹配，不做前缀匹配");
		assert.deepEqual(peersInCwd(entries, ""), [], "空 cwdReal ⇒ 空数组");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pickReusablePeer：只回收空闲真·平级会话，返回统一 { pid, sessionId, cwd, labels } 形状", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-registry-reuse-"));
	try {
		const proj = path.join(root, "proj");
		const other = path.join(root, "other");
		mkdirSync(proj, { recursive: true });
		mkdirSync(other, { recursive: true });
		const cwd = canonPath(proj);
		const alias = path.join(root, ".", "proj");
		const base = { pid: 4321, cwd, sessionId: "peer-1", sessionFile: path.join(cwd, "session.jsonl"), busy: false };

		const hit = pickReusablePeer([base], { cwd });
		assert.deepEqual(hit, { pid: 4321, sessionId: "peer-1", cwd, labels: [] }, "labels 缺失数组化为 []，额外字段不带出");
		assert.deepEqual(
			pickReusablePeer([{ ...base, labels: ["lane:L1", "project:x"] }], { cwd }),
			{ pid: 4321, sessionId: "peer-1", cwd, labels: ["lane:L1", "project:x"] },
		);
		assert.equal(pickReusablePeer([{ ...base, cwd: alias }], { cwd })?.sessionId, "peer-1", "同 cwd 按 realpath 比较");

		// 逐条判据：任何一条命中即跳过该 peer；全不命中时返回 null
		for (const [label, peer] of [
			["self:true", { ...base, self: true }],
			["busy:true", { ...base, busy: true }],
			["busy 缺失", { ...base, busy: undefined }],
			["boot:true", { ...base, boot: true }],
			["bootSession 非空", { ...base, bootSession: "boot-1" }],
			["pid 0", { ...base, pid: 0 }],
			["pid 非整数", { ...base, pid: 1.5 }],
			["sessionId 空", { ...base, sessionId: "   " }],
			["sessionId 缺失", { ...base, sessionId: undefined }],
			["子代理 run 归档", { ...base, sessionFile: "/x/subagent-artifacts/run-1/run-0/session.jsonl" }],
		]) {
			assert.equal(pickReusablePeer([peer], { cwd }), null, `${label} 不命中`);
		}
		assert.equal(pickReusablePeer([{ ...base, cwd: other }], { cwd }), null, "异 cwd 不命中");
		assert.equal(
			pickReusablePeer([base], { cwd, excludeSessionIds: new Set(["peer-1"]) }),
			null,
			"excludeSessionIds 命中不回收",
		);
		assert.equal(
			pickReusablePeer([{ ...base, self: true }, { ...base, pid: 4322, sessionId: "peer-2" }], { cwd })?.sessionId,
			"peer-2",
			"跳过不可用项，返回第一个可用项",
		);
		assert.equal(pickReusablePeer([{ ...base, cwd: other }], {})?.sessionId, "peer-1", "不给 cwd 则不做 cwd 过滤");
		assert.equal(
			pickReusablePeer([{ ...base, sessionId: " peer-trim " }], { cwd })?.sessionId,
			"peer-trim",
			"sessionId 按 trim 后取值",
		);

		// cwd 的 `~` 展开认传入 env
		const home = path.join(root, "home");
		const homeProj = path.join(home, "proj");
		mkdirSync(homeProj, { recursive: true });
		const homeReal = canonPath(homeProj);
		const homePeer = { ...base, cwd: homeReal };
		assert.equal(pickReusablePeer([homePeer], { cwd: "~/proj", env: { HOME: home } })?.sessionId, "peer-1");
		assert.equal(pickReusablePeer([homePeer], { cwd: "~/proj", env: { HOME: path.join(root, "nope") } }), null);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
