// 后来者通报（`src/peer-notice.mjs` + `spawn-api` 的点名写入）：
//   - 默认关闭（opt-in）：显式 `PI_SESSION_SPAWN_PEER_NOTICE=on|1|true` 才落点名件/装观察器；
//   - 交付面必须是 pi 的**自定义消息**（`sendMessage({customType})`），不是 `sendUserMessage`
//     （后者等同「用户敲了一句话」，会起一轮、也会被别的插件的 input 钩子看到）；
//   - 正文只有两样事实：后来者的加入时间 + 进程 pid；
//   - 阴性控制：基线里的老邻居 / 自己 / 别的 cwd / 开关关掉 / hub dedupe 都不许通报。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn as spawnProcess } from "node:child_process";
import test from "node:test";

import {
	PEER_NOTICE_CUSTOM_TYPE,
	consumePeerNotices,
	createPeerWatcher,
	peerNoticeEnabled,
	peerNoticeText,
	writePeerNotice,
} from "../src/peer-notice.mjs";
import { isSubagentRunSessionFile, peerSessionPresence } from "../src/state.mjs";
import { spawn } from "../src/spawn-api.mjs";
import { longBrief, makeIsolation, startFakeHub } from "./helpers.mjs";

/** 起一个活进程（`pidAlive()` 要真活）：用例结束时必须 kill。 */
function liveProc() {
	const child = spawnProcess(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
	return child;
}

/**
 * 起一个**已 reparent** 的活进程，模拟真实的平级会话（终端/hub 拉起的另一个 pi）。
 *
 * 为什么不能直接用 `liveProc()`：本包的判据把「本进程的后代」排除成非平级会话
 * （子代理 runner / 临时探针就是这种），而用例里直接 spawn 的进程恰好都是后代。
 * 这里让中间进程 detach 出孙进程后退出，孙进程被 init 收养 ⇒ 真·平级。
 * @returns {{pid:number, kill:()=>void}}
 */
function orphanLiveProc() {
	const script =
		"const{spawn}=require('node:child_process');" +
		"const c=spawn(process.execPath,['-e','setTimeout(()=>{},120000)'],{stdio:'ignore',detached:true});" +
		"console.log(c.pid);c.unref();";
	const pid = Number(execFileSync(process.execPath, ["-e", script], { encoding: "utf8" }).trim());
	const deadline = Date.now() + 3000;
	while (Date.now() < deadline) {
		try {
			const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
			if (Number(fields[1]) !== process.pid) break;
		} catch {
			break;
		}
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
	}
	return { pid, kill: () => { try { process.kill(pid, "SIGKILL"); } catch { /* 已退出 */ } } };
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
		// 开关默认关闭：未显式开启（缺省/off/0/false/其他值）一律不写点名件；显式 on|1|true 才开。
		assert.equal(peerNoticeEnabled(iso.env), false, "缺省关");
		for (const value of ["off", "0", "false", "", "yes"]) {
			assert.equal(peerNoticeEnabled({ ...iso.env, PI_SESSION_SPAWN_PEER_NOTICE: value }), false, `值 ${JSON.stringify(value)} 应关`);
		}
		for (const value of ["on", "1", "true", "ON", " true "]) {
			assert.equal(peerNoticeEnabled({ ...iso.env, PI_SESSION_SPAWN_PEER_NOTICE: value }), true, `值 ${JSON.stringify(value)} 应开`);
		}
		assert.equal(writePeerNotice({ targetPid: 4242, pid: 5151, joinedAt }, { env: iso.env, now }), false, "默认关：不写点名件");

		const env = { ...iso.env, PI_SESSION_SPAWN_PEER_NOTICE: "on" };
		assert.equal(writePeerNotice({ targetPid: 4242, pid: 5151, joinedAt }, { env, now }), true);

		const first = consumePeerNotices(4242, { env, now });
		assert.equal(first.length, 1);
		assert.equal(first[0].pid, 5151);
		assert.equal(first[0].joinedAt, joinedAt);
		assert.equal(consumePeerNotices(4242, { env, now }).length, 0, "读完即删，不再补报");

		// 陈旧件（超过存活窗口）：读走但不当成新鲜通报（否则进程重启后会把老邻居全报一遍）。
		const staleAt = new Date(now - 2 * 60 * 60 * 1000).toISOString();
		assert.equal(writePeerNotice({ targetPid: 4242, pid: 6161, joinedAt: staleAt }, { env, now: now - 2 * 60 * 60 * 1000 }), true);
		assert.equal(consumePeerNotices(4242, { env, now }).length, 0);

		// 坏字段：pid 非正整数 / 时间解析不了 / 目标 pid 不合法。
		assert.equal(writePeerNotice({ targetPid: 4242, pid: 0, joinedAt }, { env, now }), false);
		assert.equal(writePeerNotice({ targetPid: 4242, pid: 7, joinedAt: "not-a-time" }, { env, now }), false);
		assert.equal(writePeerNotice({ targetPid: 0, pid: 7, joinedAt }, { env, now }), false);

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
		const host = fakeHost({
			cwd,
			env: { ...iso.env, PI_SESSION_SPAWN_PEER_NOTICE: "on" },
			pid: selfPid,
			entries: () => entries,
			now: () => Date.parse(started3),
		});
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

		// 忙：**不进宿主的 nextTurn 队列**（那条队列没保质期：2026-12-14 事故里一条 12 分钟前的通报
		// 被 /tree 回退重发冲了出来）。先攒在本地，等自己空闲的下一拍发。
		host.state.idle = false;
		entries = [...entries, { pid: 3002, cwd, startedAt: started3 }];
		assert.equal(watcher.tick(), 0, "忙时不发");
		assert.equal(host.messages.length, 1, "忙时一条都不进会话");
		assert.deepEqual(watcher.pending(), [{ pid: 3002, joinedAt: started3 }], "忙时攒在本进程的 pending 里");
		host.state.idle = true;
		assert.equal(watcher.tick(), 1, "空闲的下一拍抖出去");
		assert.deepEqual(host.messages.at(-1).options, {}, "投递一律不进 deliverAs 队列");
		assert.equal(watcher.pending().length, 0);

		// 去重：同一 pid 再扫一次不重复通报。
		assert.equal(watcher.tick(), 0);
		assert.equal(host.messages.length, 2);
		watcher.stop();
	} finally {
		iso.cleanup();
	}
});

test("提醒自己的阴性控制：后代进程 / 子代理 run 归档会话都不算「后来者」", () => {
	const iso = makeIsolation();
	try {
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const selfPid = 1000;
		const joinedAt = "2026-12-14T12:07:52.719Z";
		// 自己拉起的子进程（真的活人 pid）：它是本会话的后代，不是平级会话。
		const child = spawnProcess(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
		/** @type {Array<Record<string, any>>} */
		let entries = [];
		const host = fakeHost({
			cwd,
			env: { ...iso.env, PI_SESSION_SPAWN_PEER_NOTICE: "on" },
			pid: process.pid,
			entries: () => entries,
			now: () => Date.parse(joinedAt),
		});
		const watcher = createPeerWatcher(host);
		watcher.tick(); // 基线

		entries = [
			// ① 进程内后代进程（子代理 runner / 临时 pi 探针）：同 cwd、独立 pid、进 presence
			{ pid: child.pid, cwd, startedAt: joinedAt, mode: "rpc" },
			// ② 子代理 run 归档会话（即使它是别的进程）
			{
				pid: 3001,
				cwd,
				startedAt: joinedAt,
				sessionFile: path.join(cwd, "subagent-artifacts", "run-42", "run-0", "session.jsonl"),
			},
			// ③ 旧式 `<会话目录>/<uuid>/run-0/session.jsonl`
			{ pid: 3002, cwd, startedAt: joinedAt, sessionFile: path.join(cwd, "sess", "abc", "run-0", "session.jsonl") },
		];
		assert.equal(watcher.tick(), 0, "这三类都不许通报");
		assert.equal(host.messages.length, 0);

		// 阳性对照：真的平级会话（另一个进程、普通会话文件）照旧报
		entries = [...entries, { pid: 3003, cwd, startedAt: joinedAt, sessionFile: path.join(cwd, "2026-12-14T12-19-46.jsonl") }];
		assert.equal(watcher.tick(), 1);
		assert.equal(host.messages.length, 1);
		assert.equal(host.messages[0].message.details.pid, 3003);
		watcher.stop();
		child.kill("SIGKILL");
	} finally {
		iso.cleanup();
	}
});

test("投递时效：攒下的通报过期就丢（不许 12 分钟后再提醒）", () => {
	const iso = makeIsolation();
	try {
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const joinedAt = "2026-12-14T12:07:52.719Z";
		const joinedMs = Date.parse(joinedAt);
		let clock = joinedMs;
		/** @type {Array<Record<string, any>>} */
		let entries = [];
		const host = fakeHost({
			cwd,
			env: { ...iso.env, PI_SESSION_SPAWN_PEER_NOTICE: "on" },
			pid: 1000,
			entries: () => entries,
			now: () => clock,
		});
		const watcher = createPeerWatcher(host);
		watcher.tick(); // 基线

		// 忙：攒下一条
		host.state.idle = false;
		entries = [{ pid: 4000, cwd, startedAt: joinedAt }];
		assert.equal(watcher.tick(), 0);
		assert.equal(watcher.pending().length, 1);

		// 12 分钟后（/tree 回退重发那一幕）：空闲了也不发 —— 迟到 12 分钟的「有人来了」没有价值
		clock = joinedMs + 12 * 60 * 1000;
		host.state.idle = true;
		assert.equal(watcher.tick(), 0);
		assert.equal(host.messages.length, 0, "过期通报不投递");
		assert.equal(watcher.dropped(), 1);
		assert.equal(watcher.pending().length, 0);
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
		const onEnv = { ...iso.env, PI_SESSION_SPAWN_PEER_NOTICE: "on" };
		const host = fakeHost({ cwd, env: onEnv, pid: selfPid, entries: () => entries, now: () => Date.parse(joinedAt) });
		const watcher = createPeerWatcher(host);
		watcher.tick(); // 基线（空）

		// 写方点名 + 名册也出现同一个 pid。
		assert.equal(writePeerNotice({ targetPid: selfPid, pid: 4000, joinedAt }, { env: onEnv, now: Date.parse(joinedAt) }), true);
		entries = [{ pid: 4000, cwd, startedAt: joinedAt, sessionId: "sess-4" }];
		assert.equal(watcher.tick(), 1);
		assert.equal(watcher.tick(), 0);
		assert.equal(host.messages.length, 1);
		watcher.stop();

		// 开关关掉（off 与缺省）⇒ 一条都不发，也不写点名件。
		for (const env of [{ ...iso.env, PI_SESSION_SPAWN_PEER_NOTICE: "off" }, iso.env]) {
			const offHost = fakeHost({ cwd, env, pid: selfPid, entries: () => entries, now: () => Date.parse(joinedAt) });
			const offWatcher = createPeerWatcher(offHost);
			assert.equal(offWatcher.tick(), 0);
			assert.equal(offWatcher.tick(), 0);
			assert.equal(offHost.messages.length, 0);
			assert.equal(writePeerNotice({ targetPid: selfPid, pid: 4000, joinedAt }, { env, now: Date.parse(joinedAt) }), false);
			offWatcher.stop();
		}
	} finally {
		iso.cleanup();
	}
});

test("spawn 成功：给同 cwd 的先起会话落点名件（后来者的 pid + 时间），不给自己落", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	const procs = [orphanLiveProc(), orphanLiveProc()];
	try {
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		for (const proc of procs) writePresence(iso.env, { pid: proc.pid, cwd, sessionId: `peer-${proc.pid}` });
		const env = { ...iso.env, PI_HUB_URL: hub.url, PI_SPAWN_MAX_PEERS_PER_CWD: "5", PI_SESSION_SPAWN_PEER_NOTICE: "on" };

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
		for (const proc of procs) proc.kill();
		await hub.close();
		iso.cleanup();
	}
});

test("阴性控制：hub dedupe（没有新进程）与开关关掉都不落点名件", async () => {
	const iso = makeIsolation();
	const dedupeHub = await startFakeHub({ prompt: () => ({ status: 200, body: { dedupe: true } }), create: () => ({ status: 200, body: { id: "sess-dup", pid: 4242, dedupe: true } }) });
	const plainHub = await startFakeHub();
	const proc = orphanLiveProc();
	try {
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		writePresence(iso.env, { pid: proc.pid, cwd, sessionId: `peer-${proc.pid}` });

		const base = { ...iso.env, PI_SPAWN_MAX_PEERS_PER_CWD: "5", PI_SESSION_SPAWN_PEER_NOTICE: "on" };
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

		// 缺省（未设开关）同样不发通报：默认关，不再需要显式 off。
		const { PI_SESSION_SPAWN_PEER_NOTICE: _unused, ...unsetEnv } = base;
		const unset = await spawn(
			{ cwd, kickoff: longBrief("notice default off"), source: "cli" },
			{ env: { ...unsetEnv, PI_HUB_URL: plainHub.url } },
		);
		assert.equal(unset.ok, true);
		assert.equal(unset.peersNotified, undefined, "默认关：成功结果不带 peersNotified");
		assert.equal(consumePeerNotices(proc.pid, { env: base, now: Date.now() }).length, 0);
	} finally {
		proc.kill();
		await dedupeHub.close();
		await plainHub.close();
		iso.cleanup();
	}
});

test("判据自证：run 归档识别遇坏必红、后代理链读不到 /proc 时按平级处理（不猜）", () => {
	// 阳性：真的 run 归档路径（两种形状）必须判成「不是平级会话」
	assert.equal(isSubagentRunSessionFile("/p/subagent-artifacts/abc/run-0/session.jsonl"), true);
	assert.equal(isSubagentRunSessionFile("/p/sessions/x/abc/run-3/session.jsonl"), true);
	// 阴性：正常会话文件 / 空值 / 非字符串不许误判（误判 = 真人开的第二个会话被吞）
	assert.equal(isSubagentRunSessionFile("/p/sessions/--home--/2026-12-14T12-19-46.jsonl"), false);
	assert.equal(isSubagentRunSessionFile(""), false);
	assert.equal(isSubagentRunSessionFile(undefined), false);
	assert.equal(isSubagentRunSessionFile("/p/runs-not-a-run-dir/session.jsonl"), false);

	// 后代判据：不存在的 pid 读不到 /proc ⇒ false（宁可按平级处理，也不漏掉真人会话）
	assert.deepEqual(peerSessionPresence([{ pid: 9_999_999, cwd: "/x" }], { selfPid: process.pid }).length, 1);
	// 自己一律排除
	assert.deepEqual(peerSessionPresence([{ pid: process.pid, cwd: "/x" }], { selfPid: process.pid }).length, 0);
	// 坏条目（pid 非正整数）排除
	assert.deepEqual(peerSessionPresence([{ pid: 0 }, { pid: -1 }, { pid: 1.5 }, null], { selfPid: 1 }).length, 0);
});
