// 阶段 2 idle 看门狗纯逻辑（假时钟）：touch 重置、warn 一次、idle kill abort + exit 137、
// warn ≤ idle/2、IDLE_KILL_RE 与文案区分、外层 abort 不误报.
import assert from "node:assert/strict";
import test from "node:test";

import { defaultConfig } from "../src/config.ts";
import {
	createIdleWatchdog,
	createWatchdogOperations,
	formatIdleKillText,
	formatIdleRecoveryNote,
	formatIdleWarnText,
	IDLE_EXIT_CODE,
	IDLE_KILL_RE,
	IDLE_WARN_PREFIX,
	idleLimitsFromConfig,
} from "../src/watchdog.ts";

function createFakeClock(start = 0) {
	let now = start;
	let nextId = 1;
	const timers = new Map();
	return {
		now: () => now,
		setTimeout(callback, ms) {
			const id = nextId++;
			timers.set(id, { at: now + Math.max(0, ms), callback });
			return id;
		},
		clearTimeout(id) {
			timers.delete(id);
		},
		pending: () => timers.size,
		advance(ms) {
			const target = now + ms;
			while (true) {
				let dueId;
				let dueAt = Infinity;
				for (const [id, timer] of timers) {
					if (timer.at <= target && timer.at < dueAt) {
						dueId = id;
						dueAt = timer.at;
					}
				}
				if (dueId === undefined) break;
				const timer = timers.get(dueId);
				timers.delete(dueId);
				now = timer.at;
				timer.callback();
			}
			now = target;
		},
	};
}

test("watchdog：idleLimitsFromConfig — idle=0/off 返回 undefined，warn 被压到 ≤ idle/2", () => {
	const base = defaultConfig();
	assert.deepEqual(idleLimitsFromConfig(base), { idleTimeoutSec: 600, warnBeforeSec: 60 });
	assert.equal(idleLimitsFromConfig({ ...base, idleTimeoutSec: 0 }), undefined);
	assert.equal(idleLimitsFromConfig({ ...base, off: true }), undefined);
	assert.deepEqual(idleLimitsFromConfig({ ...base, idleTimeoutSec: 10, warnBeforeSec: 60 }), {
		idleTimeoutSec: 10,
		warnBeforeSec: 5,
	});
});

test("watchdog：warnBeforeSec=0 ⇒ 不警告，到点只 kill 一次", () => {
	const clock = createFakeClock();
	const warns = [];
	const kills = [];
	const watchdog = createIdleWatchdog({
		idleTimeoutSec: 10,
		warnBeforeSec: 0,
		clock,
		onWarn: (info) => warns.push(info),
		onKill: (info) => kills.push(info),
	});
	watchdog.start();
	clock.advance(9999);
	assert.equal(warns.length, 0);
	assert.equal(kills.length, 0);
	clock.advance(1);
	assert.equal(warns.length, 0);
	assert.equal(kills.length, 1);
	watchdog.stop();
});

test("watchdog：warn 一次（到点前 warnBeforeSec），到点 kill 一次；无输出不重复 warn", () => {
	const clock = createFakeClock();
	const warns = [];
	const kills = [];
	const watchdog = createIdleWatchdog({
		idleTimeoutSec: 10,
		warnBeforeSec: 5,
		clock,
		onWarn: (info) => warns.push(info),
		onKill: (info) => kills.push(info),
	});
	watchdog.start();
	clock.advance(4900);
	assert.equal(warns.length, 0);
	clock.advance(200); // 5.1s
	assert.equal(warns.length, 1);
	assert.equal(warns[0].idleTimeoutSec, 10);
	assert.equal(warns[0].warnBeforeSec, 5);
	assert.equal(watchdog.warned(), true);
	clock.advance(4000); // 9.1s
	assert.equal(warns.length, 1, "同一段静默期只 warn 一次");
	assert.equal(kills.length, 0);
	clock.advance(1000); // 10.1s
	assert.equal(kills.length, 1);
	assert.equal(watchdog.killed(), true);
	watchdog.stop();
	assert.equal(clock.pending(), 0);
	clock.advance(100000);
	assert.equal(kills.length, 1, "stop 后不再触发");
});

test("watchdog：onData/touch 重置静默窗口，并允许新静默期再 warn 一次", () => {
	const clock = createFakeClock();
	const warns = [];
	const kills = [];
	const watchdog = createIdleWatchdog({
		idleTimeoutSec: 10,
		warnBeforeSec: 5,
		clock,
		onWarn: (info) => warns.push(info),
		onKill: (info) => kills.push(info),
	});
	watchdog.start();
	clock.advance(4000);
	watchdog.touch();
	clock.advance(4900);
	assert.equal(warns.length, 0, "touch 后重新计静默窗口");
	clock.advance(200); // 距 touch 5.1s
	assert.equal(warns.length, 1);
	watchdog.touch(); // 又有输出：新静默期
	clock.advance(4900);
	assert.equal(warns.length, 1);
	assert.equal(kills.length, 0);
	clock.advance(5200); // 距 touch 10.1s ⇒ kill
	assert.equal(warns.length, 2);
	assert.equal(kills.length, 1);
});

test("watchdog：warnBeforeSec > idle/2 被压到 idle/2（不提前整段 idle 就警告）", () => {
	const clock = createFakeClock();
	const warns = [];
	const watchdog = createIdleWatchdog({
		idleTimeoutSec: 10,
		warnBeforeSec: 60,
		clock,
		onWarn: (info) => warns.push(info),
		onKill: () => {},
	});
	assert.equal(watchdog.warnBeforeSec, 5);
	watchdog.start();
	clock.advance(4900);
	assert.equal(warns.length, 0);
	clock.advance(200);
	assert.equal(warns.length, 1);
	watchdog.stop();
});

test("watchdog：createWatchdogOperations — 真实 fake base 被 abort，输出 idle 标记，返回 exit 137，不落 timeout 文案", async () => {
	const clock = createFakeClock();
	const chunks = [];
	const audits = [];
	const events = [];
	let sawAbort = false;
	const base = {
		async exec(_command, _cwd, options) {
			options.signal.addEventListener("abort", () => {
				sawAbort = true;
			});
			return new Promise((resolve, reject) => {
				options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				clock.setTimeout(() => resolve({ exitCode: 0 }), 60000);
			});
		},
	};
	const ops = createWatchdogOperations({
		base,
		via: "tool",
		clock,
		resolveIdle: () => ({ idleTimeoutSec: 10, warnBeforeSec: 5 }),
		onAudit: (event) => audits.push(event),
		onEvent: (event) => events.push(event),
	});
	const promise = ops.exec("sleep 999", "/tmp/proj", {
		onData: (data) => chunks.push(String(data)),
	});
	await new Promise((resolve) => setTimeout(resolve, 0));
	clock.advance(5100);
	assert.equal(events.length, 1);
	assert.equal(events[0].kind, "bash-idle-warn");
	assert.match(chunks.join(""), new RegExp(IDLE_WARN_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	clock.advance(5000);
	const result = await promise;
	assert.equal(sawAbort, true);
	assert.deepEqual(result, { exitCode: IDLE_EXIT_CODE });
	const emitted = chunks.join("");
	assert.match(emitted, IDLE_KILL_RE);
	assert.doesNotMatch(emitted, /Command timed out after/);
	assert.equal(audits.length, 2);
	assert.deepEqual(
		audits.map((event) => event.kind),
		["bash-idle-warn", "bash-idle-kill"],
	);
	assert.equal(audits[1].exitCode, 137);
	assert.equal(audits[1].via, "tool");
	assert.equal(audits[1].cwd, "/tmp/proj");
	assert.equal(events[1].kind, "bash-idle-kill");
});

test("watchdog：onData 输出不断触 touch ⇒ 长任务不被 idle 杀；外层 abort 原样抛 aborted 不误报 137", async () => {
	const clock = createFakeClock();
	const base = {
		async exec(_command, _cwd, options) {
			return new Promise((resolve, reject) => {
				let count = 0;
				const tick = clock.setTimeout(function onTick() {
					if (options.signal.aborted) {
						reject(new Error("aborted"));
						return;
					}
					count += 1;
					options.onData(Buffer.from(`tick ${count}\n`));
					if (count >= 30) {
						resolve({ exitCode: 0 });
						return;
					}
					clock.setTimeout(onTick, 1000);
				}, 1000);
				void tick;
				options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		},
	};
	const ops = createWatchdogOperations({
		base,
		via: "tool",
		clock,
		resolveIdle: () => ({ idleTimeoutSec: 3, warnBeforeSec: 1 }),
		onAudit: () => {
			throw new Error("不应落 idle 审计");
		},
	});
	const chunks = [];
	const result = await (async () => {
		const promise = ops.exec("long-output", "/tmp", { onData: (data) => chunks.push(String(data)) });
		for (let i = 0; i < 30; i += 1) clock.advance(1000);
		return promise;
	})();
	assert.deepEqual(result, { exitCode: 0 });
	assert.match(chunks.join(""), /tick 30/);

	// 外层 abort：即使 idle 计时器还在，也原样抛 aborted，不写 idle-kill、不返回 137
	const abortAudits = [];
	const pendingBase = {
		async exec(_command, _cwd, options) {
			return new Promise((_resolve, reject) => {
				options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		},
	};
	const ops2 = createWatchdogOperations({
		base: pendingBase,
		via: "tool",
		clock,
		resolveIdle: () => ({ idleTimeoutSec: 10, warnBeforeSec: 5 }),
		onAudit: (event) => abortAudits.push(event),
	});
	const outer = new AbortController();
	const promise = ops2.exec("sleep 999", "/tmp", { onData: () => {}, signal: outer.signal });
	await new Promise((resolve) => setTimeout(resolve, 0));
	outer.abort();
	await assert.rejects(promise, /aborted/);
	assert.deepEqual(abortAudits, []);
});

test("watchdog：IDLE_KILL_RE 只认 idle-kill 文案，不误伤 idle-warn / 墙钟 timeout 文案", () => {
	const info = { idleTimeoutSec: 10, warnBeforeSec: 5, silentSec: 10 };
	const warn = formatIdleWarnText(info);
	const kill = formatIdleKillText(info);
	assert.equal(IDLE_KILL_RE.test(kill), true);
	assert.equal(IDLE_KILL_RE.test(warn), false);
	assert.equal(IDLE_KILL_RE.test("Command timed out after 10 seconds"), false);
	assert.match(formatIdleRecoveryNote(), /idle/);
	assert.match(formatIdleRecoveryNote(), /137/);
	assert.doesNotMatch(formatIdleRecoveryNote(), /Command timed out/);
});
