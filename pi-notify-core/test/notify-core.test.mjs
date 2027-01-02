// pi-notify-core：统一通知事件契约 / 策略决策 / mailbox-send 出口映射的单元测试。
import assert from "node:assert/strict";
import test from "node:test";

import {
	NOTIFY_ACTIONS,
	NOTIFY_CORE_API_VERSION,
	NOTIFY_REASONS,
	NOTIFY_STATUSES,
	buildMailboxSendArgs,
	buildNotificationAudit,
	buildReuseDeliveryArgs,
	buildReuseDeliveryEvent,
	dispatchCompletionNotification,
	dispatchMailboxNotification,
	normalizeNotificationEvent,
	notificationTag,
	parseMailboxQueuedReceipt,
	planNotification,
	planReuseDelivery,
	runMailboxSend,
	tagNotificationText,
} from "../index.mjs";

test("completion: 20 Unicode code points, one line, real worker only; steer and queue by recipient", () => {
	const input = {
		source: "pi-peer-agent", id: "peer-agent:done:w:p", target: { sessionId: "p" },
		goal: "\n " + "图".repeat(17) + "\t\n🚀好长", status: "failed", sessionId: "w",
	};
	const deps = { runFn: () => ({ status: 0 }) };
	const r = dispatchCompletionNotification(input, deps);
	assert.equal(r.text, `【pi:peer-agent】 goal“${"图".repeat(17)} 🚀好…” failed · pi --session w`);
	assert.ok(r.args.includes("--queue-if-offline"));
	assert.deepEqual(r.args.slice(0, 2), ["--session-id", "p"]);
	const task = dispatchCompletionNotification({ ...input, source: "taskboard", id: "taskboard:t-1:0:cancelled:v1",
		taskId: "t-1", goal: "a".repeat(20),
		sessionId: "w; echo x", status: "cancelled", target: { label: "lane:one" } }, deps);
	assert.equal(task.text, `【pi:taskboard】 goal“${"a".repeat(20)}” cancelled · taskboard show t-1`);
	assert.ok(!task.args.includes("--queue-if-offline"));
	const local = dispatchCompletionNotification({ ...input, source: "taskboard", id: "taskboard:t:1:failed:v2" }, deps);
	for (const callback of [r, local, task]) {
		assert.ok(callback.args.includes("--include-self"));
		assert.ok(callback.args.includes("--steer"));
		assert.ok(!callback.args.includes("--follow-up"));
	}
});

function mustNormalize(input) {
	const result = normalizeNotificationEvent(input);
	assert.equal(result.ok, true, result.error);
	return result.event;
}

function sessionEvent(overrides = {}) {
	return mustNormalize({
		source: "taskboard",
		text: "hello",
		target: { sessionId: "sid-1" },
		...overrides,
	});
}

const PRESENCE = [
	{ pid: 100, sessionId: "sid-1", cwd: "/repo/a", labels: ["lane:L1", "role:worker"] },
	{ pid: 200, sessionId: "sid-2", cwd: "/repo/a/sub", labels: ["lane:L1"] },
	{ pid: 300, sessionId: "sid-boot", cwd: "/repo/a", labels: ["lane:L1", "boot:true"], boot: true },
];

test("导出面与常量锁定：NOTIFY_CORE_API_VERSION、动作/状态/原因词表", () => {
	assert.equal(NOTIFY_CORE_API_VERSION, 1);
	assert.deepEqual([...NOTIFY_ACTIONS], ["deliver", "queue", "spawn", "wake", "reject", "drop"]);
	assert.deepEqual([...NOTIFY_STATUSES], ["sent", "queued", "spawned", "woken", "failed", "rejected", "dropped"]);
	for (const reason of [
		"ok",
		"offline",
		"label-offline",
		"missing",
		"ambiguous",
		"self",
		"duplicate",
		"expired",
		"invalid",
		"label-queue-unsupported",
		"spawn-needs-cwd",
		"wake-needs-cwd",
		"wake-ambiguous",
		"mailbox_missing",
		"mailbox_failed",
		"timeout",
	]) {
		assert.ok(NOTIFY_REASONS.includes(reason), `缺 reason ${reason}`);
	}
	for (const fn of [
		normalizeNotificationEvent,
		notificationTag,
		tagNotificationText,
		planNotification,
		buildMailboxSendArgs,
		buildReuseDeliveryArgs,
		buildReuseDeliveryEvent,
		parseMailboxQueuedReceipt,
		planReuseDelivery,
		runMailboxSend,
		dispatchMailboxNotification,
		buildNotificationAudit,
	]) {
		assert.equal(typeof fn, "function");
	}
});

test("来源标签薄包装：notificationTag 与 tagNotificationText 幂等", () => {
	assert.equal(notificationTag("taskboard", "done"), "【pi:taskboard:done】");
	assert.equal(notificationTag("taskboard"), "【pi:taskboard】");
	assert.equal(tagNotificationText("hello", "taskboard", "done"), "【pi:taskboard:done】 hello");
	const tagged = "【pi:auto:timer】 到点了";
	assert.equal(tagNotificationText(tagged, "taskboard", "done"), tagged);
	assert.throws(() => notificationTag("Bad Source"));
});

test("normalize 最小合法输入：精确形状与默认值", () => {
	const result = normalizeNotificationEvent({
		source: "taskboard",
		text: "hello",
		target: { sessionId: "sid-1" },
	});
	assert.equal(result.ok, true);
	assert.deepEqual(result.event, {
		source: "taskboard",
		kind: "notify",
		text: "hello",
		target: { sessionId: "sid-1" },
		deliverAs: "steer",
		policy: {
			queueIfOffline: false,
			spawnIfMissing: false,
			wake: false,
			includeSelf: false,
			pin: true,
			includeBoot: false,
		},
	});
	for (const value of Object.values(result.event)) assert.notEqual(value, undefined);
	assert.equal(Object.prototype.hasOwnProperty.call(result.event, "id"), false);
	assert.equal(Object.prototype.hasOwnProperty.call(result.event, "expiresAt"), false);
});

test("normalize 可选字段：id/from/spawn/attachments/meta/expiresAt/policy 覆盖与 deliverAs 归一", () => {
	const iso = "2026-12-31T23:59:59Z";
	const event = mustNormalize({
		id: "notify-1",
		source: "pi-peer-agent",
		kind: "done",
		text: "任务完成",
		from: "peer",
		target: { cwd: "/repo/a" },
		deliverAs: "FOLLOWUP",
		expiresAt: iso,
		policy: { pin: false, includeSelf: true, includeBoot: true, spawnIfMissing: true },
		spawn: { goal: "把活干完", allow: true, bin: "/bin/true" },
		attachments: ["/tmp/a.png", "/tmp/b.png"],
		meta: { attempt: 2 },
	});
	assert.equal(event.id, "notify-1");
	assert.equal(event.kind, "done");
	assert.equal(event.from, "peer");
	assert.equal(event.target.cwd, "/repo/a");
	assert.equal(event.deliverAs, "steer");
	assert.equal(event.expiresAt, iso);
	assert.deepEqual(event.policy, {
		queueIfOffline: false,
		spawnIfMissing: true,
		wake: false,
		includeSelf: true,
		pin: false,
		includeBoot: true,
	});
	assert.deepEqual(event.spawn, { goal: "把活干完", allow: true, bin: "/bin/true" });
	assert.deepEqual(event.attachments, ["/tmp/a.png", "/tmp/b.png"]);
	assert.deepEqual(event.meta, { attempt: 2 });
	assert.equal(mustNormalize({ source: "x", text: "t", target: { pid: 42 }, deliverAs: "follow-up" }).deliverAs, "steer");
	assert.equal(mustNormalize({ source: "x", text: "t", target: { label: "lane:L1" } }).deliverAs, "steer");
});

test("normalize 非法输入：非对象/缺 text/坏 source/坏 id/坏 kind/坏 expiresAt", () => {
	assert.equal(normalizeNotificationEvent(null).reason, "invalid");
	assert.equal(normalizeNotificationEvent([]).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", target: { pid: 1 } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", text: "   ", target: { pid: 1 } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ text: "t", target: { pid: 1 } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "Bad Source", text: "t", target: { pid: 1 } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", kind: "Bad", text: "t", target: { pid: 1 } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", kind: "", text: "t", target: { pid: 1 } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", id: "a\nb", text: "t", target: { pid: 1 } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", id: "x".repeat(129), text: "t", target: { pid: 1 } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", text: "t", target: { pid: 1 }, expiresAt: "not-a-date" }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", text: "t", target: { pid: 1 }, expiresAt: "12/31/2026" }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", text: "t", target: { pid: 1 }, deliverAs: "later" }).reason, "invalid");
});

test("normalize 非法 target：缺目标/多目标/非法字段", () => {
	assert.equal(normalizeNotificationEvent({ source: "x", text: "t" }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", text: "t", target: {} }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", text: "t", target: { sessionId: "s", label: "l" } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", text: "t", target: { sessionId: "" } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", text: "t", target: { sessionId: "a\nb" } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", text: "t", target: { pid: 0 } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", text: "t", target: { pid: 1.5 } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", text: "t", target: { pid: "42" } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", text: "t", target: { label: "x".repeat(65) } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", text: "t", target: { cwd: "  " } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", text: "t", target: { other: "x" } }).reason, "invalid");
	assert.equal(normalizeNotificationEvent({ source: "x", text: "t", target: { pid: 1, extra: "x" } }).reason, "invalid");
});

test("normalize 互斥校验：spawnIfMissing 需 cwd、queueIfOffline 只配 sessionId、wake 互斥", () => {
	const spawnOnSession = normalizeNotificationEvent({
		source: "x",
		text: "t",
		target: { sessionId: "sid-1" },
		policy: { spawnIfMissing: true },
	});
	assert.equal(spawnOnSession.ok, false);
	assert.match(spawnOnSession.error, /spawnIfMissing/);
	assert.match(spawnOnSession.error, /cwd/);

	const queueOnLabel = normalizeNotificationEvent({
		source: "x",
		text: "t",
		target: { label: "lane:L1" },
		policy: { queueIfOffline: true },
	});
	assert.equal(queueOnLabel.ok, false);
	assert.match(queueOnLabel.error, /queueIfOffline/);
	assert.match(queueOnLabel.error, /sessionId/);

	const wakeSpawn = normalizeNotificationEvent({
		source: "x",
		text: "t",
		target: { cwd: "/repo/a" },
		policy: { wake: true, spawnIfMissing: true },
	});
	assert.equal(wakeSpawn.ok, false);
	assert.match(wakeSpawn.error, /wake.*spawnIfMissing/);

	const wakeQueue = normalizeNotificationEvent({
		source: "x",
		text: "t",
		target: { sessionId: "sid-1" },
		policy: { wake: true, queueIfOffline: true },
	});
	assert.equal(wakeQueue.ok, false);
	assert.match(wakeQueue.error, /wake.*queueIfOffline/);

	assert.equal(
		normalizeNotificationEvent({
			source: "x",
			text: "t",
			target: { cwd: "/repo/a" },
			policy: { spawnIfMissing: true },
		}).ok,
		true,
	);
	assert.equal(
		normalizeNotificationEvent({
			source: "x",
			text: "t",
			target: { sessionId: "sid-1" },
			policy: { queueIfOffline: true },
		}).ok,
		true,
	);
});

test("normalize 严格 policy/spawn/attachments：未知键拒绝、spawn 无 spawnIfMissing/wake 无效、wake 禁 attachments", () => {
	const unknownPolicy = normalizeNotificationEvent({
		source: "x",
		text: "t",
		target: { pid: 1 },
		policy: { pin: true, extraFlag: true },
	});
	assert.equal(unknownPolicy.ok, false);
	assert.match(unknownPolicy.error, /policy/);
	assert.match(unknownPolicy.error, /extraFlag/);

	const spawnIdle = normalizeNotificationEvent({
		source: "x",
		text: "t",
		target: { cwd: "/repo/a" },
		spawn: { goal: "g" },
	});
	assert.equal(spawnIdle.ok, false);
	assert.match(spawnIdle.error, /spawn/);
	assert.match(spawnIdle.error, /spawnIfMissing|wake/);

	assert.equal(
		normalizeNotificationEvent({
			source: "x",
			text: "t",
			target: { cwd: "/repo/a" },
			policy: { spawnIfMissing: true },
			spawn: { goal: "g" },
		}).ok,
		true,
	);
	assert.equal(
		normalizeNotificationEvent({
			source: "x",
			text: "t",
			target: { cwd: "/repo/a" },
			policy: { wake: true },
			spawn: { goal: "g" },
		}).ok,
		true,
	);

	const wakeAttach = normalizeNotificationEvent({
		source: "x",
		text: "t",
		target: { cwd: "/repo/a" },
		policy: { wake: true },
		attachments: ["/tmp/a.png"],
	});
	assert.equal(wakeAttach.ok, false);
	assert.match(wakeAttach.error, /wake/);
	assert.match(wakeAttach.error, /attachments/);
	assert.equal(
		normalizeNotificationEvent({
			source: "x",
			text: "t",
			target: { cwd: "/repo/a" },
			policy: { wake: true },
			attachments: [],
		}).ok,
		true,
	);
});

test("plan 过期 drop：Date.parse(expiresAt) <= now，未过期继续", () => {
	const expired = sessionEvent({ expiresAt: "2026-12-01T00:00:00Z" });
	const p = planNotification(expired, { presence: PRESENCE, now: Date.parse("2026-12-01T00:00:00Z") });
	assert.equal(p.action, "drop");
	assert.equal(p.reason, "expired");
	assert.equal(p.target, undefined);
	const future = planNotification(expired, { presence: PRESENCE, now: Date.parse("2026-11-30T23:59:59Z") });
	assert.equal(future.action, "deliver");
	assert.equal(future.reason, "ok");
});

test("plan 幂等键 drop：deliveredIds 支持 Set 与字符串数组", () => {
	const event = sessionEvent({ id: "dup-1" });
	const asSet = planNotification(event, { presence: PRESENCE, deliveredIds: new Set(["dup-1"]) });
	assert.equal(asSet.action, "drop");
	assert.equal(asSet.reason, "duplicate");
	const asArray = planNotification(event, { presence: PRESENCE, deliveredIds: ["dup-1"] });
	assert.equal(asArray.action, "drop");
	assert.equal(asArray.reason, "duplicate");
	const other = planNotification(sessionEvent({ id: "other" }), { presence: PRESENCE, deliveredIds: ["dup-1"] });
	assert.equal(other.action, "deliver");
	const noId = planNotification(sessionEvent(), { presence: PRESENCE, deliveredIds: ["dup-1"] });
	assert.equal(noId.action, "deliver");
});

test("plan sessionId：在线 deliver；离线 reject offline；queueIfOffline 则 queue", () => {
	const deliver = planNotification(sessionEvent(), { presence: PRESENCE });
	assert.equal(deliver.action, "deliver");
	assert.equal(deliver.reason, "ok");
	assert.deepEqual(deliver.target, {
		pid: 100,
		sessionId: "sid-1",
		cwd: "/repo/a",
		labels: ["lane:L1", "role:worker"],
	});

	const offline = planNotification(sessionEvent({ target: { sessionId: "nope" } }), { presence: PRESENCE });
	assert.equal(offline.action, "reject");
	assert.equal(offline.reason, "offline");

	const queued = planNotification(
		sessionEvent({ target: { sessionId: "nope" }, policy: { queueIfOffline: true } }),
		{ presence: PRESENCE },
	);
	assert.equal(queued.action, "queue");
	assert.equal(queued.reason, "ok");
	assert.deepEqual(queued.target, { sessionId: "nope" });
});

test("plan sessionId 自投与歧义：self 拒绝；includeSelf 放行；歧义先于自投", () => {
	const selfCtx = { presence: PRESENCE, self: { pid: 100, sessionId: "sid-1" } };
	const selfReject = planNotification(sessionEvent(), selfCtx);
	assert.equal(selfReject.action, "reject");
	assert.equal(selfReject.reason, "self");

	const selfAllowed = planNotification(
		sessionEvent({ policy: { includeSelf: true } }),
		selfCtx,
	);
	assert.equal(selfAllowed.action, "deliver");

	const duplicateSid = [...PRESENCE, { pid: 101, sessionId: "sid-1", cwd: "/repo/other" }];
	const ambiguous = planNotification(sessionEvent({ policy: { includeSelf: true } }), {
		presence: duplicateSid,
		self: { pid: 100 },
	});
	assert.equal(ambiguous.action, "reject");
	assert.equal(ambiguous.reason, "ambiguous");
});

test("plan pid：在线 deliver；缺失 reject offline（不支持 queue）；self 与歧义", () => {
	const deliver = planNotification(sessionEvent({ target: { pid: 100 } }), { presence: PRESENCE });
	assert.equal(deliver.action, "deliver");
	assert.equal(deliver.target.pid, 100);

	const offline = planNotification(sessionEvent({ target: { pid: 999 } }), { presence: PRESENCE });
	assert.equal(offline.action, "reject");
	assert.equal(offline.reason, "offline");

	const selfReject = planNotification(sessionEvent({ target: { pid: 100 } }), {
		presence: PRESENCE,
		self: { pid: 100 },
	});
	assert.equal(selfReject.reason, "self");

	const ambiguous = planNotification(sessionEvent({ target: { pid: 100 } }), {
		presence: [...PRESENCE, { pid: 100, sessionId: "sid-1b", cwd: "/repo/b" }],
	});
	assert.equal(ambiguous.reason, "ambiguous");

	// 手工事件带 queueIfOffline 也不能把 pid 缺失变成 queue（normalize 本身会拦）。
	const manual = {
		source: "x",
		kind: "notify",
		text: "t",
		target: { pid: 999 },
		policy: { queueIfOffline: true },
	};
	const offlineQueuedPolicy = planNotification(manual, { presence: PRESENCE });
	assert.equal(offlineQueuedPolicy.action, "reject");
	assert.equal(offlineQueuedPolicy.reason, "offline");
});

test("plan label：在线 deliver；离线 label-offline（绝不排队）；身份选择器不过滤 boot；label 两侧大小写归一", () => {
	const deliver = planNotification(sessionEvent({ target: { label: "lane:L1" } }), { presence: [PRESENCE[0]] });
	assert.equal(deliver.action, "deliver");
	assert.equal(deliver.target.pid, 100);

	// label 是身份选择器：显式点名 boot 会话也应命中，boot 过滤只作用于无身份选择器的 cwd 范围。
	const bootOnly = [{ pid: 300, sessionId: "sid-boot", cwd: "/repo/a", labels: ["lane:L1"], boot: true }];
	const bootLabel = planNotification(sessionEvent({ target: { label: "lane:L1" } }), { presence: bootOnly });
	assert.equal(bootLabel.action, "deliver");
	assert.equal(bootLabel.target.pid, 300);

	const included = planNotification(
		sessionEvent({ target: { label: "lane:L1" }, policy: { includeBoot: true } }),
		{ presence: bootOnly },
	);
	assert.equal(included.action, "deliver");
	assert.equal(included.target.pid, 300);

	// 目标写 lane:L1、名册落盘 lane:l1 也要命中，不能误判 label-offline。
	const caseFold = planNotification(
		sessionEvent({ target: { label: "LANE:L1" } }),
		{ presence: [{ pid: 500, sessionId: "sid-lower", cwd: "/repo/z", labels: ["lane:l1"] }] },
	);
	assert.equal(caseFold.action, "deliver");
	assert.equal(caseFold.target.pid, 500);

	const offline = planNotification(sessionEvent({ target: { label: "lane:none" } }), { presence: PRESENCE });
	assert.equal(offline.action, "reject");
	assert.equal(offline.reason, "label-offline");

	const manualQueue = planNotification(
		{
			source: "x",
			kind: "notify",
			text: "t",
			target: { label: "lane:none" },
			policy: { queueIfOffline: true },
		},
		{ presence: PRESENCE },
	);
	assert.equal(manualQueue.action, "reject");
	assert.equal(manualQueue.reason, "label-queue-unsupported");
});

test("plan label 歧义先于自投：含 self 的多个命中仍 reject ambiguous", () => {
	const ambiguous = planNotification(sessionEvent({ target: { label: "lane:L1" } }), {
		presence: PRESENCE,
		self: { pid: 100, sessionId: "sid-1" },
	});
	assert.equal(ambiguous.action, "reject");
	assert.equal(ambiguous.reason, "ambiguous");

	const selfOnly = planNotification(sessionEvent({ target: { label: "role:worker" } }), {
		presence: PRESENCE,
		self: { pid: 100 },
	});
	assert.equal(selfOnly.action, "reject");
	assert.equal(selfOnly.reason, "self");

	const selfAllowed = planNotification(
		sessionEvent({ target: { label: "role:worker" }, policy: { includeSelf: true } }),
		{ presence: PRESENCE, self: { pid: 100 } },
	);
	assert.equal(selfAllowed.action, "deliver");
});

test("plan cwd：前缀匹配 deliver、歧义、离线 reject、spawnIfMissing spawn、self 判定", () => {
	const exact = planNotification(sessionEvent({ target: { cwd: "/repo/a/sub" } }), { presence: PRESENCE });
	assert.equal(exact.action, "deliver");
	assert.equal(exact.target.pid, 200);

	const prefix = planNotification(sessionEvent({ target: { cwd: "/repo/a" } }), {
		presence: [PRESENCE[0]],
	});
	assert.equal(prefix.action, "deliver");

	// cwd 是无身份选择器的范围目标：默认过滤 boot，includeBoot 才放开。
	const bootOnlyCwd = [{ pid: 300, sessionId: "sid-boot", cwd: "/repo/a", labels: ["lane:L1"], boot: true }];
	const cwdBootFiltered = planNotification(sessionEvent({ target: { cwd: "/repo/a" } }), { presence: bootOnlyCwd });
	assert.equal(cwdBootFiltered.action, "reject");
	assert.equal(cwdBootFiltered.reason, "offline");
	const cwdBootIncluded = planNotification(
		sessionEvent({ target: { cwd: "/repo/a" }, policy: { includeBoot: true } }),
		{ presence: bootOnlyCwd },
	);
	assert.equal(cwdBootIncluded.action, "deliver");
	assert.equal(cwdBootIncluded.target.pid, 300);

	const ambiguous = planNotification(sessionEvent({ target: { cwd: "/repo/a" } }), { presence: PRESENCE });
	assert.equal(ambiguous.action, "reject");
	assert.equal(ambiguous.reason, "ambiguous");

	const offline = planNotification(sessionEvent({ target: { cwd: "/repo/none" } }), { presence: PRESENCE });
	assert.equal(offline.action, "reject");
	assert.equal(offline.reason, "offline");

	const spawn = planNotification(
		sessionEvent({ target: { cwd: "/repo/none" }, policy: { spawnIfMissing: true } }),
		{ presence: PRESENCE },
	);
	assert.equal(spawn.action, "spawn");
	assert.equal(spawn.reason, "ok");
	assert.deepEqual(spawn.target, { cwd: "/repo/none" });

	const selfReject = planNotification(sessionEvent({ target: { cwd: "/repo/a/sub" } }), {
		presence: PRESENCE,
		self: { sessionId: "sid-2" },
	});
	assert.equal(selfReject.action, "reject");
	assert.equal(selfReject.reason, "self");

	const selfAllowed = planNotification(
		sessionEvent({ target: { cwd: "/repo/a/sub" }, policy: { includeSelf: true } }),
		{ presence: PRESENCE, self: { sessionId: "sid-2" } },
	);
	assert.equal(selfAllowed.action, "deliver");
});

test("plan wake 优先：cwd 直接 wake；身份匹配唯一在线取 cwd；0/多个/无 cwd 拒绝", () => {
	const directCwd = planNotification(
		sessionEvent({ target: { cwd: "/repo/new" }, policy: { wake: true } }),
		{ presence: PRESENCE },
	);
	assert.equal(directCwd.action, "wake");
	assert.equal(directCwd.reason, "ok");
	assert.deepEqual(directCwd.target, { cwd: "/repo/new" });

	// 即使目标在线也返回 wake（强制直接唤醒语义）。
	const bySession = planNotification(
		sessionEvent({ target: { sessionId: "sid-1" }, policy: { wake: true } }),
		{ presence: PRESENCE },
	);
	assert.equal(bySession.action, "wake");
	assert.deepEqual(bySession.target, { cwd: "/repo/a" });

	const byPid = planNotification(
		sessionEvent({ target: { pid: 100 }, policy: { wake: true } }),
		{ presence: PRESENCE },
	);
	assert.equal(byPid.action, "wake");
	assert.deepEqual(byPid.target, { cwd: "/repo/a" });

	const byLabel = planNotification(
		sessionEvent({ target: { label: "role:worker" }, policy: { wake: true } }),
		{ presence: PRESENCE },
	);
	assert.equal(byLabel.action, "wake");
	assert.deepEqual(byLabel.target, { cwd: "/repo/a" });

	const missing = planNotification(
		sessionEvent({ target: { sessionId: "sid-offline" }, policy: { wake: true } }),
		{ presence: PRESENCE },
	);
	assert.equal(missing.action, "reject");
	assert.equal(missing.reason, "wake-needs-cwd");

	const noCwdEntry = [{ pid: 400, sessionId: "sid-nocwd", labels: ["lane:L2"] }];
	const noCwd = planNotification(
		sessionEvent({ target: { sessionId: "sid-nocwd" }, policy: { wake: true } }),
		{ presence: noCwdEntry },
	);
	assert.equal(noCwd.action, "reject");
	assert.equal(noCwd.reason, "wake-needs-cwd");

	const ambiguous = planNotification(
		sessionEvent({ target: { label: "lane:L1" }, policy: { wake: true } }),
		{ presence: PRESENCE },
	);
	assert.equal(ambiguous.action, "reject");
	assert.equal(ambiguous.reason, "wake-ambiguous");

	// wake 不做自投拒绝（强制唤醒语义）。
	const selfWake = planNotification(
		sessionEvent({ target: { sessionId: "sid-1" }, policy: { wake: true } }),
		{ presence: PRESENCE, self: { pid: 100, sessionId: "sid-1" } },
	);
	assert.equal(selfWake.action, "wake");

	// wake + 身份选择器同样不过滤 boot：显式点名 boot 会话仍取它的 cwd。
	const bootWake = planNotification(
		sessionEvent({ target: { sessionId: "sid-boot" }, policy: { wake: true } }),
		{ presence: PRESENCE },
	);
	assert.equal(bootWake.action, "wake");
	assert.deepEqual(bootWake.target, { cwd: "/repo/a" });
});

test("plan audit 与 policy/event 透传：action/reason/targetKind/targetValue", () => {
	const event = sessionEvent({ id: "audit-1" });
	const plan = planNotification(event, { presence: PRESENCE });
	assert.equal(plan.event, event);
	assert.equal(plan.policy.pin, true);
	assert.deepEqual(plan.audit, {
		source: "taskboard",
		kind: "notify",
		eventId: "audit-1",
		action: "deliver",
		reason: "ok",
		targetKind: "session",
		targetValue: "sid-1",
	});
	const rejected = planNotification(sessionEvent({ target: { label: "x:none" } }), { presence: PRESENCE });
	assert.equal(rejected.audit.targetKind, "label");
	assert.equal(rejected.audit.targetValue, "x:none");
	assert.equal(rejected.audit.eventId, null);
	const missing = planNotification({ source: "x", kind: "notify", text: "t", policy: {} }, { presence: PRESENCE });
	assert.equal(missing.action, "reject");
	assert.equal(missing.reason, "missing");
});

test("buildMailboxSendArgs session 队列：顺序、pin/steer/queue/include-self/expiresAt/attach，正文末尾", () => {
	const event = sessionEvent({
		id: "notify-1",
		policy: { queueIfOffline: true, includeSelf: true },
		deliverAs: "followUp",
		expiresAt: "2026-12-31T23:59:59Z",
		attachments: ["/tmp/a.png", "/tmp/b.png"],
	});
	const args = buildMailboxSendArgs(event);
	assert.deepEqual(args, [
		"--session-id",
		"sid-1",
		"--from",
		"taskboard",
		"--id",
		"notify-1",
		"--pin",
		"--steer",
		"--queue-if-offline",
		"--include-self",
		"--expires-at",
		"2026-12-31T23:59:59Z",
		"--attach",
		"/tmp/a.png",
		"--attach",
		"/tmp/b.png",
		"--",
		"hello",
	]);
	assert.equal(args.at(-1), "hello");
	assert.equal(args.includes("--follow-up"), false);
	assert.ok(args.indexOf("--steer") > args.indexOf("--pin"));
	assert.ok(args.indexOf("--queue-if-offline") > args.indexOf("--steer"));
	assert.ok(args.indexOf("--include-self") > args.indexOf("--queue-if-offline"));
	assert.ok(args.indexOf("--expires-at") > args.indexOf("--include-self"));
});

test("buildMailboxSendArgs label 无 queue；统一出 --steer 无 --follow-up；pin false 出 --no-pin；from 缺省回退 source、空值省略", () => {
	const label = sessionEvent({ target: { label: "lane:L1" } });
	const labelArgs = buildMailboxSendArgs(label);
	assert.deepEqual(labelArgs, ["--to", "lane:L1", "--from", "taskboard", "--pin", "--steer", "--", "hello"]);
	assert.equal(labelArgs.includes("--follow-up"), false);
	assert.equal(labelArgs.includes("--queue-if-offline"), false);
	// 即使手工 event 带 queueIfOffline，label 目标也绝不输出 --queue-if-offline。
	const forcedSurplus = {
		...label,
		policy: { ...label.policy, queueIfOffline: true },
	};
	assert.equal(buildMailboxSendArgs(forcedSurplus).includes("--queue-if-offline"), false);

	const noPin = buildMailboxSendArgs(sessionEvent({ id: "x", from: "custom", policy: { pin: false } }));
	assert.deepEqual(noPin, ["--session-id", "sid-1", "--from", "custom", "--id", "x", "--no-pin", "--steer", "--", "hello"]);
	assert.equal(noPin.includes("--pin"), false);

	// 手工事件既无 from 也无 source（空串解析结果）时不输出 --from。
	const noFrom = buildMailboxSendArgs({ text: "hi", target: { label: "lane:L1" }, policy: { pin: true } });
	assert.deepEqual(noFrom, ["--to", "lane:L1", "--pin", "--steer", "--", "hi"]);
	assert.equal(noFrom.includes("--from"), false);
});

test("buildMailboxSendArgs pid/cwd/wake/spawn 参数形态", () => {
	const pidArgs = buildMailboxSendArgs(sessionEvent({ target: { pid: 42 } }));
	assert.deepEqual(pidArgs.slice(0, 2), ["--pid", "42"]);

	const cwdArgs = buildMailboxSendArgs(
		mustNormalize({
			source: "x",
			text: "t",
			target: { cwd: "/repo/a" },
			deliverAs: "followUp",
		}),
	);
	assert.deepEqual(cwdArgs, ["-C", "/repo/a", "--from", "x", "--steer", "--", "t"]);
	assert.equal(cwdArgs.includes("--pin"), false);
	const cwdNoPin = buildMailboxSendArgs(
		mustNormalize({ source: "x", text: "t", target: { cwd: "/repo/a" }, policy: { pin: false } }),
	);
	assert.deepEqual(cwdNoPin, ["-C", "/repo/a", "--from", "x", "--no-pin", "--steer", "--", "t"]);

	const wakeArgs = buildMailboxSendArgs(
		mustNormalize({
			source: "x",
			text: "t",
			target: { sessionId: "sid-1" },
			policy: { wake: true },
		}),
	);
	assert.ok(wakeArgs.includes("--wake"));
	assert.equal(wakeArgs.includes("--pin"), false);
	assert.equal(wakeArgs.at(-1), "t");

	const spawnArgs = buildMailboxSendArgs(
		mustNormalize({
			source: "x",
			text: "t",
			target: { cwd: "/repo/new" },
			policy: { spawnIfMissing: true },
			spawn: { goal: "干完", allow: true, bin: "/bin/foo" },
		}),
	);
	assert.deepEqual(spawnArgs, [
		"-C",
		"/repo/new",
		"--from",
		"x",
		"--spawn-if-missing",
		"--spawn-goal",
		"干完",
		"--spawn-allow",
		"--spawn-bin",
		"/bin/foo",
		"--steer",
		"--",
		"t",
	]);

	const queuePlanArgs = buildMailboxSendArgs(sessionEvent({ id: "q1" }), { action: "queue", policy: {} });
	assert.ok(queuePlanArgs.includes("--queue-if-offline"));
	assert.equal(queuePlanArgs.includes("--pin"), true);
});

test("parseMailboxQueuedReceipt：解析 queued 行与字段；无回执返回 null", () => {
	assert.equal(parseMailboxQueuedReceipt(""), null);
	assert.equal(parseMailboxQueuedReceipt("delivered\n"), null);
	const receipt = parseMailboxQueuedReceipt("noise line\r\nqueued id=mid-1 session=sid-1 file=/tmp/p.json\r\n");
	assert.deepEqual(receipt, {
		queued: true,
		offline: true,
		queuedId: "mid-1",
		queuedSessionId: "sid-1",
		queuedFile: "/tmp/p.json",
	});
	const partial = parseMailboxQueuedReceipt("queued id=only-id");
	assert.equal(partial.queued, true);
	assert.equal(partial.offline, true);
	assert.equal(partial.queuedId, "only-id");
	assert.equal(partial.queuedSessionId, undefined);
	assert.equal(partial.queuedFile, undefined);
});

test("runMailboxSend bin 优先级：deps.bin > PI_NOTIFY > PI_TASKBOARD > PI_SESSION_SPAWN > 默认", () => {
	const calls = [];
	const runFn = (bin, args) => {
		calls.push({ bin, args });
		return { status: 0, stdout: "", stderr: "" };
	};
	const args = ["--session-id", "sid", "body"];
	runMailboxSend(args, { env: {}, runFn });
	runMailboxSend(args, { env: { PI_SESSION_SPAWN_MAILBOX_BIN: "/spawn" }, runFn });
	runMailboxSend(args, { env: { PI_TASKBOARD_MAILBOX_BIN: "/tb", PI_SESSION_SPAWN_MAILBOX_BIN: "/spawn" }, runFn });
	runMailboxSend(args, {
		env: { PI_NOTIFY_MAILBOX_BIN: "/notify", PI_TASKBOARD_MAILBOX_BIN: "/tb", PI_SESSION_SPAWN_MAILBOX_BIN: "/spawn" },
		runFn,
	});
	runMailboxSend(args, { env: { PI_NOTIFY_MAILBOX_BIN: "/notify" }, bin: "/explicit", runFn });
	assert.deepEqual(calls.map((call) => call.bin), ["mailbox-send", "/spawn", "/tb", "/notify", "/explicit"]);
	assert.deepEqual(calls[0].args, args);
});

test("runMailboxSend 成功与 queued stdout：原样带回 stdout/stderr，不自己解析回执", () => {
	const ok = runMailboxSend(["x"], { runFn: () => ({ status: 0, stdout: "delivered\n", stderr: "note" }) });
	assert.deepEqual(ok, { ok: true, stdout: "delivered\n", stderr: "note" });
	const queued = runMailboxSend(["x"], {
		runFn: () => ({ status: 0, stdout: "queued id=1 session=s file=f\n", stderr: "" }),
	});
	assert.equal(queued.ok, true);
	assert.match(queued.stdout, /^queued\b/);
});

test("runMailboxSend 失败映射：非 0 → mailbox_failed / ENOENT → mailbox_missing / ETIMEDOUT 与 SIGTERM → timeout", () => {
	const failed = runMailboxSend(["x"], {
		runFn: () => ({ status: 2, stdout: "out", stderr: "bad option\nsecond line" }),
	});
	assert.equal(failed.ok, false);
	assert.equal(failed.reason, "mailbox_failed");
	assert.equal(failed.exitCode, 2);
	assert.equal(failed.stdout, "out");
	assert.equal(failed.stderr, "bad option\nsecond line");
	assert.match(failed.message, /bad option/);

	const missing = runMailboxSend(["x"], {
		env: {},
		bin: "/no/such/mailbox-send",
		runFn: () => ({ status: null, stdout: "", stderr: "", error: { code: "ENOENT" } }),
	});
	assert.equal(missing.ok, false);
	assert.equal(missing.reason, "mailbox_missing");
	assert.match(missing.message, /\/no\/such\/mailbox-send/);

	const timeout = runMailboxSend(["x"], {
		runFn: () => ({ status: null, stdout: "", stderr: "", error: { code: "ETIMEDOUT" } }),
	});
	assert.equal(timeout.reason, "timeout");
	const sigTerm = runMailboxSend(["x"], {
		runFn: () => ({ status: null, stdout: "", stderr: "", signal: "SIGTERM" }),
	});
	assert.equal(sigTerm.reason, "timeout");

	const thrown = runMailboxSend(["x"], {
		runFn: () => {
			throw new Error("boom");
		},
	});
	assert.equal(thrown.ok, false);
	assert.equal(thrown.reason, "mailbox_failed");
	assert.match(thrown.message, /boom/);
});

test("dispatch 无 ctx legacy 直投：按 normalize 后 policy 出 flags，成功 status sent", () => {
	let captured;
	const result = dispatchMailboxNotification(
		{
			source: "taskboard",
			id: "m1",
			text: "hello",
			target: { sessionId: "sid-1" },
			policy: { queueIfOffline: true, includeSelf: true },
			deliverAs: "followUp",
		},
		{
			env: { PI_NOTIFY_MAILBOX_BIN: "/notify" },
			runFn: (bin, args) => {
				captured = { bin, args };
				return { status: 0, stdout: "delivered\n", stderr: "" };
			},
		},
	);
	assert.equal(captured.bin, "/notify");
	assert.equal(captured.args.includes("--queue-if-offline"), true);
	assert.equal(captured.args.includes("--include-self"), true);
	assert.equal(captured.args.at(-1), "hello");
	assert.equal(result.ok, true);
	assert.equal(result.status, "sent");
	assert.equal(result.id, "m1");
	assert.equal(result.text, "hello");
	assert.deepEqual(result.target, { kind: "session", value: "sid-1" });
	assert.deepEqual(result.args, captured.args);
	assert.equal(result.stdout, "delivered\n");
	assert.equal(result.stderr, "");
	assert.equal(result.queued, undefined);
});

test("dispatch 无 ctx legacy 不读 presence：离线/歧义交给 CLI 判，label 无 queue flag", () => {
	let capturedArgs;
	const result = dispatchMailboxNotification(
		{ source: "taskboard", text: "to label", target: { label: "lane:L1" } },
		{
			runFn: (_bin, args) => {
				capturedArgs = args;
				return { status: 0, stdout: "", stderr: "" };
			},
		},
	);
	assert.equal(result.ok, true);
	assert.equal(result.status, "sent");
	assert.equal(capturedArgs.includes("--queue-if-offline"), false);
	assert.equal(capturedArgs.includes("--include-self"), false);
	assert.deepEqual(result.target, { kind: "label", value: "lane:L1" });
});

test("dispatch session queued 回执：映射 status=queued 与 queued 字段", () => {
	const result = dispatchMailboxNotification(
		{
			source: "taskboard",
			id: "q1",
			text: "offline msg",
			target: { sessionId: "sid-offline" },
			policy: { queueIfOffline: true },
		},
		{
			runFn: () => ({
				status: 0,
				stdout: "queued id=q1 session=sid-offline file=/tmp/pending/q1.json\n",
				stderr: "",
			}),
		},
	);
	assert.equal(result.ok, true);
	assert.equal(result.status, "queued");
	assert.equal(result.queued, true);
	assert.equal(result.offline, true);
	assert.equal(result.queuedId, "q1");
	assert.equal(result.queuedSessionId, "sid-offline");
	assert.equal(result.queuedFile, "/tmp/pending/q1.json");
});

test("dispatch label 的 queued stdout 默认不映射；allowQueueReceipt=true 才映射", () => {
	const deps = {
		runFn: () => ({ status: 0, stdout: "queued id=l1 session=s file=f\n", stderr: "" }),
	};
	const labelResult = dispatchMailboxNotification(
		{ source: "taskboard", text: "label", target: { label: "lane:L1" } },
		deps,
	);
	assert.equal(labelResult.ok, true);
	assert.equal(labelResult.status, "sent");
	assert.equal(labelResult.queued, undefined);
	const allowed = dispatchMailboxNotification(
		{ source: "taskboard", text: "label", target: { label: "lane:L1" } },
		{ ...deps, allowQueueReceipt: true },
	);
	assert.equal(allowed.status, "queued");
	assert.equal(allowed.queuedId, "l1");
});

test("dispatch 失败映射：failed + underscore reason/exitCode/message/stdout/stderr", () => {
	const failed = dispatchMailboxNotification(
		{ source: "taskboard", id: "f1", text: "x", target: { sessionId: "sid-1" } },
		{ runFn: () => ({ status: 1, stdout: "out", stderr: "err line\n" }) },
	);
	assert.equal(failed.ok, false);
	assert.equal(failed.status, "failed");
	assert.equal(failed.reason, "mailbox_failed");
	assert.equal(failed.exitCode, 1);
	assert.match(failed.message, /err line/);
	assert.equal(failed.stdout, "out");
	assert.equal(failed.stderr, "err line\n");
	assert.equal(failed.args.at(-1), "x");

	const missing = dispatchMailboxNotification(
		{ source: "x", text: "t", target: { sessionId: "sid" } },
		{ runFn: () => ({ error: { code: "ENOENT" }, stdout: "", stderr: "" }) },
	);
	assert.equal(missing.status, "failed");
	assert.equal(missing.reason, "mailbox_missing");

	const timeout = dispatchMailboxNotification(
		{ source: "x", text: "t", target: { sessionId: "sid" } },
		{ runFn: () => ({ error: { code: "ETIMEDOUT" }, stdout: "", stderr: "" }) },
	);
	assert.equal(timeout.status, "failed");
	assert.equal(timeout.reason, "timeout");
});

test("dispatch 有 ctx：reject/drop 直接返回而不调 CLI", () => {
	let called = 0;
	const deps = {
		ctx: { presence: PRESENCE },
		runFn: () => {
			called += 1;
			return { status: 0, stdout: "", stderr: "" };
		},
	};
	const offline = dispatchMailboxNotification(
		{ source: "taskboard", id: "r1", text: "x", target: { sessionId: "nope" } },
		deps,
	);
	assert.equal(offline.ok, false);
	assert.equal(offline.status, "rejected");
	assert.equal(offline.reason, "offline");
	assert.equal(offline.id, "r1");
	assert.deepEqual(offline.target, { kind: "session", value: "nope" });

	const labelOffline = dispatchMailboxNotification(
		{ source: "taskboard", text: "x", target: { label: "lane:none" } },
		deps,
	);
	assert.equal(labelOffline.status, "rejected");
	assert.equal(labelOffline.reason, "label-offline");

	const expired = dispatchMailboxNotification(
		{ source: "taskboard", id: "e1", text: "x", target: { sessionId: "sid-1" }, expiresAt: "2020-01-01T00:00:00Z" },
		deps,
	);
	assert.equal(expired.status, "dropped");
	assert.equal(expired.reason, "expired");
	assert.equal(expired.id, "e1");

	const duplicate = dispatchMailboxNotification(
		{ source: "taskboard", id: "d1", text: "x", target: { sessionId: "sid-1" } },
		{ ...deps, ctx: { presence: PRESENCE, deliveredIds: new Set(["d1"]) } },
	);
	assert.equal(duplicate.status, "dropped");
	assert.equal(duplicate.reason, "duplicate");
	assert.equal(called, 0);
});

test("dispatch 有 ctx 且 plan 为 deliver/queue/wake/spawn 时走 CLI，plan 结果决定 flags", () => {
	let capturedArgs;
	const deliver = dispatchMailboxNotification(
		{ source: "taskboard", id: "d1", text: "hello", target: { sessionId: "sid-1" } },
		{
			ctx: { presence: PRESENCE },
			runFn: (_bin, args) => {
				capturedArgs = args;
				return { status: 0, stdout: "", stderr: "" };
			},
		},
	);
	assert.equal(deliver.ok, true);
	assert.equal(deliver.status, "sent");
	assert.equal(capturedArgs[0], "--session-id");
	assert.equal(capturedArgs[1], "sid-1");
	assert.equal(capturedArgs.includes("--pin"), true);

	const queued = dispatchMailboxNotification(
		{ source: "taskboard", text: "hello", target: { sessionId: "sid-offline" }, policy: { queueIfOffline: true } },
		{
			ctx: { presence: PRESENCE },
			runFn: () => ({ status: 0, stdout: "queued id=q session=sid-offline file=f\n", stderr: "" }),
		},
	);
	assert.equal(queued.status, "queued");

	const spawn = dispatchMailboxNotification(
		{ source: "taskboard", text: "new", target: { cwd: "/repo/new" }, policy: { spawnIfMissing: true } },
		{
			ctx: { presence: PRESENCE },
			runFn: () => ({ status: 0, stdout: "", stderr: "" }),
		},
	);
	assert.equal(spawn.ok, true);
	assert.equal(spawn.args.includes("--spawn-if-missing"), true);
	assert.equal(spawn.args.includes("-C"), true);

	let wakeArgs;
	const wakeByIdentity = dispatchMailboxNotification(
		{ source: "taskboard", text: "wake", target: { sessionId: "sid-1" }, policy: { wake: true } },
		{
			ctx: { presence: PRESENCE },
			runFn: (_bin, args) => {
				wakeArgs = args;
				return { status: 0, stdout: "woken sess-9 (kickoff=delivered)\n", stderr: "" };
			},
		},
	);
	assert.equal(wakeByIdentity.ok, true);
	assert.deepEqual(wakeArgs.slice(0, 2), ["-C", "/repo/a"], "wake 用 plan 解析出的 cwd 投递，不再用旧身份");
	assert.equal(wakeArgs.includes("--session-id"), false);
	assert.ok(wakeArgs.includes("--wake"));
	assert.equal(wakeArgs.at(-1), "wake");

	const precomputed = dispatchMailboxNotification(
		{ source: "taskboard", text: "x", target: { label: "lane:none" } },
		{
			plan: { action: "reject", reason: "label-offline", policy: {} },
			runFn: () => {
				throw new Error("should not run");
			},
		},
	);
	assert.equal(precomputed.ok, false);
	assert.equal(precomputed.reason, "label-offline");
});

test("dispatch 无效输入：rejected/invalid 带 error，不调 CLI", () => {
	let called = 0;
	const result = dispatchMailboxNotification(
		{ source: "taskboard", text: "", target: { sessionId: "sid-1" } },
		{
			runFn: () => {
				called += 1;
				return { status: 0, stdout: "", stderr: "" };
			},
		},
	);
	assert.equal(result.ok, false);
	assert.equal(result.status, "rejected");
	assert.equal(result.reason, "invalid");
	assert.match(result.error, /text/);
	assert.equal(called, 0);

	const badTarget = dispatchMailboxNotification(
		{ source: "taskboard", id: "bad-1", text: "x", target: { sessionId: "s", label: "l" } },
		{ runFn: () => ({ status: 0, stdout: "", stderr: "" }) },
	);
	assert.equal(badTarget.status, "rejected");
	assert.equal(badTarget.reason, "invalid");
	assert.equal(badTarget.id, "bad-1");
	assert.equal(badTarget.target, undefined);
});

test("buildNotificationAudit：兼容 plan 与 dispatch，targetKind/targetValue 映射一致", () => {
	const event = sessionEvent({ id: "a1" });
	const plan = planNotification(event, { presence: PRESENCE });
	const planAudit = buildNotificationAudit(event, plan);
	assert.deepEqual(planAudit, {
		source: "taskboard",
		kind: "notify",
		eventId: "a1",
		action: "deliver",
		status: null,
		reason: "ok",
		targetKind: "session",
		targetValue: "sid-1",
	});
	const dispatchResult = dispatchMailboxNotification(
		{ source: "taskboard", id: "a1", text: "hello", target: { pid: 100 } },
		{ runFn: () => ({ status: 0, stdout: "", stderr: "" }) },
	);
	assert.deepEqual(dispatchResult.target, { kind: "pid", value: 100 });
	const dispatchAudit = buildNotificationAudit(
		mustNormalize({ source: "taskboard", id: "a1", text: "hello", target: { pid: 100 } }),
		dispatchResult,
	);
	assert.equal(dispatchAudit.action, null);
	assert.equal(dispatchAudit.status, "sent");
	assert.equal(dispatchAudit.reason, null);
	assert.equal(dispatchAudit.targetKind, "pid");
	assert.equal(dispatchAudit.targetValue, 100);
	const failed = dispatchMailboxNotification(
		{ source: "taskboard", text: "hello", target: { cwd: "/repo/a" } },
		{ runFn: () => ({ status: 3, stdout: "", stderr: "" }) },
	);
	const failedAudit = buildNotificationAudit(
		mustNormalize({ source: "taskboard", text: "hello", target: { cwd: "/repo/a" } }),
		failed,
	);
	assert.equal(failedAudit.status, "failed");
	assert.equal(failedAudit.reason, "mailbox_failed");
	assert.equal(failedAudit.targetKind, "cwd");
	assert.equal(failedAudit.targetValue, "/repo/a");
});

test("复用投递：事件构造保留 --id 幂等/sessionId 优先/无 --queue-if-offline/固定 deliver plan", () => {
	const bySession = buildReuseDeliveryEvent({
		text: "【交接进度文件】\n  /tmp/brief.md",
		pid: 42,
		sessionId: "sid-peer",
		id: "peer-agent:reuse:sid:sid-peer:abcd",
		from: "pi-peer-agent",
	});
	assert.equal(bySession.ok, true);
	assert.equal(bySession.event.source, "pi-peer-agent");
	assert.equal(bySession.event.kind, "reuse");
	assert.equal(bySession.event.from, "pi-peer-agent");
	assert.equal(bySession.event.id, "peer-agent:reuse:sid:sid-peer:abcd");
	assert.deepEqual(bySession.event.target, { sessionId: "sid-peer" });
	assert.equal(bySession.event.policy.queueIfOffline, false);
	const plan = planReuseDelivery(bySession.event);
	assert.equal(plan.action, "deliver");
	assert.equal(plan.reason, "ok");
	assert.equal(plan.target.pid, null);
	assert.equal(plan.target.sessionId, "sid-peer");
	const args = buildReuseDeliveryArgs(bySession.event);
	assert.deepEqual(args.slice(0, 2), ["--session-id", "sid-peer"]);
	assert.equal(args.includes("--pid"), false);
	assert.equal(args.includes("--queue-if-offline"), false);
	assert.equal(args.includes("--pin"), true);
	assert.ok(args[args.indexOf("--id") + 1] === "peer-agent:reuse:sid:sid-peer:abcd");
	assert.equal(args.at(-2), "--");
	assert.equal(args.at(-1), "【交接进度文件】\n  /tmp/brief.md");

	const byPid = buildReuseDeliveryEvent({ text: "hello", pid: 4242, id: "reuse-pid-1" });
	assert.equal(byPid.ok, true);
	assert.deepEqual(byPid.event.target, { pid: 4242 });
	assert.deepEqual(buildReuseDeliveryArgs(byPid.event).slice(0, 2), ["--pid", "4242"]);

	const noTarget = buildReuseDeliveryEvent({ text: "hello" });
	assert.deepEqual(noTarget, { ok: false, reason: "mailbox_failed", error: "no target pid" });
	const badText = buildReuseDeliveryEvent({ text: "   ", pid: 1 });
	assert.equal(badText.ok, false);
	assert.equal(badText.reason, "mailbox_failed");
});

test("复用投递：经统一出口投递，失败词表 mailbox_missing/mailbox_failed/timeout 透传", () => {
	const event = buildReuseDeliveryEvent({ text: "kickoff body", pid: 7, id: "reuse-1" }).event;
	const plan = planReuseDelivery(event);
	let captured;
	const sent = dispatchMailboxNotification(event, {
		plan,
		env: { PI_SESSION_SPAWN_MAILBOX_BIN: "/stub/mailbox-send" },
		runFn: (bin, args) => {
			captured = { bin, args };
			return { status: 0, stdout: "", stderr: "" };
		},
	});
	assert.equal(sent.ok, true);
	assert.equal(captured.bin, "/stub/mailbox-send");
	assert.equal(captured.args.includes("--queue-if-offline"), false);
	assert.equal(captured.args.includes("--id"), true);

	const cases = [
		[{ status: null, stdout: "", stderr: "", error: { code: "ENOENT" } }, "mailbox_missing"],
		[{ status: 3, stdout: "", stderr: "refused\n" }, "mailbox_failed"],
		[{ status: null, stdout: "", stderr: "", error: { code: "ETIMEDOUT" } }, "timeout"],
	];
	for (const [stubResult, reason] of cases) {
		const failed = dispatchMailboxNotification(event, {
			plan,
			runFn: () => stubResult,
		});
		assert.equal(failed.ok, false);
		assert.equal(failed.status, "failed");
		assert.equal(failed.reason, reason);
	}
});
