// 后来者通报（`src/peer-notice.mjs` + `spawn-api` 的点名写入）：
//   - 交付面必须是 pi 的**自定义消息**（`sendMessage({customType})`），不是 `sendUserMessage`
//     （后者等同「用户敲了一句话」，会起一轮、也会被别的插件的 input 钩子看到）；
//   - 正文只有两样事实：后来者的加入时间 + 进程 pid；
//   - 阴性控制：基线里的老邻居 / 自己 / 别的 cwd / 开关关掉 / hub dedupe 都不许通报。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn as spawnProcess } from "node:child_process";
import test from "node:test";

import {
	PEER_NOTICE_CUSTOM_TYPE,
	consumePeerNotices,
	createPeerWatcher,
	peerNoticeText,
	writePeerNotice,
} from "../src/peer-notice.mjs";
import { spawn } from "../src/spawn-api.mjs";
import { longBrief, makeIsolation, startFakeHub } from "./helpers.mjs";

/** 起一个活进程（`pidAlive()` 要真活）：用例结束时必须 kill。 */
function liveProc() {
	const child = spawnProcess(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
	return child;
}

/** 往名册里写一条 presence（口径同 pi-mailbox：pid / cwd / heartbeatAt / startedAt / sessionId）。 */
function writePresence(env, entry) {
	const dir = path.join(env.PI_MAILBOX_DIR, "presence");
	fs.mkdirSync(dir, { recursive: true });
	const now = new Date().toISOString();
	fs.writeFileSync(
		path.join(dir, `${entry.pid}.json`),
		`${JSON.stringify({ heartbeatAt: now, startedAt: now, ...entry })}\n`,
	);
}

/** 假宿主：只记 `sendMessage`；`sendUserMessage` 被调用即失败（证明没走用户输入通道）。 */
function fakeHost({ cwd, env, pid, entries, now }) {
	const messages = [];
	// 忙闲可切换：空闲当场落进会话，忙时排到下一条真实用户输入。
	// 用闭包而不是 `this`（观察器把 `host.isIdle` 摘下来裸调）。
	const state = { idle: true };
	return {
		messages,
		cwd,
		env,
		pid,
		now,
		state,
		isIdle: () => state.idle,
		presence: () => entries(),
		sendMessage(message, options) {
			messages.push({ message, options });
		},
		sendUserMessage() {
			throw new Error("peer notice must never go through sendUserMessage");
		},
	};
}

test("点名件：写一件读一次就删；陈旧件/坏字段不写也不补报", () => {
	const iso = makeIsolation();
	try {
		const now = Date.now();
		const joinedAt = new Date(now).toISOString();
		assert.equal(writePeerNotice({ targetPid: 4242, pid: 5151, joinedAt }, { env: iso.env, now }), true);

		const first = consumePeerNotices(4242, { env: iso.env, now });
		assert.equal(first.length, 1);
		assert.equal(first[0].pid, 5151);
		assert.equal(first[0].joinedAt, joinedAt);
		assert.equal(consumePeerNotices(4242, { env: iso.env, now }).length, 0, "读完即删，不再补报");

		// 陈旧件（超过存活窗口）：读走但不当成新鲜通报（否则进程重启后会把老邻居全报一遍）。
		const staleAt = new Date(now - 2 * 60 * 60 * 1000).toISOString();
		assert.equal(writePeerNotice({ targetPid: 4242, pid: 6161, joinedAt: staleAt }, { env: iso.env, now: now - 2 * 60 * 60 * 1000 }), true);
		assert.equal(consumePeerNotices(4242, { env: iso.env, now }).length, 0);

		// 坏字段：pid 非正整数 / 时间解析不了 / 目标 pid 不合法。
		assert.equal(writePeerNotice({ targetPid: 4242, pid: 0, joinedAt }, { env: iso.env, now }), false);
		assert.equal(writePeerNotice({ targetPid: 4242, pid: 7, joinedAt: "not-a-time" }, { env: iso.env, now }), false);
		assert.equal(writePeerNotice({ targetPid: 0, pid: 7, joinedAt }, { env: iso.env, now }), false);

		// 开关：写方与读方一起关。
		const offEnv = { ...iso.env, PI_SESSION_SPAWN_PEER_NOTICE: "off" };
		assert.equal(writePeerNotice({ targetPid: 4242, pid: 7, joinedAt }, { env: offEnv, now }), false);
	} finally {
		iso.cleanup();
	}
});

test("观察器：基线里的老邻居不报，之后起来的才报（正文只有时间 + pid）", () => {
	const iso = makeIsolation();
	try {
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const selfPid = 1000;
		const started2 = "2026-12-14T10:00:00.000Z";
		const started3 = "2026-12-14T10:05:00.000Z";
		/** @type {Array<Record<string, any>>} */
		let entries = [{ pid: 2000, cwd, startedAt: started2, sessionId: "sess-2" }];
		const host = fakeHost({ cwd, env: iso.env, pid: selfPid, entries: () => entries, now: () => Date.parse(started3) });
		const watcher = createPeerWatcher(host);

		assert.equal(watcher.tick(), 0, "第一次 tick 是基线：老邻居只记不报");
		assert.equal(host.messages.length, 0);

		// 阴性控制：自己 / 别的 cwd（前缀相同也不算同一个工作区）不许报。
		entries = [
			...entries,
			{ pid: selfPid, cwd, startedAt: started3 },
			{ pid: 3001, cwd: `${cwd}-other`, startedAt: started3 },
		];
		assert.equal(watcher.tick(), 0);

		entries = [...entries, { pid: 3000, cwd, startedAt: started3, sessionId: "sess-3" }];
		assert.equal(watcher.tick(), 1);
		assert.equal(host.messages.length, 1);
		const [{ message, options }] = host.messages;
		assert.equal(message.customType, PEER_NOTICE_CUSTOM_TYPE);
		assert.equal(message.display, true);
		assert.equal(message.content, peerNoticeText({ pid: 3000, joinedAt: started3 }));
		assert.deepEqual(message.details, { pid: 3000, joinedAt: started3 });
		assert.deepEqual(options, {}, "空闲：当场落进会话，不传 deliverAs、没有 triggerTurn（不起一轮）");

		// 忙：排到下一条真实用户输入，不插进当前这轮的工具链。
		host.state.idle = false;
		entries = [...entries, { pid: 3002, cwd, startedAt: started3 }];
		assert.equal(watcher.tick(), 1);
		assert.deepEqual(host.messages.at(-1).options, { deliverAs: "nextTurn" });

		// 去重：同一 pid 再扫一次不重复通报。
		assert.equal(watcher.tick(), 0);
		assert.equal(host.messages.length, 2);
		watcher.stop();
	} finally {
		iso.cleanup();
	}
});

test("两条发现路径按 pid 去重：点名件与名册同时命中只报一次", () => {
	const iso = makeIsolation();
	try {
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const selfPid = 1000;
		const joinedAt = "2026-12-14T11:00:00.000Z";
		/** @type {Array<Record<string, any>>} */
		let entries = [];
		const host = fakeHost({ cwd, env: iso.env, pid: selfPid, entries: () => entries, now: () => Date.parse(joinedAt) });
		const watcher = createPeerWatcher(host);
		watcher.tick(); // 基线（空）

		// 写方点名 + 名册也出现同一个 pid。
		assert.equal(writePeerNotice({ targetPid: selfPid, pid: 4000, joinedAt }, { env: iso.env, now: Date.parse(joinedAt) }), true);
		entries = [{ pid: 4000, cwd, startedAt: joinedAt, sessionId: "sess-4" }];
		assert.equal(watcher.tick(), 1);
		assert.equal(watcher.tick(), 0);
		assert.equal(host.messages.length, 1);
		watcher.stop();

		// 开关关掉 ⇒ 一条都不发，也不写点名件。
		const offEnv = { ...iso.env, PI_SESSION_SPAWN_PEER_NOTICE: "off" };
		const offHost = fakeHost({ cwd, env: offEnv, pid: selfPid, entries: () => entries, now: () => Date.parse(joinedAt) });
		const offWatcher = createPeerWatcher(offHost);
		assert.equal(offWatcher.tick(), 0);
		assert.equal(offWatcher.tick(), 0);
		assert.equal(offHost.messages.length, 0);
		offWatcher.stop();
	} finally {
		iso.cleanup();
	}
});

test("spawn 成功：给同 cwd 的先起会话落点名件（后来者的 pid + 时间），不给自己落", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	const procs = [liveProc(), liveProc()];
	try {
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		for (const proc of procs) writePresence(iso.env, { pid: proc.pid, cwd, sessionId: `peer-${proc.pid}` });
		const env = { ...iso.env, PI_HUB_URL: hub.url, PI_SPAWN_MAX_PEERS_PER_CWD: "5" };

		const result = await spawn({ cwd, kickoff: longBrief("notify the earlier peers"), source: "cli" }, { env });
		assert.equal(result.ok, true);
		assert.equal(result.pid, 4242, "假 hub 回的 pid");
		assert.equal(result.peersNotified, 2);

		for (const proc of procs) {
			const notices = consumePeerNotices(proc.pid, { env, now: Date.now() });
			assert.equal(notices.length, 1, `先起的会话 ${proc.pid} 应收到一条`);
			assert.equal(notices[0].pid, 4242, "点的是后来者（不是发起方）");
			assert.match(peerNoticeText(notices[0]), /peer joined \S+ pid 4242$/);
		}
		assert.equal(consumePeerNotices(process.pid, { env, now: Date.now() }).length, 0, "发起方自己不收");
	} finally {
		for (const proc of procs) proc.kill("SIGKILL");
		await hub.close();
		iso.cleanup();
	}
});

test("阴性控制：hub dedupe（没有新进程）与开关关掉都不落点名件", async () => {
	const iso = makeIsolation();
	const dedupeHub = await startFakeHub({ handoff: () => ({ status: 200, body: { id: "sess-dup", pid: 4242, dedupe: true } }) });
	const plainHub = await startFakeHub();
	const proc = liveProc();
	try {
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		writePresence(iso.env, { pid: proc.pid, cwd, sessionId: `peer-${proc.pid}` });

		const base = { ...iso.env, PI_SPAWN_MAX_PEERS_PER_CWD: "5" };
		const deduped = await spawn({ cwd, kickoff: longBrief("dedupe replay"), source: "cli" }, { env: { ...base, PI_HUB_URL: dedupeHub.url } });
		assert.equal(deduped.ok, true);
		assert.equal(deduped.dedupe, true);
		assert.equal(deduped.peersNotified, undefined);
		assert.equal(consumePeerNotices(proc.pid, { env: base, now: Date.now() }).length, 0, "重放同一个会话不算后来者");

		const off = await spawn(
			{ cwd, kickoff: longBrief("notice disabled"), source: "cli" },
			{ env: { ...base, PI_HUB_URL: plainHub.url, PI_SESSION_SPAWN_PEER_NOTICE: "off" } },
		);
		assert.equal(off.ok, true);
		assert.equal(off.peersNotified, undefined);
		assert.equal(consumePeerNotices(proc.pid, { env: base, now: Date.now() }).length, 0);
	} finally {
		proc.kill("SIGKILL");
		await dedupeHub.close();
		await plainHub.close();
		iso.cleanup();
	}
});
