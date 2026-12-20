// Q3：taskboard pump opt-in 离线唤醒（默认关，PI_TASKBOARD_WAKE_OFFLINE=1）——
// 仅受管 session 目标 + allow 白名单 + GET /v1/sessions 预检（存在/非 live/非 inactive/handedOffTo 空/非子会话）
// + 主令牌 POST /v1/sessions {id,cwd} resume（无 boot/无 prompt）+ 冷却/退避/上限/审计事件。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { claimTask, completeTask, createTask, showTask } from "../src/core.mjs";
import { openDb } from "../src/db.mjs";
import { pumpOnce } from "../src/pump.mjs";
import { wakeOffline, wakeOfflineEnabled, WAKE_OFFLINE_ENV } from "../src/wake-offline.mjs";
import { tempBoard, writeAllow, writeFakeMailbox } from "./helpers.mjs";

const T0 = 1_700_000_000_000;
const MIN = 60_000;

function response(status, body) {
	const text = JSON.stringify(body);
	return { ok: status >= 200 && status < 300, status, text: async () => text };
}

/** 假 hub gateway：记录每次请求；GET /v1/sessions 返回当前 sessions；POST /v1/sessions 走 postHandler。 */
function makeHubFake({ sessions = [], detail = {}, postHandler, truncated = false } = {}) {
	const state = { sessions: sessions.map((row) => ({ ...row })), detail: { ...detail }, truncated };
	const calls = [];
	const fetchImpl = async (url, init = {}) => {
		const method = String(init.method ?? "GET").toUpperCase();
		const headers = init.headers ?? {};
		const body = init.body ? JSON.parse(String(init.body)) : undefined;
		calls.push({ url, method, headers, body });
		if (method === "GET" && url.includes("/v1/sessions/")) {
			const id = decodeURIComponent(url.split("/v1/sessions/")[1].split("?")[0]);
			const entry = state.detail[id];
			if (!entry) return response(404, { error: { code: "unknown_session", message: "unknown session" } });
			return response(entry.status ?? 200, entry.body);
		}
		if (method === "GET" && url.includes("/v1/sessions")) {
			return response(200, { sessions: state.sessions, total: state.sessions.length, truncated: state.truncated === true });
		}
		if (method === "POST" && url.endsWith("/v1/sessions")) {
			if (typeof postHandler === "function") return postHandler(body, calls);
			return response(201, { session: { id: body.id }, boot: false });
		}
		return response(404, { error: { code: "not_found", message: "not found" } });
	};
	return {
		fetchImpl,
		calls,
		posts: () => calls.filter((call) => call.method === "POST"),
		gets: () => calls.filter((call) => call.method === "GET"),
		setSessions: (next) => {
			state.sessions = next.map((row) => ({ ...row }));
		},
		setTruncated: (next) => {
			state.truncated = next === true;
		},
	};
}

/** 温度隔离的工作区：temp state/agent/mailbox + 主令牌文件 + allow + opt-in。 */
function setupBoard(t, { allow = true, token = "primary-token", narrow = "narrow-token", optIn = "1" } = {}) {
	const g = tempBoard("tb-wake-");
	t.after(() => g.cleanup());
	g.env.PI_AUTO_AGENT_STATE = path.join(g.dir, "auto");
	fs.mkdirSync(g.env.PI_AUTO_AGENT_STATE, { recursive: true });
	const hubDir = path.join(g.dir, "hub-config");
	fs.mkdirSync(hubDir, { recursive: true });
	if (token) fs.writeFileSync(path.join(hubDir, "token"), `${token}\n`, { mode: 0o600 });
	g.env.PI_HUB_URL = "http://127.0.0.1:6768";
	g.env.PI_HUB_CONFIG_DIR = hubDir;
	// 窄令牌故意设成与主令牌不同的值：实现必须用主令牌。
	g.env.PI_HUB_TOKEN = narrow;
	if (optIn === null) delete g.env[WAKE_OFFLINE_ENV];
	else g.env[WAKE_OFFLINE_ENV] = optIn;
	writeAllow(g.env, g.cwd, allow);
	return g;
}

/** 创建任务并以离线队列通知目标（写 pending + mailbox waiting source="mailbox"）。 */
function seedOfflineNotify(g, sessionId) {
	const mb = writeFakeMailbox(g, { offline: true });
	const task = createTask({ title: "wake offline", cwd: g.cwd, notifySession: sessionId }, { env: g.env, now: T0 }).task;
	const claimed = claimTask({ id: task.id, ttl: "10m" }, { env: g.env, now: T0 + 1000 });
	assert.equal(claimed.ok, true);
	const done = completeTask(task.id, claimed.token, { summary: "ok" }, { env: g.env, now: T0 + 2000 });
	assert.equal(done.ok, true);
	return { task, mb };
}

function wakeEvents(taskId, env, name) {
	const events = showTask(taskId, { env }).events.filter((e) => e.event === name);
	return events;
}

test("Q3 正控：opt-in 开 + 离线 pending 目标 ⇒ GET 预检 + 主令牌 POST /v1/sessions {id,cwd} 一次（无 boot/prompt）+ 审计事件；已 live 后停", async (t) => {
	const g = setupBoard(t);
	const { task } = seedOfflineNotify(g, "sess-off");
	const hub = makeHubFake({ sessions: [{ id: "sess-off", cwd: g.cwd, live: false, inactive: false, lineage: {} }] });

	const r1 = pumpOnce({ env: g.env, now: T0 + 3000, wakeFetchImpl: hub.fetchImpl });
	assert.equal(r1.ok, true);
	const wake1 = await r1.wake;
	assert.equal(wake1.enabled, true);
	assert.equal(wake1.attempted, 1);
	assert.equal(wake1.resumed, 1);

	assert.equal(hub.gets().length, 1, "preflight GET /v1/sessions once");
	assert.match(hub.gets()[0].url, /\/v1\/sessions\?limit=1000$/);
	assert.equal(hub.posts().length, 1);
	const post = hub.posts()[0];
	assert.match(post.url, /\/v1\/sessions$/);
	assert.deepEqual(post.body, { id: "sess-off", cwd: g.cwd });
	assert.equal("boot" in post.body, false, "resume must not carry boot");
	assert.equal("prompt" in post.body, false, "resume must not inject prompt");
	assert.equal(post.headers.authorization, "Bearer primary-token", "must use primary token, not PI_HUB_TOKEN narrow token");

	const resumed = wakeEvents(task.id, g.env, "pump.wake_resumed");
	assert.equal(resumed.length, 1);
	assert.equal(resumed[0].detail.sessionId, "sess-off");
	assert.equal(resumed[0].detail.boot, false);

	// 目标已 live：下一拍（过冷却）只做预检，不重复 POST。
	hub.setSessions([{ id: "sess-off", cwd: g.cwd, live: true, inactive: false, lineage: {} }]);
	const r2 = pumpOnce({ env: g.env, now: T0 + 3000 + 5 * MIN, wakeFetchImpl: hub.fetchImpl });
	const wake2 = await r2.wake;
	assert.equal(wake2.attempted, 0);
	assert.equal(hub.posts().length, 1, "already-live target must not be POSTed again");
	const rejectedLive = wakeEvents(task.id, g.env, "pump.wake_rejected").filter((e) => e.detail?.reason === "already-live");
	assert.equal(rejectedLive.length, 1);
});

test("Q3 阴控：opt-in 关（默认）⇒ 0 网络调用，wakeOffline 直接调用也短路", async (t) => {
	const g = setupBoard(t, { optIn: null });
	const { task } = seedOfflineNotify(g, "sess-off");
	const hub = makeHubFake({ sessions: [{ id: "sess-off", cwd: g.cwd, live: false, inactive: false }] });
	assert.equal(wakeOfflineEnabled(g.env), false);

	const r = pumpOnce({ env: g.env, now: T0 + 3000, wakeFetchImpl: hub.fetchImpl });
	assert.equal(r.wake, undefined, "no wake promise when opt-in is off");
	assert.equal(hub.calls.length, 0, "opt-in off must issue zero hub calls");

	const db = openDb({ env: g.env });
	try {
		const summary = await wakeOffline(db, { env: g.env, now: T0 + 3000 }, { fetchImpl: hub.fetchImpl, allowed: () => true });
		assert.equal(summary.enabled, false);
		assert.equal(summary.attempted, 0);
	} finally {
		db.close();
	}
	assert.equal(hub.calls.length, 0);
	assert.equal(wakeEvents(task.id, g.env, "pump.wake_resumed").length, 0);
});

test("Q3 阴控：inactive:true / handedOffTo 非空 / 未知 / 子会话 / 白名单外 全部硬拒不 POST", async (t) => {
	const cases = [
		{
			name: "inactive",
			hub: () => makeHubFake({ sessions: [{ id: "sess-off", cwd: null, live: false, inactive: true }] }),
			reason: "inactive",
		},
		{
			name: "handedOffTo",
			hub: () => makeHubFake({ sessions: [{ id: "sess-off", live: false, inactive: false, handedOffTo: "sess-next" }] }),
			reason: "handed-off",
		},
		{
			name: "handedOffTo-lineage",
			hub: () => makeHubFake({ sessions: [{ id: "sess-off", live: false, inactive: false, lineage: { handedOffTo: "sess-next" } }] }),
			reason: "handed-off",
		},
		{
			name: "unknown",
			hub: () => makeHubFake({ sessions: [], detail: {} }),
			reason: "unknown",
		},
		{
			name: "child-session",
			hub: () =>
				makeHubFake({
					sessions: [],
					detail: { "sess-off": { status: 200, body: { session: null, index: { id: "sess-off" }, live: false, readOnly: true } } },
				}),
			reason: "child-session",
		},
		{
			name: "non-whitelist",
			allow: false,
			hub: () => makeHubFake({ sessions: [{ id: "sess-off", live: false, inactive: false }] }),
			reason: "cwd_not_allowed",
			expectNoNetwork: true,
		},
	];
	for (const c of cases) {
		await t.test(`reject ${c.name} ⇒ ${c.reason}`, async (st) => {
			const g = setupBoard(st, { allow: c.allow !== false });
			const { task } = seedOfflineNotify(g, "sess-off");
			const hub = c.hub();
			// 会话行的 cwd 不是必检项；用 allow 白名单里的 g.cwd 作为任务 cwd。
			const r = pumpOnce({ env: g.env, now: T0 + 3000, wakeFetchImpl: hub.fetchImpl });
			const wake = await r.wake;
			assert.equal(wake.attempted, 0);
			assert.equal(wake.resumed, 0);
			assert.equal(hub.posts().length, 0, "must never POST for a hard-rejected target");
			if (c.expectNoNetwork) assert.equal(hub.calls.length, 0, "allow rejection happens before any hub call");
			const rejected = wakeEvents(task.id, g.env, "pump.wake_rejected").filter((e) => e.detail?.reason === c.reason);
			assert.equal(rejected.length, 1, `audit event reason=${c.reason}`);
			assert.equal(rejected[0].detail.sessionId, "sess-off");
		});
	}
});

test("Q3 正控/阴控：429 退避尊重 retryAfterMs + 每会话冷却 + 重试上限后停", async (t) => {
	const g = setupBoard(t);
	g.env.PI_TASKBOARD_WAKE_COOLDOWN_MS = "1000";
	const { task } = seedOfflineNotify(g, "sess-off");
	const hub = makeHubFake({
		sessions: [{ id: "sess-off", cwd: g.cwd, live: false, inactive: false }],
		postHandler: () => response(429, { error: { code: "too_many_live", message: "too many live" }, retryAfterMs: 120_000 }),
	});
	const tick = async (now) => {
		const r = pumpOnce({ env: g.env, now, wakeFetchImpl: hub.fetchImpl });
		return r.wake;
	};
	// 第 1 次：429，记 deferred + retryAfterMs=120000
	const w1 = await tick(T0 + 3000);
	assert.equal(w1.deferred, 1);
	assert.equal(hub.posts().length, 1);
	// 第 2 拍在 retryAfterMs（120s）内（虽已过 1s 冷却）⇒ 退避跳过，不 POST
	const w2 = await tick(T0 + 3000 + 30_000);
	assert.equal(w2.attempted, 0);
	assert.equal(hub.posts().length, 1, "retryAfterMs must delay next attempt");
	// 过退避后第 2 次、第 3 次尝试
	const w3 = await tick(T0 + 3000 + 120_001);
	assert.equal(w3.deferred, 1);
	assert.equal(hub.posts().length, 2);
	const w4 = await tick(T0 + 3000 + 120_001 + 120_001);
	assert.equal(w4.deferred, 1);
	assert.equal(hub.posts().length, 3);
	// 达到重试上限（默认 3 次失败）后：即使过了退避与小时窗口也不再尝试
	const w5 = await tick(T0 + 3000 + 3 * 3_600_000);
	assert.equal(w5.attempted, 0);
	assert.equal(hub.posts().length, 3, "retry cap stops further wake attempts");
	const rejected = wakeEvents(task.id, g.env, "pump.wake_rejected").filter((e) => e.detail?.reason === "retry-cap");
	assert.equal(rejected.length, 1);
	assert.equal(wakeEvents(task.id, g.env, "pump.wake_deferred").length, 3);
});

test("Q3 正控：409 无 retryAfterMs 走默认退避 / 冷却；冷却内不重复 POST", async (t) => {
	const g = setupBoard(t);
	g.env.PI_TASKBOARD_WAKE_COOLDOWN_MS = "1000";
	g.env.PI_TASKBOARD_WAKE_BACKOFF_MS = "60000";
	seedOfflineNotify(g, "sess-off");
	const hub = makeHubFake({
		sessions: [{ id: "sess-off", cwd: g.cwd, live: false, inactive: false }],
		postHandler: () => response(409, { error: { code: "session_locked", message: "busy" } }),
	});
	const w1 = await pumpOnce({ env: g.env, now: T0 + 3000, wakeFetchImpl: hub.fetchImpl }).wake;
	assert.equal(w1.deferred, 1);
	assert.equal(hub.posts().length, 1);
	// 冷却 1s 内：跳过
	const w2 = await pumpOnce({ env: g.env, now: T0 + 3000 + 500, wakeFetchImpl: hub.fetchImpl }).wake;
	assert.equal(w2.attempted, 0);
	// 冷却后但默认退避 60s 内：仍跳过
	const w3 = await pumpOnce({ env: g.env, now: T0 + 3000 + 30_000, wakeFetchImpl: hub.fetchImpl }).wake;
	assert.equal(w3.attempted, 0);
	assert.equal(hub.posts().length, 1);
	// 超过默认退避：允许第二次尝试
	const w4 = await pumpOnce({ env: g.env, now: T0 + 3000 + 60_001, wakeFetchImpl: hub.fetchImpl }).wake;
	assert.equal(w4.deferred, 1);
	assert.equal(hub.posts().length, 2);
});

test("Q3 正控：每小时上限（countSpawnsThisHour spawn 预算 + 唤醒次数上限）与主令牌缺失硬拒", async (t) => {
	await t.test("spawn-hour-cap via countSpawnsThisHour", async (st) => {
		const g = setupBoard(st);
		g.env.PI_SPAWN_MAX_PER_HOUR = "1";
		const now = T0 + 3000;
		const spawnDir = path.join(g.env.PI_CODING_AGENT_DIR, "state", "session-spawn", "spawns");
		fs.mkdirSync(spawnDir, { recursive: true });
		fs.writeFileSync(path.join(spawnDir, "one.json"), JSON.stringify({ at: now - 1000, reused: false }));
		const { task } = seedOfflineNotify(g, "sess-off");
		const hub = makeHubFake({ sessions: [{ id: "sess-off", live: false, inactive: false }] });
		const wake = await pumpOnce({ env: g.env, now, wakeFetchImpl: hub.fetchImpl }).wake;
		assert.equal(wake.attempted, 0);
		assert.equal(hub.posts().length, 0);
		assert.equal(hub.calls.length, 0, "spawn budget exhausted before hub calls");
		const rejected = wakeEvents(task.id, g.env, "pump.wake_rejected").filter((e) => e.detail?.reason === "spawn-hour-cap");
		assert.equal(rejected.length, 1);
	});

	await t.test("wake hourly cap", async (st) => {
		const g = setupBoard(st);
		g.env.PI_TASKBOARD_WAKE_COOLDOWN_MS = "1000";
		g.env.PI_TASKBOARD_WAKE_MAX_PER_HOUR = "1";
		const { task } = seedOfflineNotify(g, "sess-off");
		const hub = makeHubFake({
			sessions: [{ id: "sess-off", cwd: g.cwd, live: false, inactive: false }],
			postHandler: () => response(429, { error: { code: "too_many_live", message: "busy" }, retryAfterMs: 1000 }),
		});
		const w1 = await pumpOnce({ env: g.env, now: T0 + 3000, wakeFetchImpl: hub.fetchImpl }).wake;
		assert.equal(w1.deferred, 1);
		const w2 = await pumpOnce({ env: g.env, now: T0 + 3000 + 60_000, wakeFetchImpl: hub.fetchImpl }).wake;
		assert.equal(w2.attempted, 0);
		assert.equal(hub.posts().length, 1);
		const rejected = wakeEvents(task.id, g.env, "pump.wake_rejected").filter((e) => e.detail?.reason === "hourly-cap");
		assert.equal(rejected.length, 1);
	});

	await t.test("missing primary token never falls back to narrow PI_HUB_TOKEN", async (st) => {
		const g = setupBoard(st, { token: "" });
		const { task } = seedOfflineNotify(g, "sess-off");
		const hub = makeHubFake({ sessions: [{ id: "sess-off", live: false, inactive: false }] });
		const wake = await pumpOnce({ env: g.env, now: T0 + 3000, wakeFetchImpl: hub.fetchImpl }).wake;
		assert.equal(wake.attempted, 0);
		assert.equal(hub.calls.length, 0, "no primary token ⇒ no hub calls at all (narrow token ignored)");
		const rejected = wakeEvents(task.id, g.env, "pump.wake_rejected").filter((e) => e.detail?.reason === "no-primary-token");
		assert.equal(rejected.length, 1);
	});
});

test("Q3 正控：waiter 清理后不再作为候选（普通 mailbox waiting 不属于 taskboard 受管目标也不唤醒）", async (t) => {
	const g = setupBoard(t);
	// 受管目标之外的会话（仅 mailbox waiting，无 taskboard 任务/通知记录）⇒ 不唤醒。
	const { writeWaitingForSession } = await import("../../pi-auto-core/index.mjs");
	writeWaitingForSession("sess-unmanaged", { source: "mailbox", ref: "msg-x", since: new Date(T0).toISOString(), deadline: new Date(T0 + 7 * 24 * 3600_000).toISOString() }, { env: g.env });
	const hub = makeHubFake({
		sessions: [
			{ id: "sess-unmanaged", cwd: g.cwd, live: false, inactive: false },
			{ id: "sess-off", cwd: g.cwd, live: false, inactive: false },
		],
	});
	const wake0 = await pumpOnce({ env: g.env, now: T0 + 3000, wakeFetchImpl: hub.fetchImpl }).wake;
	assert.equal(wake0.candidates, 0);
	assert.equal(hub.calls.length, 0, "ordinary mailbox session must not be woken");

	// 受管目标（task_notify.session + mailbox waiting）⇒ 唤醒一次。
	seedOfflineNotify(g, "sess-off");
	const wake1 = await pumpOnce({ env: g.env, now: T0 + 3000 + 2 * MIN, wakeFetchImpl: hub.fetchImpl }).wake;
	assert.equal(wake1.resumed, 1);
	assert.equal(hub.posts().length, 1);
	assert.deepEqual(hub.posts()[0].body, { id: "sess-off", cwd: g.cwd });
});

test("Q3 正控/阴控：hub 行 cwd 为真源，与 taskboard DB cwd 不一致硬拒 cwd_mismatch（0 POST）", async (t) => {
	await t.test("positive: hub row cwd == DB cwd ⇒ POST body 用 hub 行 cwd", async (st) => {
		const g = setupBoard(st);
		seedOfflineNotify(g, "sess-off");
		const hub = makeHubFake({ sessions: [{ id: "sess-off", cwd: g.cwd, live: false, inactive: false }] });
		const wake = await pumpOnce({ env: g.env, now: T0 + 3000, wakeFetchImpl: hub.fetchImpl }).wake;
		assert.equal(wake.resumed, 1);
		assert.equal(hub.posts().length, 1);
		assert.deepEqual(hub.posts()[0].body, { id: "sess-off", cwd: g.cwd });
	});

	await t.test("negative: hub row cwd differs ⇒ cwd_mismatch，0 POST", async (st) => {
		const g = setupBoard(st);
		const other = path.join(g.dir, "other-project");
		fs.mkdirSync(other, { recursive: true });
		const { task } = seedOfflineNotify(g, "sess-off");
		const hub = makeHubFake({ sessions: [{ id: "sess-off", cwd: other, live: false, inactive: false }] });
		const wake = await pumpOnce({ env: g.env, now: T0 + 3000, wakeFetchImpl: hub.fetchImpl }).wake;
		assert.equal(wake.attempted, 0);
		assert.equal(wake.resumed, 0);
		assert.equal(hub.posts().length, 0, "cwd mismatch must never POST");
		const rejected = wakeEvents(task.id, g.env, "pump.wake_rejected").filter((e) => e.detail?.reason === "cwd_mismatch");
		assert.equal(rejected.length, 1);
		assert.equal(rejected[0].detail.hubCwd, other);
	});

	await t.test("negative: hub row missing cwd ⇒ cwd_mismatch，0 POST", async (st) => {
		const g = setupBoard(st);
		const { task } = seedOfflineNotify(g, "sess-off");
		const hub = makeHubFake({ sessions: [{ id: "sess-off", live: false, inactive: false }] });
		const wake = await pumpOnce({ env: g.env, now: T0 + 3000, wakeFetchImpl: hub.fetchImpl }).wake;
		assert.equal(wake.attempted, 0);
		assert.equal(hub.posts().length, 0);
		const rejected = wakeEvents(task.id, g.env, "pump.wake_rejected").filter((e) => e.detail?.reason === "cwd_mismatch");
		assert.equal(rejected.length, 1);
	});
});

test("Q3 正控/阴控：no-drain-progress 同一 refs 连续 resume 2 次后停，refs 变化后恢复", async (t) => {
	const g = setupBoard(t);
	g.env.PI_TASKBOARD_WAKE_COOLDOWN_MS = "1000";
	const { task } = seedOfflineNotify(g, "sess-off");
	const hub = makeHubFake({ sessions: [{ id: "sess-off", cwd: g.cwd, live: false, inactive: false }] });
	const tick = (now) => pumpOnce({ env: g.env, now, wakeFetchImpl: hub.fetchImpl }).wake;

	const w1 = await tick(T0 + 3000);
	assert.equal(w1.resumed, 1);
	assert.equal(hub.posts().length, 1);
	const w2 = await tick(T0 + 3000 + 2000);
	assert.equal(w2.resumed, 1);
	assert.equal(hub.posts().length, 2);
	// 连续 2 次同 refs resume 且 refs 未变 ⇒ 第 3 拍起硬拒 no-drain-progress，不再 POST。
	const w3 = await tick(T0 + 3000 + 4000);
	assert.equal(w3.attempted, 0);
	assert.equal(w3.resumed, 0);
	assert.equal(hub.posts().length, 2, "no-drain-progress must stop further POST");
	const rejected = wakeEvents(task.id, g.env, "pump.wake_rejected").filter((e) => e.detail?.reason === "no-drain-progress");
	assert.equal(rejected.length, 1);
	assert.equal(rejected[0].detail.staleResumes, 2);
	assert.match(rejected[0].detail.refsHash, /^[0-9a-f]{16}$/);
	const resumed = wakeEvents(task.id, g.env, "pump.wake_resumed");
	assert.equal(resumed.length, 2);
	assert.equal(resumed[0].detail.refsHash, rejected[0].detail.refsHash);

	// refs 变化（有新消息）⇒ 指纹变化 ⇒ 清零恢复，可再次 resume。
	const { writeWaitingForSession } = await import("../../pi-auto-core/index.mjs");
	writeWaitingForSession(
		"sess-off",
		{ source: "mailbox", ref: "msg-second", since: new Date(T0 + 5000).toISOString(), deadline: new Date(T0 + 7 * 24 * 3600_000).toISOString() },
		{ env: g.env },
	);
	const w4 = await tick(T0 + 3000 + 6000);
	assert.equal(w4.resumed, 1);
	assert.equal(hub.posts().length, 3);
});

test("Q3 阴控/正控：列表 truncated 时不翻页，非 readOnly 详情（窗口外会话）不得误 POST", async (t) => {
	await t.test("negative: truncated list + detail 200 non-readOnly ⇒ unknown 硬拒（0 POST）", async (st) => {
		const g = setupBoard(st);
		const { task } = seedOfflineNotify(g, "sess-off");
		const hub = makeHubFake({
			sessions: [{ id: "sess-other", cwd: g.cwd, live: false, inactive: false }],
			truncated: true,
			detail: { "sess-off": { status: 200, body: { session: { id: "sess-off", cwd: g.cwd }, live: false, readOnly: false } } },
		});
		const wake = await pumpOnce({ env: g.env, now: T0 + 3000, wakeFetchImpl: hub.fetchImpl }).wake;
		assert.equal(wake.attempted, 0);
		assert.equal(hub.posts().length, 0, "truncated list must not lead to POST for window-excluded session");
		assert.equal(hub.gets().filter((c) => c.url.includes("/v1/sessions/")).length, 1, "single detail probe only, no pagination");
		const rejected = wakeEvents(task.id, g.env, "pump.wake_rejected").filter((e) => e.detail?.reason === "unknown");
		assert.equal(rejected.length, 1);
		assert.equal(rejected[0].detail.truncated, true);
	});

	await t.test("positive: truncated list 但命中目标行 ⇒ 正常预检并 POST", async (st) => {
		const g = setupBoard(st);
		seedOfflineNotify(g, "sess-off");
		const hub = makeHubFake({
			sessions: [
				{ id: "sess-other", cwd: g.cwd, live: false, inactive: false },
				{ id: "sess-off", cwd: g.cwd, live: false, inactive: false },
			],
			truncated: true,
		});
		const wake = await pumpOnce({ env: g.env, now: T0 + 3000, wakeFetchImpl: hub.fetchImpl }).wake;
		assert.equal(wake.resumed, 1);
		assert.equal(hub.posts().length, 1);
	});
});

test("CLI: pump --once await wake 汇总并写入 --json/文本输出（opt-in 关时不带 wake）", async (t) => {
	const { main } = await import("../src/cli.mjs");
	await t.test("opt-in 开 ⇒ JSON 含 wake 汇总（非 Promise）且文本含 wake 行", async (st) => {
		const g = setupBoard(st);
		seedOfflineNotify(g, "sess-off");
		const hub = makeHubFake({ sessions: [{ id: "sess-off", cwd: g.cwd, live: false, inactive: false }] });
		const originalFetch = globalThis.fetch;
		globalThis.fetch = hub.fetchImpl;
		st.after(() => {
			globalThis.fetch = originalFetch;
		});
		const json = await main(["pump", "--once", "--json"], { env: g.env, now: T0 + 3000 });
		assert.equal(json.code, 0);
		const parsed = JSON.parse(json.stdout.trim());
		assert.equal(parsed.ok, true);
		assert.equal(typeof parsed.wake, "object", "wake summary must be serialized (not dropped)");
		assert.equal(parsed.wake.resumed, 1);
		assert.equal(parsed.wake.attempted, 1);

		const text = await main(["pump", "--once"], { env: { ...g.env, PI_TASKBOARD_WAKE_COOLDOWN_MS: "1000" }, now: T0 + 3000 + 60_000 });
		assert.equal(text.code, 0);
		assert.match(text.stdout, /wake candidates=/);
	});

	await t.test("opt-in 关 ⇒ JSON 无 wake 字段", async (st) => {
		const g = setupBoard(st, { optIn: null });
		seedOfflineNotify(g, "sess-off");
		const json = await main(["pump", "--once", "--json"], { env: g.env, now: T0 + 3000 });
		assert.equal(json.code, 0);
		const parsed = JSON.parse(json.stdout.trim());
		assert.equal(parsed.ok, true);
		assert.equal("wake" in parsed, false, "opt-in off must not expose wake field");
	});
});
