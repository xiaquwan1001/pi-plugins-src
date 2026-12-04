import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import piNightly, {
	DEFAULTS,
	hmToMin,
	isWeekend,
	phaseFor,
	render,
	slugFor,
	timesFor,
	inChildProcess,
} from "../extensions/nightly.ts";
import { createHost } from "./harness.mjs";

// ---------------------------------------------------------------- 时刻解析

test("hmToMin: 正常/边界/非法", () => {
	assert.equal(hmToMin("23:00"), 1380);
	assert.equal(hmToMin("09:05"), 545);
	assert.equal(hmToMin("24:00"), 1440);
	assert.equal(hmToMin("24:01"), null);
	assert.equal(hmToMin("23:60"), null);
	assert.equal(hmToMin("abc"), null);
	assert.equal(hmToMin(""), null);
});

test("isWeekend: 周五/周六为周末（断电 24:00 那两晚）", () => {
	assert.equal(isWeekend(new Date(2026, 11, 4)), true); // 周五
	assert.equal(isWeekend(new Date(2026, 11, 5)), true); // 周六
	assert.equal(isWeekend(new Date(2026, 11, 6)), false); // 周日
	assert.equal(isWeekend(new Date(2026, 11, 3)), false); // 周四
});

test("timesFor: 平日与周末两套时刻，非法字段回退默认", () => {
	const weekday = timesFor(DEFAULTS, new Date(2026, 11, 3));
	assert.deepEqual(
		{ notify: weekday.notify, finalize: weekday.finalize, hardstop: weekday.hardstop, breakAt: weekday.breakAt },
		{ notify: 1380, finalize: 1390, hardstop: 1400, breakAt: "23:30" },
	);
	const weekend = timesFor(DEFAULTS, new Date(2026, 11, 4));
	assert.deepEqual(
		{ finalize: weekend.finalize, hardstop: weekend.hardstop, breakAt: weekend.breakAt },
		{ finalize: 1425, hardstop: 1435, breakAt: "24:00" },
	);
	const broken = timesFor({ ...DEFAULTS, notify: "oops", finalize: "99:99" }, new Date(2026, 11, 3));
	assert.equal(broken.notify, 1380);
	assert.equal(broken.finalize, 1390);
});

test("phaseFor: 四段边界（含硬截断优先于催办）", () => {
	const t = { notify: 1380, finalize: 1390, hardstop: 1400, breakAt: "23:30", breakMin: 1410 };
	assert.equal(phaseFor(1379, t), "preview");
	assert.equal(phaseFor(1380, t), "notify");
	assert.equal(phaseFor(1389, t), "notify");
	assert.equal(phaseFor(1390, t), "finalize");
	assert.equal(phaseFor(1400, t), "hardstop");
	assert.equal(phaseFor(1500, t), "hardstop");
});

test("render: 只替换已知占位符", () => {
	assert.equal(render("【{notify}】断电 {break}，{unknown}", { notify: "23:00", break: "23:30" }), "【23:00】断电 23:30，{unknown}");
});

test("slugFor: home 单列，路径取末段", () => {
	assert.equal(slugFor(homedir()), "home");
	assert.equal(slugFor("/home/xuqianhui/lobcorp-remake-rs"), "lobcorp-remake-rs");
});

test("inChildProcess: 子代理标记全部识别", () => {
	const saved = { ...process.env };
	try {
		for (const key of ["PI_SUBAGENT_CHILD", "PI_SUBAGENT_DEPTH", "PI_FABRIC_DEPTH", "PI_FABRIC_AGENT_NAME"]) delete process.env[key];
		assert.equal(inChildProcess(), false);
		process.env.PI_SUBAGENT_CHILD = "1";
		assert.equal(inChildProcess(), true);
		delete process.env.PI_SUBAGENT_CHILD;
		process.env.PI_SUBAGENT_DEPTH = "2";
		assert.equal(inChildProcess(), true);
	} finally {
		process.env = saved;
	}
});

// ---------------------------------------------------------------- 端到端：注入 + 幂等 + 副作用

function atLocal(y, m, d, hh, mm) {
	return new Date(y, m - 1, d, hh, mm).getTime();
}

test("session_start 落在 notify：注入一次、写 wake、不重复（不碰续轮开关：那是 agent 的权利）", async () => {
	const savedNow = process.env.PI_NIGHTLY_NOW_MS;
	process.env.PI_NIGHTLY_NOW_MS = String(atLocal(2026, 12, 3, 23, 5)); // 周四 23:05
	const host = createHost(piNightly, { immediate: true, cwd: "/tmp/proj-alpha" });
	try {
		await host.call("session_start");

		assert.equal(host.sent.length, 1, "应只注入一条");
		assert.match(host.sent[0].text, /夜间收尾/);
		assert.match(host.sent[0].text, /23:30/); // 平日断电时刻来自 nightly.json 默认
		assert.deepEqual(host.sent[0].options, { deliverAs: "followUp" });

		// notify 阶段不再替 agent 关续轮开关（2026-12-05：只有 hardstop 才强制关闭）
		assert.equal(existsSync(join(host.dir, "state", "loop-core")), false, "不应再写 loop-core 的内部状态");

		const wakeFile = join(host.dir, "state", "nightly", "wake", "proj-alpha.json");
		const wake = JSON.parse(readFileSync(wakeFile, "utf8"));
		assert.equal(wake.status, "unknown", "notify 只证明「还活着」，不应替 agent 决定明天要做什么");
		assert.equal(wake.cwd, "/tmp/proj-alpha");

		// 再跑一次同一个 tick：已 markDone，不得重复注入
		await host.call("session_start");
		assert.equal(host.sent.length, 1, "同一会话同一阶段只能投一次");
	} finally {
		host.cleanup();
		if (savedNow === undefined) delete process.env.PI_NIGHTLY_NOW_MS;
		else process.env.PI_NIGHTLY_NOW_MS = savedNow;
	}
});

test("硬截断阶段：新会话也会收到「立即停」", async () => {
	const savedNow = process.env.PI_NIGHTLY_NOW_MS;
	process.env.PI_NIGHTLY_NOW_MS = String(atLocal(2026, 12, 3, 23, 25)); // 周四 23:25 > 23:20
	const host = createHost(piNightly, { immediate: true, cwd: "/tmp/proj-beta" });
	try {
		await host.call("session_start");
		assert.equal(host.sent.length, 1);
		assert.match(host.sent[0].text, /硬截断/);
	} finally {
		host.cleanup();
		if (savedNow === undefined) delete process.env.PI_NIGHTLY_NOW_MS;
		else process.env.PI_NIGHTLY_NOW_MS = savedNow;
	}
});

test("子代理进程：完全不注册（不发消息、不写心跳）", async () => {
	const saved = process.env.PI_SUBAGENT_CHILD;
	process.env.PI_SUBAGENT_CHILD = "1";
	const host = createHost(piNightly, { immediate: true });
	try {
		await host.call("session_start");
		assert.equal(host.sent.length, 0);
		assert.deepEqual(Object.keys(host.registrations.tools), [], "子代理不该拿到 night_wake");
		assert.deepEqual(Object.keys(host.registrations.events), [], "子代理不该挂任何事件");
	} finally {
		host.cleanup();
		if (saved === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = saved;
	}
});

test("白天预览阶段：不注入任何东西", async () => {
	const savedNow = process.env.PI_NIGHTLY_NOW_MS;
	process.env.PI_NIGHTLY_NOW_MS = String(atLocal(2026, 12, 3, 14, 0));
	const host = createHost(piNightly, { immediate: true, cwd: "/tmp/proj-gamma" });
	try {
		await host.call("session_start");
		assert.equal(host.sent.length, 0);
		assert.equal(existsSync(join(host.dir, "state", "nightly", "wake", "proj-gamma.json")), false);
		assert.equal(host.status["pi-nightly"], "night 23:00");
	} finally {
		host.cleanup();
		if (savedNow === undefined) delete process.env.PI_NIGHTLY_NOW_MS;
		else process.env.PI_NIGHTLY_NOW_MS = savedNow;
	}
});

test("night_wake: need-followup / done 两种登记", async () => {
	const host = createHost(piNightly, { immediate: true, cwd: "/tmp/proj-delta" });
	try {
		await host.call("session_start");
		const need = await host.tool("night_wake", { tomorrow: "把战斗数值表迁完" });
		assert.match(need.content[0].text, /明早拉起/);
		const file = join(host.dir, "state", "nightly", "wake", "proj-delta.json");
		assert.equal(JSON.parse(readFileSync(file, "utf8")).status, "need-followup");
		assert.equal(JSON.parse(readFileSync(file, "utf8")).note, "把战斗数值表迁完");

		const done = await host.tool("night_wake", { done: true });
		assert.match(done.content[0].text, /不拉起/);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).status, "done");
	} finally {
		host.cleanup();
	}
});
