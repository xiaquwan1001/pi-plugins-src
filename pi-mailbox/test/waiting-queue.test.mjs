// keepalive-align-r2 P-3（Q6）：离线排队的 waiting 联动。
//
// 口径（DECISIONS-R2 Q6）：`--queue-if-offline` 成功落 pending 后写 by-session waiting
// `{source:"mailbox", ref:<message id>, since, deadline:queuedAt+7d}`（目标离线也写得进）；
// `drainPendingForSession` 认领成功（/命中台账被重复丢弃）后按 ref 撤；认领失败不撤；
// pending 7 天 GC 同步清**已失效**的 waiting（仍有效的 waiting 不误清）；同 id 幂等覆盖单文件。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { writeWaitingForSession } from "pi-auto-core/contract";

import { collectPendingGarbage, drainPendingForSession } from "../src/delivery/pending.ts";

const BIN = new URL("../bin/mailbox-send", import.meta.url).pathname;
const SEVEN_DAYS_MS = 7 * 86_400_000;

function tempEnv(prefix = "pi-mailbox-waiting-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	const auto = path.join(dir, "auto");
	const env = { ...process.env, HOME: dir, PI_MAILBOX_DIR: path.join(dir, "mailbox"), PI_AUTO_AGENT_STATE: auto };
	delete env.PI_AUTO_MAILBOX_DIR;
	delete env.PI_WECHAT_MAILBOX;
	return { dir, env, root: env.PI_MAILBOX_DIR, auto, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function send(env, args) {
	return spawnSync(process.execPath, [BIN, ...args], { env, encoding: "utf8", timeout: 15_000 });
}

/** 进程内调 drain/GC 时的环境：waiting 根（autoRoot）与信箱根都指到临时目录（不碰生产状态）。 */
async function withProcessEnv(g, fn) {
	const saved = { PI_MAILBOX_DIR: process.env.PI_MAILBOX_DIR, PI_AUTO_AGENT_STATE: process.env.PI_AUTO_AGENT_STATE };
	process.env.PI_MAILBOX_DIR = g.root;
	process.env.PI_AUTO_AGENT_STATE = g.auto;
	try {
		return await fn();
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

const waitingFile = (auto, sid) => path.join(auto, "waiting", "by-session", `${sid}.json`);

/** 读 by-session 等待箱信封（不存在/坏件 ⇒ null）。 */
function readWaitingEnvelope(auto, sid) {
	try {
		return JSON.parse(fs.readFileSync(waitingFile(auto, sid), "utf8"));
	} catch {
		return null;
	}
}

/** 信封里的条目（按 ref 索引）。 */
function entriesByRef(auto, sid) {
	const env = readWaitingEnvelope(auto, sid);
	return new Map((env?.entries ?? []).map((entry) => [entry.ref, entry]));
}

test("--queue-if-offline 排队成功 ⇒ 写 by-session waiting（目标离线也可写）；同 id 重排幂等覆盖单文件", () => {
	const g = tempEnv();
	try {
		// 目标完全离线：没有任何名册/presence。
		const r = send(g.env, ["--session-id", "sid-q", "--from", "taskboard", "--id", "msg-1", "--queue-if-offline", "hello offline"]);
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /queued id=msg-1 session=sid-q/);

		const pendingFile = path.join(g.root, "pending", "sid-q", "msg-1.json");
		assert.equal(fs.existsSync(pendingFile), true, "pending 件照落（离线队列本体不变）");
		const payload = JSON.parse(fs.readFileSync(pendingFile, "utf8"));

		const env = readWaitingEnvelope(g.auto, "sid-q");
		assert.ok(env, `waiting by-session 文件必须落盘：${waitingFile(g.auto, "sid-q")}`);
		assert.equal(env.contractVersion, 3);
		assert.equal(env.sessionId, "sid-q");
		assert.equal(env.entries.length, 1);
		const entry = env.entries[0];
		assert.equal(entry.source, "mailbox", "Q6 词表：写方只能产出 mailbox|taskboard");
		assert.equal(entry.ref, "msg-1", "ref = message id");
		assert.equal(entry.since, payload.ts, "since = queuedAt（与 pending 件同一时刻）");
		assert.equal(Date.parse(entry.deadline) - Date.parse(payload.ts), SEVEN_DAYS_MS, "deadline = queuedAt + 7d（pending GC 窗口）");

		// 目标离线 ⇒ 不投影在线 pid 信封（只有 by-session）。
		assert.deepEqual(fs.readdirSync(path.join(g.auto, "waiting")), ["by-session"]);

		// 同 id 重排：pending 单文件 + waiting 同一条目（幂等覆盖），不新增条目。
		const again = send(g.env, ["--session-id", "sid-q", "--from", "taskboard", "--id", "msg-1", "--queue-if-offline", "hello offline v2"]);
		assert.equal(again.status, 0, again.stderr);
		assert.deepEqual(fs.readdirSync(path.join(g.root, "pending", "sid-q")), ["msg-1.json"]);
		assert.deepEqual(fs.readdirSync(path.join(g.auto, "waiting", "by-session")), ["sid-q.json"], "同一 session 只有一个信封文件");
		const afterDup = readWaitingEnvelope(g.auto, "sid-q");
		assert.equal(afterDup.entries.length, 1, "同 (source,ref) 幂等覆盖，不是追加");
		assert.equal(afterDup.entries[0].ref, "msg-1");
		assert.ok(Date.parse(afterDup.entries[0].deadline) >= Date.parse(entry.deadline), "重排刷新 deadline");

		// 另一条 id：同文件里第二个条目（不是第二个文件）。
		send(g.env, ["--session-id", "sid-q", "--from", "taskboard", "--id", "msg-2", "--queue-if-offline", "second"]);
		assert.deepEqual(fs.readdirSync(path.join(g.auto, "waiting", "by-session")), ["sid-q.json"]);
		assert.deepEqual([...entriesByRef(g.auto, "sid-q").keys()].sort(), ["msg-1", "msg-2"]);
	} finally {
		g.cleanup();
	}
});

test("阴控：排队失败不写 waiting（pending 写不进去 ⇒ exit 4 且 waiting 文件不存在）", () => {
	const g = tempEnv();
	try {
		// pending/<sid> 被一个普通文件占住 ⇒ mkdirSync 失败 ⇒ queueOffline 走失败分支。
		const pendingRoot = path.join(g.root, "pending");
		fs.mkdirSync(pendingRoot, { recursive: true });
		fs.writeFileSync(path.join(pendingRoot, "sid-fail"), "not a dir");

		const r = send(g.env, ["--session-id", "sid-fail", "--id", "msg-fail", "--queue-if-offline", "will fail"]);
		assert.equal(r.status, 4, `排队失败必须 exit 4（实际 ${r.status}）；stdout=${r.stdout} stderr=${r.stderr}`);
		assert.match(r.stderr, /离线排队写入失败/);
		assert.equal(fs.existsSync(waitingFile(g.auto, "sid-fail")), false, "排队失败就不许写 waiting（阴性控制：把 waiting 写挪到校验之前 ⇒ 必红）");
	} finally {
		g.cleanup();
	}
});

test("drainPendingForSession 认领成功 ⇒ 按 ref 撤 waiting；别的 ref 不动", async () => {
	const g = tempEnv();
	try {
		const sid = "sid-drain";
		const q = send(g.env, ["--session-id", sid, "--from", "taskboard", "--id", "msg-1", "--queue-if-offline", "hello"]);
		assert.equal(q.status, 0, q.stderr);
		// 同会话另有一条他人写的 mailbox waiting 条目（不该被这次认领带走）。
		await withProcessEnv(g, async () => {
			assert.equal(
				writeWaitingForSession(sid, { source: "mailbox", ref: "other-ref", deadline: new Date(Date.now() + 3_600_000).toISOString() }),
				true,
			);
			const inboxDir = path.join(g.root, "inbox", "4242");
			const moved = drainPendingForSession({ sessionId: sid, inboxDir, root: g.root });
			assert.equal(moved, 1);
			assert.equal(fs.readdirSync(inboxDir).filter((f) => f.endsWith(".json")).length, 1);
			assert.deepEqual(fs.readdirSync(path.join(g.root, "pending", sid)), [], "认领成功后 pending 清空");
			assert.deepEqual([...entriesByRef(g.auto, sid).keys()], ["other-ref"], "被认领那个 ref 的 waiting 撤掉，别的 ref 留着");
		});
	} finally {
		g.cleanup();
	}
});

test("阴控：认领失败不撤 waiting（收件箱写不进去 ⇒ 0 条认领且 waiting 原样；放开后同一条路径撤掉）", async () => {
	const g = tempEnv();
	try {
		const sid = "sid-fail-drain";
		const q = send(g.env, ["--session-id", sid, "--from", "taskboard", "--id", "msg-1", "--queue-if-offline", "hello"]);
		assert.equal(q.status, 0, q.stderr);
		const inboxDir = path.join(g.root, "inbox", "4343");
		fs.mkdirSync(inboxDir, { recursive: true });
		fs.chmodSync(inboxDir, 0o555); // 只读目录：rename/copy 都会失败
		try {
			await withProcessEnv(g, async () => {
				const moved = drainPendingForSession({ sessionId: sid, inboxDir, root: g.root });
				assert.equal(moved, 0, "认领失败（inbox 不可写）");
				assert.deepEqual(fs.readdirSync(path.join(g.root, "pending", sid)), ["msg-1.json"], "件还在 pending");
				assert.deepEqual([...entriesByRef(g.auto, sid).keys()], ["msg-1"], "认领失败不许撤 waiting（阴性控制：撤 waiting 提到 rename 之前 ⇒ 必红）");
			});
		} finally {
			fs.chmodSync(inboxDir, 0o755);
		}
		// 放开权限后同一条路径：认领成功才撤。
		await withProcessEnv(g, async () => {
			assert.equal(drainPendingForSession({ sessionId: sid, inboxDir, root: g.root }), 1);
			assert.deepEqual([...entriesByRef(g.auto, sid).keys()], []);
		});
	} finally {
		g.cleanup();
	}
});

test("GC 7 天清 pending 同步清已失效 waiting；不误清未过期 waiting / 未过期 pending", async () => {
	const g = tempEnv();
	try {
		const sid = "sid-gc";
		const pendingDir = path.join(g.root, "pending", sid);
		fs.mkdirSync(pendingDir, { recursive: true });
		const now = Date.now();
		const eightDaysAgo = new Date(now - 8 * 86_400_000);
		const seed = (name, id, mtime) => {
			const file = path.join(pendingDir, name);
			fs.writeFileSync(file, JSON.stringify({ id, text: "x", from: "t", ts: new Date(mtime).toISOString() }));
			fs.utimesSync(file, mtime / 1000, mtime / 1000);
			return file;
		};
		const expiredPending = seed("old-expired.json", "old-expired", eightDaysAgo.getTime());
		const refreshedPending = seed("old-refreshed.json", "old-refreshed", eightDaysAgo.getTime());
		const freshPending = seed("fresh.json", "fresh", now);

		await withProcessEnv(g, async () => {
			// ① 到期条目：pending 8 天 + deadline 也早过了（queuedAt+7d = 1 天前）⇒ 一起清。
			writeWaitingForSession(sid, {
				source: "mailbox",
				ref: "old-expired",
				since: new Date(eightDaysAgo.getTime()).toISOString(),
				deadline: new Date(eightDaysAgo.getTime() + SEVEN_DAYS_MS).toISOString(),
			});
			// ② 别人续过 deadline 的条目（仍有效）：pending 虽 8 天，waiting 不许清。
			writeWaitingForSession(sid, {
				source: "mailbox",
				ref: "old-refreshed",
				since: new Date(now - 60_000).toISOString(),
				deadline: new Date(now + 3_600_000).toISOString(),
			});
			// ③ 新鲜件（pending + waiting 都有效）：都不动。
			writeWaitingForSession(sid, {
				source: "mailbox",
				ref: "fresh",
				since: new Date(now).toISOString(),
				deadline: new Date(now + SEVEN_DAYS_MS).toISOString(),
			});

			const result = collectPendingGarbage(g.root, now);
			assert.equal(result.removedFiles, 2, "两份 8 天的 pending 被清");
			assert.equal(fs.existsSync(expiredPending), false);
			assert.equal(fs.existsSync(refreshedPending), false);
			assert.equal(fs.existsSync(freshPending), true, "7 天内 pending 保留");

			const refs = [...entriesByRef(g.auto, sid).keys()].sort();
			assert.deepEqual(refs, ["fresh", "old-refreshed"], "GC 清掉的是已失效那条；续过期的 / 新鲜的一条不误清");
		});
	} finally {
		g.cleanup();
	}
});

test("drain 命中 delivered-ids 台账：重复件被丢弃且撤 waiting（不双投、不留死等待条目）", async () => {
	const g = tempEnv();
	try {
		const sid = "sid-dup";
		const q = send(g.env, ["--session-id", sid, "--from", "taskboard", "--id", "msg-dup", "--queue-if-offline", "dup"]);
		assert.equal(q.status, 0, q.stderr);
		await withProcessEnv(g, async () => {
			// 台账：这个 id 24h 内已投过（drainInbox 投递成功时写的就是这个形状）。
			fs.mkdirSync(path.join(g.root, "state"), { recursive: true });
			fs.writeFileSync(
				path.join(g.root, "state", "delivered-ids.json"),
				JSON.stringify({ version: 1, ids: { "msg-dup": Date.now() } }),
			);
			const inboxDir = path.join(g.root, "inbox", "4444");
			const moved = drainPendingForSession({ sessionId: sid, inboxDir, root: g.root });
			assert.equal(moved, 0, "台账命中 ⇒ 不认领");
			assert.equal(fs.existsSync(path.join(inboxDir, "x")), false);
			assert.equal(fs.readdirSync(inboxDir).length, 0, "inbox 里没有件（不双投）");
			assert.deepEqual(fs.readdirSync(path.join(g.root, "pending", sid)), [], "重复件被扣下（原文件已删）");
			assert.deepEqual([...entriesByRef(g.auto, sid).keys()], [], "件已被消耗 ⇒ 对应 waiting 条目同步撤");
		});
	} finally {
		g.cleanup();
	}
});
