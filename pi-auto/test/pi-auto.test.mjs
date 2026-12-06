// pi-auto 门禁：开关语义、续轮不丢别人的草稿、无轮次上限、abort/error 走 mailbox 轻推、
// retired 当天不再拉起、正常退出才删状态。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import register, {
	bgIndexPath,
	HANDOFF_DEFAULT_AT,
	handoffContinuationText,
	handoffCoolingDown,
	handoffMode,
	handoffNudgeText,
	handoffStage,
	handoffThreshold,
	IDLE_NUDGE_DEFAULT_MS,
	idleNudgeDelay,
	idleNudgeMax,
	idleNudgeMs,
	idleNudgeText,
	mechanicalBrief,
	checkTodayWrite,
	continuationText,
	describeSchedule,
	enqueueMailbox,
	inChildProcess,
	isBootSession,
	mailboxRoot,
	MAX_TIMER_MS,
	parseAfter,
	readJobs,
	readPlan,
	scheduleSlackMin,
	readTimers,
	renewBrief,
	renewCap,
	planFile,
	parseWhen,
	procStartTime,
	retire,
	retiredFile,
	retiredToday,
	jobFingerprint,
	localDate,
	slugFor,
	configPath,
	readConfig,
	envDefaultOn,
	initialKeepAlive,
	daemonUnit,
	firstRunNotice,
	probeDaemon,
	statePath,
	timersPath,
	timersReqDir,
	todayHash,
	updatePlan,
	writeJobs,
	writeTimers,
} from "../extensions/pi-auto.ts";

function createHost({
	boot = true,
	cwd = "/tmp/proj-a",
	sessionId = "sess-1",
	// 复用已有状态根（改会话回归：同一 pid、同一状态根，重新实例化扩展 = 第二次 boot）。
	dir: reuseDir = null,
	// 默认写成「首装已发生、defaultOn=false」：老用例靠显式 on 才续轮。
	// firstRun=true = 完全没安装过（要验首装默认开）；defaultOn 可单独覆盖。
	firstRun = false,
	defaultOn = false,
	daemonState = "ok",
	// 打断/错误轻推的等待时长（默认 5ms：用例不等真时间）
	nudgeDelayMs = "5",
} = {}) {
	// 单测可能在「子代理宿主」里跑（orchestration 会注入 PI_SUBAGENT_*）：本仓扩展在子进程里
	// **故意不注册**，所以先把这些判据清掉，让用例测的是宿主会话形态；子进程判据本身有专测。
	for (const key of [
		"PI_SUBAGENT_CHILD",
		"PI_SUBAGENT_PARENT_SESSION",
		"PI_SUBAGENT_DEPTH",
		"PI_FABRIC_DEPTH",
		"PI_FABRIC_AGENT_NAME",
		"PI_ASYNC_NATIVE_RUNNER",
	]) {
		delete process.env[key];
	}
	const dir = reuseDir ?? mkdtempSync(join(tmpdir(), "pi-auto-"));
	if (reuseDir) mkdirSync(dir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.PI_AUTO_STATE_DIR = join(dir, "state", "auto");
	process.env.PI_MAILBOX_DIR = join(dir, "mailbox");
	delete process.env.PI_AUTO_MAILBOX_DIR;
	process.env.PI_AUTO_NUDGE_DELAY_MS = nudgeDelayMs;
	// 离线自测：不碰真 systemctl（ok/missing 两种都要能造）
	process.env.PI_AUTO_DAEMON_STATE = daemonState;
	if (!firstRun) {
		mkdirSync(process.env.PI_AUTO_STATE_DIR, { recursive: true });
		writeFileSync(
			join(process.env.PI_AUTO_STATE_DIR, "config.json"),
			`${JSON.stringify(
				{
					version: 1,
					installedAt: new Date(0).toISOString(),
					defaultOn,
					daemonRemindedAt: new Date(0).toISOString(),
					daemonOk: true,
				},
				null,
				2,
			)}\n`,
		);
	}
	if (boot) process.env.PI_AUTO_SESSION_ID = "pi-auto-proj-a-1";
	else {
		delete process.env.PI_AUTO_SESSION_ID;
		delete process.env.PI_BOOT_SESSION_ID;
		delete process.env.PI_RUN_DIR;
	}

	const events = {};
	const tools = {};
	const commands = {};
	const status = {};
	const notifies = [];
	const sent = [];
	const usage = { percent: null };
	const api = {
		registerTool: (def) => (tools[def.name] = def),
		registerCommand: (name, def) => (commands[name] = def),
		on: (event, handler) => ((events[event] ??= []).push(handler), undefined),
		sendUserMessage: (text, opts) => {
			sent.push({ text, opts });
			return Promise.resolve();
		},
	};
	const ctx = {
		cwd,
		mode: "tui",
		sessionManager: { getSessionId: () => sessionId, getCwd: () => cwd },
		ui: { setStatus: (k, v) => (status[k] = v), notify: (text, level) => notifies.push({ text, level }) },
		isIdle: () => true,
		getContextUsage: () =>
			usage.percent === null
				? { tokens: null, contextWindow: 200_000, percent: null }
				: { tokens: Math.round((200_000 * usage.percent) / 100), contextWindow: 200_000, percent: usage.percent },
	};
	const setPercent = (p) => {
		usage.percent = p;
	};
	register(api);

	const emit = async (event, payload = {}) => {
		const results = [];
		for (const h of events[event] ?? []) results.push(await h(payload, ctx));
		return results[0];
	};

	return {
		dir,
		ctx,
		tools,
		commands,
		status,
		sent,
		setPercent,
		notifies,
		emit,
		callTool: (name, args) => tools[name].execute("call-1", args, undefined, undefined, ctx),
		boot: () => emit("session_start", {}),
		settle: (outcome = "completed", entries = []) => emit("agent_before_settle", { outcome, entries }),
		settled: (aborted = false) => emit("agent_settled", { aborted }),
		turnEnd: (outcome = "completed") => emit("turn_end", { outcome }),
		shutdown: (reason = "quit") => emit("session_shutdown", { reason }),
		state: () => JSON.parse(readFileSync(statePath(process.pid), "utf8")),
		audit: () => (existsSync(join(dir, "state", "auto", "audit.log")) ? readFileSync(join(dir, "state", "auto", "audit.log"), "utf8") : ""),
		inbox: () => {
			const real = join(mailboxRoot(), "inbox", String(process.pid));
			return existsSync(real) ? readdirSync(real).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(real, f), "utf8"))) : [];
		},
		cleanup: ({ keepFiles = false } = {}) => {
			// 先发 session_shutdown：把本 host 的 idle/计时器/轮询句柄同步清掉。
			// 不清的话，前一个用例的 20ms 级 idle 句柄会在后面的用例里继续 writeState（同 pid）
			// ⇒ 串测试地互相覆盖状态（关掉前只影响测试，但这是真实的存在长句柄问题）。
			void emit("session_shutdown", { reason: "quit" }).catch(() => undefined);
			delete process.env.PI_CODING_AGENT_DIR;
			delete process.env.PI_AUTO_STATE_DIR;
			delete process.env.PI_MAILBOX_DIR;
			delete process.env.PI_AUTO_SESSION_ID;
			delete process.env.PI_AUTO_NUDGE_DELAY_MS;
			delete process.env.PI_AUTO_NUDGE_MAX;
			delete process.env.PI_AUTO_NUDGE_ON_ABORT;
			delete process.env.PI_AUTO_BG_POLL_MS;
			delete process.env.PI_AUTO_TIMER_POLL_MS;
			delete process.env.PI_AUTO_ACTIVITY_TOUCH_MS;
			delete process.env.PI_AUTO_IDLE_NUDGE;
			delete process.env.PI_AUTO_IDLE_NUDGE_MAX;
			delete process.env.PI_AUTO_HANDOFF;
			delete process.env.PI_AUTO_HANDOFF_AT;
			delete process.env.PI_AUTO_HANDOFF_COOLDOWN_MS;
			delete process.env.PI_AUTO_DAEMON_STATE;
			delete process.env.PI_AUTO_DEFAULT_ON;
			delete process.env.PI_AUTO_SKIP_DAEMON_CHECK;
			delete process.env.PI_BOOT_SESSION_ID;
			delete process.env.PI_RUN_DIR;
			// keepFiles：把状态根留给「第二次 boot」的 host（跨会话回归）；最后一个 host 负责删。
			if (!keepFiles) rmSync(dir, { recursive: true, force: true });
		},
	};
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("子代理 / async runner 进程不参与", () => {
	const saved = { ...process.env };
	try {
		process.env.PI_SUBAGENT_PARENT_SESSION = "parent-1";
		assert.equal(inChildProcess(), true);
		delete process.env.PI_SUBAGENT_PARENT_SESSION;
		process.env.PI_ASYNC_NATIVE_RUNNER = "1";
		assert.equal(inChildProcess(), true);
	} finally {
		process.env = saved;
	}
});

test("默认开关：首装默认开；托管会话恒开；显式 defaultOn=false 的手开会话关", async () => {
	assert.equal(isBootSession({}), false);
	assert.equal(isBootSession({ PI_AUTO_SESSION_ID: "x" }), true);
	assert.equal(isBootSession({ PI_BOOT_SESSION_ID: "x" }), true);

	const booted = createHost({ boot: true });
	try {
		await booted.boot();
		assert.equal(booted.state().keepAlive, true);
		assert.equal(booted.status["pi-auto"], "auto on");
	} finally {
		booted.cleanup();
	}

	const manual = createHost({ boot: false, cwd: "/tmp/manual", defaultOn: false });
	try {
		await manual.boot();
		assert.equal(manual.state().keepAlive, false);
		assert.equal(await manual.settle("completed"), undefined, "off 时不得续轮");
	} finally {
		manual.cleanup();
	}
});

test("首装：auto 默认开（不再是 off），并写出 defaultOn=true 的配置", async () => {
	const host = createHost({ boot: false, cwd: "/tmp/first-run", firstRun: true, daemonState: "ok" });
	try {
		await host.boot();
		assert.equal(host.state().keepAlive, true, "首次安装后手开会话也默认 on");
		assert.match(host.status["pi-auto"], /^auto on$/, "底栏不得再显示 auto off");
		const cfg = JSON.parse(readFileSync(configPath(), "utf8"));
		assert.equal(cfg.defaultOn, true);
		assert.ok(cfg.installedAt);
		assert.equal(cfg.daemonOk, true);
		// 守护进程齐全：不弹首次提醒
		assert.equal(host.notifies.length, 0);
		assert.equal(readConfig().daemonRemindedAt, null);
	} finally {
		host.cleanup();
	}
});

test("首装：守护进程缺位只提醒一次（第二次会话起不再提），底栏常驻 svc!", async () => {
	const host = createHost({ boot: false, cwd: "/tmp/first-run-svc", firstRun: true, daemonState: "missing" });
	try {
		await host.boot();
		assert.equal(host.notifies.length, 1, "首次要提醒一次");
		assert.match(host.notifies[0].text, /首次提醒/);
		assert.match(host.notifies[0].text, /未安装/);
		assert.match(host.notifies[0].text, /pi-auto service install/);
		assert.equal(host.notifies[0].level, "warning");
		assert.equal(host.status["pi-auto"], "auto on svc!");
		assert.ok(readConfig().daemonRemindedAt, "提醒过要落盘");

		// 同一状态目录再开一次会话：体检照做，但不再提醒
		await host.boot();
		assert.equal(host.notifies.length, 1, "提醒只发首次");
		assert.equal((host.audit().match(/"kind":"first-run-notice"/g) ?? []).length, 1);
		assert.match(host.audit(), /"kind":"daemon-probe"/);
	} finally {
		host.cleanup();
	}
});

test("纯函数：envDefaultOn / initialKeepAlive / probeDaemon / firstRunNotice", () => {
	assert.equal(envDefaultOn({}), true);
	for (const v of ["0", "off", "false", "no", "NO"]) assert.equal(envDefaultOn({ PI_AUTO_DEFAULT_ON: v }), false, v);
	assert.equal(envDefaultOn({ PI_AUTO_DEFAULT_ON: "1" }), true);

	const cfg = { version: 1, installedAt: "x", defaultOn: true, daemonRemindedAt: null, daemonOk: null };
	assert.equal(initialKeepAlive(cfg, true), true, "托管会话恒开，不看 defaultOn");
	assert.equal(initialKeepAlive(cfg, false), true);
	assert.equal(initialKeepAlive({ ...cfg, defaultOn: false }, false), false);
	assert.equal(initialKeepAlive(null, false), true, "没有配置 = 首次运行 = 开");
	// env 是这个会话的显式覆盖，优先于配置
	assert.equal(initialKeepAlive({ ...cfg, defaultOn: false }, false, { PI_AUTO_DEFAULT_ON: "1" }), true);
	assert.equal(initialKeepAlive(cfg, false, { PI_AUTO_DEFAULT_ON: "0" }), false);
	assert.equal(initialKeepAlive(cfg, true, { PI_AUTO_DEFAULT_ON: "0" }), true, "托管会话 env 也不能关");

	const okRun = () => ({ ok: true, out: "enabled\nactive" });
	const parsedOk = probeDaemon((args) => ({ ok: true, out: args[0] === "is-enabled" ? "enabled" : "active" }));
	assert.deepEqual(parsedOk, { installed: true, enabled: true, active: true, ok: true });

	const missing = probeDaemon((args) => ({
		ok: false,
		out:
			args[0] === "is-enabled"
				? "Failed to get unit file state for pi-auto.service: No such file or directory"
				: "inactive",
	}));
	assert.deepEqual(missing, { installed: false, enabled: false, active: false, ok: false });

	const disabled = probeDaemon((args) => ({ ok: args[0] === "is-active", out: args[0] === "is-enabled" ? "disabled" : "active" }));
	assert.equal(disabled.ok, false);
	assert.equal(disabled.installed, true);
	assert.equal(disabled.enabled, false);
	assert.equal(disabled.active, true);

	assert.equal(firstRunNotice(cfg, { installed: true, enabled: true, active: true, ok: true }), "", "齐全就不提");
	assert.match(firstRunNotice(cfg, missing), /未安装/);
	assert.match(firstRunNotice(cfg, disabled), /未启用/);
	assert.equal(firstRunNotice({ ...cfg, daemonRemindedAt: "2026-12-05T00:00:00Z" }, missing), "", "提醒过就不再提");
	// unit 名可换（非 systemd 部署 / 多实例）：底栏与首访提醒不能永远写死 pi-auto.service
	assert.equal(daemonUnit({}), "pi-auto.service");
	assert.equal(daemonUnit({ PI_AUTO_DAEMON_UNIT: "  pi-auto-2.service " }), "pi-auto-2.service");
	void okRun;
});

test("不做 loop：开关 on 的 settle 不 continue，只排一次 idle 轻推（默认 5m）", async () => {
	const host = createHost();
	try {
		await host.boot();
		assert.equal(idleNudgeMs({}), IDLE_NUDGE_DEFAULT_MS);
		assert.equal(idleNudgeMs({}), 5 * 60_000);
		const other = { type: "custom_message", customType: "other-ext", content: "别的扩展的草稿", display: false };
		const first = await host.settle("completed", [other]);
		assert.equal(first, undefined, "settle 不许再 continue（不做 loop）");
		assert.equal(host.state().rounds, 1);
		assert.ok(host.state().idleDueAt, "要排一次 idle 轻推");
		assert.match(host.audit(), /"kind":"idle-armed"/);
		assert.equal(host.inbox().length, 0, "没到点不许推");

		await host.settle("completed");
		assert.equal(host.state().rounds, 2);
	} finally {
		host.cleanup();
	}
});

test("idle 轻推：到点经 pi-mailbox 推一次，×3 退避、当天最多 3 次后闭嘴", async () => {
	const host = createHost();
	try {
		process.env.PI_AUTO_IDLE_NUDGE = "20ms";
		process.env.PI_AUTO_IDLE_NUDGE_MAX = "3";
		await host.boot();
		await host.settle("completed");
		for (let i = 0; i < 200 && host.inbox().length === 0; i += 1) await sleep(20);
		assert.equal(host.inbox().length, 1, "idle 到点应推一次");
		assert.match(host.inbox()[0].text, /idle 轻推 1\/3/);
		assert.equal(host.state().idleNudges, 1);
		assert.match(host.audit(), /idle-nudge/);
		for (let i = 0; i < 400 && host.inbox().length < 3; i += 1) await sleep(30);
		assert.equal(host.inbox().length, 3);
		await sleep(300);
		assert.equal(host.inbox().length, 3, "当天次数用尽后必须闭嘴（不做 loop）");
		assert.match(host.audit(), /idle-exhausted/);
	} finally {
		host.cleanup();
	}
});

test("idle 轻推可关；有计时器等等待件时不叠推；重新 on 重置当天次数", async () => {
	const host = createHost();
	try {
		process.env.PI_AUTO_IDLE_NUDGE = "0";
		await host.boot();
		await host.settle("completed");
		assert.match(host.audit(), /idle-off/);
		assert.equal(host.state().idleDueAt ?? null, null);

		delete process.env.PI_AUTO_IDLE_NUDGE;
		await host.callTool("auto_timer", { action: "set", after: "1h", note: "等批" });
		await host.settle("completed");
		assert.match(host.audit(), /timer-wait/);
		assert.equal(host.state().idleDueAt ?? null, null, "有等待件就不排 idle");

		// 新证据（计时器到点）与人工重新 on 都把当天次数归零
		await host.callTool("auto_switch", { action: "on" });
		assert.match(host.audit(), /idle-reset/);
	} finally {
		host.cleanup();
	}
});

test("idle 纯函数：时长解析、上限、退避阶梯", () => {
	assert.equal(idleNudgeMs({ PI_AUTO_IDLE_NUDGE: "90s" }), 90_000);
	assert.equal(idleNudgeMs({ PI_AUTO_IDLE_NUDGE: "25m" }), 25 * 60_000);
	assert.equal(idleNudgeMs({ PI_AUTO_IDLE_NUDGE: "off" }), 0);
	assert.equal(idleNudgeMs({ PI_AUTO_IDLE_NUDGE: "乱写" }), IDLE_NUDGE_DEFAULT_MS);
	assert.equal(idleNudgeMax({}), 3);
	assert.equal(idleNudgeMax({ PI_AUTO_IDLE_NUDGE_MAX: "0" }), 0);
	assert.equal(idleNudgeDelay(0, 1_000, 3), 1_000);
	assert.equal(idleNudgeDelay(1, 1_000, 3), 3_000);
	assert.equal(idleNudgeDelay(2, 1_000, 3), 9_000);
	assert.equal(idleNudgeDelay(3, 1_000, 3), null, "用尽＝null（不再排）");
	assert.equal(idleNudgeDelay(0, 0, 3), null);
	assert.match(idleNudgeText(2, 3, 15), /idle 轻推 2\/3/);
	assert.match(idleNudgeText(2, 3, 15), /15 分钟/);
	assert.match(handoffNudgeText(36, 35, 1), /交接线/);
	assert.match(handoffNudgeText(36, 35, 2), /升级/);
});

test("agent 自己 off = 收工：写 retired、不再续轮、退出删状态（服务当天不再拉起）", async () => {
	const host = createHost({ cwd: "/tmp/proj-off" });
	try {
		await host.boot();
		assert.equal(await host.settle("completed"), undefined, "不做 loop：settle 不续轮");
		const off = await host.callTool("auto_switch", { action: "off", note: "做完了" });
		assert.match(off.content[0].text, /keepAlive=false/);
		assert.equal(host.state().keepAlive, false);
		assert.equal(await host.settle("completed"), undefined);
		assert.equal(retiredToday("/tmp/proj-off"), true);
		assert.match(readFileSync(retiredFile("/tmp/proj-off"), "utf8"), /做完了/);
		host.shutdown("quit");
		assert.equal(existsSync(statePath(process.pid)), false);
	} finally {
		host.cleanup();
	}
});

test("retired 文件会让会话在下一轮自动 off（服务外部收工不靠 kill）", async () => {
	const host = createHost({ cwd: "/tmp/proj-retired" });
	try {
		await host.boot();
		retire("/tmp/proj-retired", "pi-auto done");
		assert.equal(await host.settle("completed"), undefined, "retired 后不得续轮");
		assert.equal(host.state().keepAlive, false);
		assert.match(host.audit(), /"by":"retired"/);
	} finally {
		host.cleanup();
	}
});

test("aborted（人按 Esc / 宿主 abort）不轻推：这是「停」的信号", async () => {
	const host = createHost({ cwd: "/tmp/proj-aborted" });
	try {
		await host.boot();
		const before = host.inbox().length;
		// 模拟宿主直接进 agent_settled（aborted run 跳过 before_settle）
		await host.settled(true);
		await sleep(60);
		assert.equal(host.inbox().length, before, "aborted 默认不轻推（否则按 Esc → 15s 后又被推回去）");
		assert.match(host.audit(), /"kind":"nudge-skip","reason":"aborted"/);
		// 计数器清零：人就在键盘前，不能算失败退避
		await host.settle("aborted");
		await host.settled(true);
		await sleep(60);
		assert.equal(host.inbox().length, before);
	} finally {
		host.cleanup();
	}
});

test("aborted 会作废已经排着的错误轻推（人回来接手就不该再响）", async () => {
	const host = createHost({ cwd: "/tmp/proj-abort-cancel", nudgeDelayMs: "400" });
	try {
		await host.boot();
		const before = host.inbox().length;
		await host.settle("error");
		await host.settled(false); // 排一次 400ms 后的错误轻推
		assert.match(host.audit(), /"kind":"nudge-scheduled"/);
		await host.settled(true); // 人按 Esc
		await sleep(600);
		assert.equal(host.inbox().length, before, "排着的轻推必须被取消");
		assert.match(host.audit(), /"kind":"nudge-cancelled","reason":"aborted"/);
	} finally {
		host.cleanup();
	}
});

test("错误轻推有上限（PI_AUTO_NUDGE_MAX，默认 3），用尽即闭嘴", async () => {
	const host = createHost({ cwd: "/tmp/proj-nudge-max", nudgeDelayMs: "0" });
	try {
		await host.boot();
		const before = host.inbox().length;
		for (let i = 0; i < 6; i += 1) {
			await host.settle("error");
			await host.settled(false);
			await sleep(30);
		}
		assert.equal(host.inbox().length - before, 3, "第 4 次起不再推");
		assert.match(host.audit(), /"kind":"nudge-exhausted"/);
		// completed 轮会重置计数
		await host.turnEnd("completed");
		await host.settle("error");
		await host.settled(false);
		await sleep(30);
		assert.equal(host.inbox().length - before, 4, "completed 之后重新起算");
	} finally {
		host.cleanup();
	}
});

test("保持 on 的会话退出时保留状态文件（服务据此判崩溃重启）", async () => {
	const host = createHost({ cwd: "/tmp/proj-crash" });
	try {
		await host.boot();
		host.shutdown("quit");
		assert.equal(existsSync(statePath(process.pid)), true);
		const st = host.state();
		assert.equal(st.keepAlive, true);
		assert.equal(st.boot, true);
		assert.equal(st.slug, "tmp-proj-crash");
	} finally {
		host.cleanup();
	}
});

test("error / aborted 不在 settle 里硬续轮，改走 pi-mailbox 文件轻推（有界退避）", async () => {
	const host = createHost({ cwd: "/tmp/proj-flaky" });
	try {
		await host.boot();
		const before = host.inbox().length;
		assert.equal(await host.settle("error"), undefined, "error 不直接 continue");
		await host.settled(false);
		await sleep(60);
		const after = host.inbox();
		assert.ok(after.length > before, "应通过 mailbox inbox 留下一条轻推");
		assert.match(after.at(-1).text, /轻推/);
		assert.match(after.at(-1).text, /上游\/工具错误/);
		assert.match(host.audit(), /"kind":"nudge-enqueued"/);

		// completed 轮会重置退避计数
		await host.turnEnd("completed");
		await host.settle("completed");
	} finally {
		host.cleanup();
	}
});

test("/auto 命令与 status", async () => {
	const host = createHost({ boot: false, cwd: "/tmp/manual-2" });
	try {
		await host.boot();
		await host.commands.auto.handler("on", host.ctx);
		assert.equal(host.state().keepAlive, true);
		const status = await host.callTool("auto_switch", { action: "status" });
		assert.match(status.content[0].text, /keepAlive=true/);
	} finally {
		host.cleanup();
	}
});

test("纯函数：slugFor / continuationText", () => {
	assert.equal(slugFor("/tmp/proj-a"), "tmp-proj-a");
	assert.equal(slugFor("/tmp/a.b@c"), "tmp-a-b-c");
	assert.match(continuationText(3), /续轮 #3/);
});

// ---------------------------------------------------------------- 预约（auto_schedule）
test("parseWhen：一次性认『明天 07:40』『07:40』『+90m』『2026-12-06 07:40』", () => {
	const now = new Date(2026, 11, 5, 22, 15, 0); // 2026-12-05 22:15 本地

	const tomorrow = parseWhen("明天 07:40", now);
	assert.equal(tomorrow.mode, "once");
	assert.equal(tomorrow.at.getFullYear(), 2026);
	assert.equal(tomorrow.at.getMonth(), 11);
	assert.equal(tomorrow.at.getDate(), 6);
	assert.equal(tomorrow.at.getHours(), 7);
	assert.equal(tomorrow.at.getMinutes(), 40);
	assert.equal(tomorrow.time, undefined, "once 不落 time 字段");

	// 只给时刻：今天已过 ⇒ 顺延到明天
	const nextClock = parseWhen("07:40", now);
	assert.equal(nextClock.at.getDate(), 6);
	const sameDay = parseWhen("23:30", now);
	assert.equal(sameDay.at.getDate(), 5);

	const rel = parseWhen("+90m", now);
	assert.equal(rel.at.getTime(), now.getTime() + 90 * 60_000 - now.getSeconds() * 1000);

	const iso = parseWhen("2026-12-06 07:40", now);
	assert.equal(iso.at.getDate(), 6);
	assert.equal(iso.at.getHours(), 7);

	const cjk = parseWhen("明早七点", now);
	assert.equal(cjk.at.getDate(), 6);
	assert.equal(cjk.at.getHours(), 7);
});

test("parseWhen：长期认『每天 07:40』『daily 07:40』并保留 time", () => {
	const now = new Date(2026, 11, 5, 22, 15, 0);
	const daily = parseWhen("每天 07:40", now);
	assert.equal(daily.mode, "recurring");
	assert.equal(daily.time, "07:40");
	assert.equal(daily.at.getDate(), 6, "今天已过点 ⇒ 下一次明天");

	const english = parseWhen("daily 06:30", now, "recurring");
	assert.equal(english.mode, "recurring");
	assert.equal(english.time, "06:30");

	assert.throws(() => parseWhen("明天", now, "recurring"), /具体时刻/);
	assert.throws(() => parseWhen("", now), /不能为空/);
});

test("auto_schedule：add 写 plan.json（once/长期两种 prompt 形状不同）、list、cancel", async () => {
	const host = createHost({ boot: false, cwd: "/tmp/proj-sched" });
	try {
		await host.boot();

		const once = await host.callTool("auto_schedule", {
			action: "add",
			mode: "once",
			when: "明天 07:40",
			prompt: "一次性跑批",
			dir: host.dir,
		});
		assert.equal(once.isError, undefined);
		const planWrite = JSON.parse(readFileSync(planFile(), "utf8"));
		assert.equal(planWrite.version, 2);
		assert.equal(planWrite.schedules.length, 1);
		const s = planWrite.schedules[0];
		assert.equal(s.mode, "once");
		assert.equal(s.prompt, "一次性跑批");
		assert.equal(s.dir, host.dir);
		assert.equal(s.enabled, true);
		assert.equal(s.time, null);
		assert.deepEqual(Object.keys(planWrite.projects), [], "add 不得改 projects");
		assert.ok(s.atEpoch > Math.floor(Date.now() / 1000), "未来时点");
		assert.ok(!existsSync(`${planFile()}.lockdir`), "锁必须释放");

		const recurring = await host.callTool("auto_schedule", {
			action: "add",
			mode: "recurring",
			when: "每天 07:40",
			prompt: "长期需求",
			dir: host.dir,
		});
		assert.equal(recurring.isError, undefined);
		const list = await host.callTool("auto_schedule", { action: "list" });
		assert.match(list.content[0].text, /一次性跑批/);
		assert.match(list.content[0].text, /每天 07:40/);
		assert.match(list.content[0].text, /长期需求/);

		// 两条预约互不影响；长期那条的 prompt 保持原样（不改就不变）
		assert.equal(readPlan().schedules.length, 2);
		const rec = readPlan().schedules.find((x) => x.mode === "recurring");
		assert.equal(rec.prompt, "长期需求");
		assert.equal(rec.time, "07:40");

		// off 暂停 → on 恢复
		const off = await host.callTool("auto_schedule", { action: "off", id: rec.id });
		assert.equal(off.isError, undefined);
		assert.equal(readPlan().schedules.find((x) => x.id === rec.id).enabled, false);

		const cancel = await host.callTool("auto_schedule", { action: "cancel", id: s.id });
		assert.match(cancel.content[0].text, /已取消 1 条/);
		assert.equal(readPlan().schedules.length, 1, "只删指定那条");

		const all = await host.callTool("auto_schedule", { action: "cancel", id: "all" });
		assert.match(all.content[0].text, /已取消 1 条/);
		assert.deepEqual(readPlan().schedules, []);

		const bad = await host.callTool("auto_schedule", { action: "add", prompt: "x", when: "明天 07:40", dir: "/no/such/dir" });
		assert.equal(bad.isError, true);
		const noWhen = await host.callTool("auto_schedule", { action: "add", prompt: "x", mode: "once", dir: host.dir });
		assert.equal(noWhen.isError, true);
		assert.match(noWhen.content[0].text, /when 不能为空|具体时刻/);

		// 状态行带上预约条数
		await host.callTool("auto_schedule", { action: "add", mode: "once", when: "明天 07:40", prompt: "又一条", dir: host.dir });
		const status = await host.callTool("auto_switch", { action: "status" });
		assert.match(status.content[0].text, /预约=1 条/);

		// 没这条 id 时 cancel 必须报错，不能假成功
		const missing = await host.callTool("auto_schedule", { action: "cancel", id: "nope" });
		assert.equal(missing.isError, true);
	} finally {
		host.cleanup();
	}
});

test("describeSchedule / 备注：recurring 显示每天时刻，once 显示绝对时间", () => {
	const rec = describeSchedule({
		id: "sch-1",
		dir: "/tmp/x",
		mode: "recurring",
		prompt: "长期",
		at: "2026-12-06T07:40:00+08:00",
		atEpoch: 1,
		time: "07:40",
		enabled: true,
		createdAt: "2026-12-05T22:00:00+08:00",
		firedAt: null,
		lastFiredDay: null,
	});
	assert.match(rec, /recurring\/on/);
	assert.match(rec, /每天 07:40/);
});

test("预约的迟到窗口：scheduleSlackMin 默认 90、可用 env 覆盖、非法值退回 90", () => {
	assert.equal(scheduleSlackMin({}), 90);
	assert.equal(scheduleSlackMin({ PI_AUTO_SCHED_SLACK_MIN: "15" }), 15);
	assert.equal(scheduleSlackMin({ PI_AUTO_SCHED_SLACK_MIN: "0" }), 0);
	assert.equal(scheduleSlackMin({ PI_AUTO_SCHED_SLACK_MIN: "abc" }), 90);
	assert.equal(scheduleSlackMin({ PI_AUTO_SCHED_SLACK_MIN: "-5" }), 90);
});

test("describeSchedule：错过（missedAt）要比 off 更显眼，并说明迟到窗口", () => {
	const missed = describeSchedule({
		id: "sch-2",
		dir: "/tmp/x",
		mode: "once",
		prompt: "旧任务",
		at: "2026-12-05T07:40:00+08:00",
		atEpoch: 1,
		time: null,
		enabled: false,
		createdAt: "2026-12-05T00:00:00+08:00",
		firedAt: null,
		lastFiredDay: null,
		missedAt: "2026-12-05T09:30:00+08:00",
	});
	assert.match(missed, /once\/错过/);
	assert.match(missed, /迟到超过 90 分钟/);
	assert.match(missed, /on 会重新起算/);
	// 没有 missedAt 时仍是普通 off（阴性控制）
	const off = describeSchedule({
		id: "sch-3",
		dir: "/tmp/x",
		mode: "once",
		prompt: "停用的",
		at: "2026-12-06T07:40:00+08:00",
		atEpoch: 1,
		time: null,
		enabled: false,
		createdAt: "2026-12-05T00:00:00+08:00",
		firedAt: null,
		lastFiredDay: null,
	});
	assert.match(off, /once\/off/);
	assert.ok(!off.includes("错过"));
});

// ---------------------------------------------------------------- 今日补充（auto_today）
test("todayHash 与 lib.sh 的 pi_plan_today_hash 同口径（sha1(prompt + \\n + dir)）", () => {
	// printf '%s\n%s' "只给本项目" "/tmp/proj-a" | sha1sum
	assert.equal(todayHash("只给本项目", "/tmp/proj-a"), "8fbeabd85fa97769ab7e17e501e66488b5ab221c");
	assert.notEqual(todayHash("只给本项目", "/tmp/proj-a"), todayHash("只给本项目", "/tmp/proj-b"));
});

test("checkTodayWrite：本项目直接写；跨项目/广播/覆盖别人要二次确认", () => {
	const today = "2026-12-05";
	const base = { version: 2, today: { date: "", dir: "", prompt: "", hash: "", deliveredTo: [] }, projects: [], schedules: [] };
	assert.equal(checkTodayWrite(base, "/tmp/proj-a", "/tmp/proj-a", "x", today).needsConfirm, false);
	const cross = checkTodayWrite(base, "/tmp/proj-b", "/tmp/proj-a", "x", today);
	assert.equal(cross.needsConfirm, true);
	assert.match(cross.reason, /别的项目/);
	const cast = checkTodayWrite(base, "", "/tmp/proj-a", "x", today);
	assert.equal(cast.needsConfirm, true);
	assert.match(cast.reason, /广播/);

	const busy = {
		version: 2,
		today: { date: today, dir: "/tmp/proj-b", prompt: "别人的补充", hash: "h", deliveredTo: [] },
		projects: [],
		schedules: [],
	};
	const steal = checkTodayWrite(busy, "/tmp/proj-a", "/tmp/proj-a", "x", today);
	assert.equal(steal.needsConfirm, true, "本项目也要拦：会覆盖别的项目今天的补充");
	assert.match(steal.reason, /覆盖/);
	// 同样内容重复写 = 幂等，不用再确认
	assert.equal(checkTodayWrite(busy, "/tmp/proj-b", "/tmp/proj-a", "别人的补充", today).needsConfirm, false);
	// 跨天的旧补充不算占用
	assert.equal(checkTodayWrite({ ...busy, today: { ...busy.today, date: "2020-01-01" } }, "/tmp/proj-a", "/tmp/proj-a", "x", today).needsConfirm, false);
});

test("auto_today：默认作用域=本会话 cwd；跨项目/广播第一次拦截，第二次同参数才生效", async () => {
	const host = createHost({ boot: false, cwd: "/tmp/proj-today" });
	const read = () => JSON.parse(readFileSync(planFile(), "utf8"));
	try {
		await host.boot();

		const own = await host.callTool("auto_today", { action: "set", text: "本项目的补充" });
		assert.equal(own.isError, undefined);
		let plan = read();
		assert.equal(plan.today.dir, "/tmp/proj-today");
		assert.equal(plan.today.prompt, "本项目的补充");
		assert.equal(plan.today.hash, todayHash("本项目的补充", "/tmp/proj-today"));
		assert.deepEqual(plan.today.deliveredTo, []);

		// 本项目换文案：不用确认
		assert.equal((await host.callTool("auto_today", { action: "set", text: "本项目第二版" })).isError, undefined);

		// 跨项目：第一次只拦截，不许落盘
		const cross1 = await host.callTool("auto_today", { action: "set", text: "替别的仓写", dir: "/tmp/proj-other" });
		assert.equal(cross1.isError, true);
		assert.match(cross1.content[0].text, /已拦截/);
		assert.equal(read().today.prompt, "本项目第二版", "拦截时不许写盘");

		// 第二次同参数：生效
		const cross2 = await host.callTool("auto_today", { action: "set", text: "替别的仓写", dir: "/tmp/proj-other" });
		assert.equal(cross2.isError, undefined);
		assert.equal(read().today.dir, "/tmp/proj-other");

		// 改一个字就不认那次确认（确认按 scope+全文绑定）
		const other1 = await host.callTool("auto_today", { action: "set", text: "替别的仓写（改一个字）", dir: "/tmp/proj-other" });
		assert.equal(other1.isError, true, "内容变了要重新确认");

		// 广播同样两次
		const all1 = await host.callTool("auto_today", { action: "set", text: "全体注意", all: true });
		assert.equal(all1.isError, true);
		assert.match(all1.content[0].text, /广播/);
		assert.equal((await host.callTool("auto_today", { action: "set", text: "全体注意", all: true })).isError, undefined);
		plan = read();
		assert.equal(plan.today.dir, "");
		assert.equal(plan.today.prompt, "全体注意");

		const show = await host.callTool("auto_today", { action: "show" });
		assert.match(show.content[0].text, /广播/);
		assert.match(show.content[0].text, /全体注意/);

		// clear 清空广播（本项目视角下会覆盖广播 ⇒ 要确认一次），第二次生效
		assert.equal((await host.callTool("auto_today", { action: "clear" })).isError, true);
		assert.equal((await host.callTool("auto_today", { action: "clear" })).isError, undefined);
		assert.equal(read().today.prompt, "");
		assert.match(host.audit(), /today-set/);
		assert.match(host.audit(), /today-guard/);
	} finally {
		host.cleanup();
	}
});

// ---------------------------------------------------------------- 计时器（auto_timer）
test("parseAfter：认 25m / 90s / 2h / 150分钟 / 1天，拒绝裸数字", () => {
	const now = new Date("2026-12-05T10:00:00+08:00");
	assert.equal(parseAfter("25m", now).toISOString(), new Date("2026-12-05T10:25:00+08:00").toISOString());
	assert.equal(parseAfter("+90s", now).toISOString(), new Date("2026-12-05T10:01:30+08:00").toISOString());
	assert.equal(parseAfter("2h", now).toISOString(), new Date("2026-12-05T12:00:00+08:00").toISOString());
	assert.equal(parseAfter("150分钟", now).toISOString(), new Date("2026-12-05T12:30:00+08:00").toISOString());
	assert.equal(parseAfter("1天", now).toISOString(), new Date("2026-12-06T10:00:00+08:00").toISOString());
	for (const bad of ["25", "", "明天 07:40", "abc"]) assert.throws(() => parseAfter(bad, now));
});

test("auto_timer：set 落盘、list 看得到、cancel 清掉，超过 7 天退回 auto_schedule", async () => {
	const host = createHost();
	try {
		await host.boot();
		const set = await host.callTool("auto_timer", { action: "set", after: "25m", note: "看批" });
		assert.equal(set.isError, undefined);
		assert.equal(readTimers().length, 1);
		assert.match(set.content[0].text, /计时器已排/);
		assert.match(host.audit(), /timer-set/);
		assert.match(host.status["pi-auto"], /^auto on/, "底栏要显示开关态");
		assert.match(host.status["pi-auto"], /tm1@\d{2}:\d{2}/, "底栏要显示排着的计时器数与最早到点");

		const list = await host.callTool("auto_timer", { action: "list" });
		assert.match(list.content[0].text, /本会话计时器（1 个）/);
		assert.match(list.content[0].text, /看批/);

		const far = await host.callTool("auto_timer", { action: "set", after: "8天" });
		assert.equal(far.isError, true);
		assert.match(far.content[0].text, /auto_schedule/);
		assert.ok(MAX_TIMER_MS === 7 * 86_400_000);

		const id = readTimers()[0].id;
		const cancel = await host.callTool("auto_timer", { action: "cancel", id });
		assert.equal(cancel.isError, undefined);
		assert.equal(readTimers().length, 0);
		assert.equal(existsSync(timersPath()), false);
		assert.doesNotMatch(host.status["pi-auto"], /tm\d/, "取消后底栏不再显示计时器");
	} finally {
		host.cleanup();
	}
});

test("计时器排着时 settle 不空转续轮（timer-wait），到点后走 mailbox 叫醒", async () => {
	const host = createHost();
	try {
		await host.boot();
		await host.callTool("auto_timer", { action: "set", after: "1s", note: "到点看读数" });
		const settled = await host.settle("completed");
		assert.equal(settled, undefined, "有计时器等 ⇒ 不该 continue");
		assert.match(host.audit(), /timer-wait/);
		assert.equal(host.inbox().length, 0);

		await sleep(1400);
		const inbox = host.inbox();
		assert.equal(inbox.length, 1);
		assert.match(inbox[0].text, /pi-auto 计时器/);
		assert.match(inbox[0].text, /到点看读数/);
		assert.equal(readTimers().length, 0, "触发后从磁盘清掉");
		assert.match(host.audit(), /timer-fired/);

		// 等待件到了也不续轮（不做 loop）；到点后的下一轮 settle 重新排 idle 轻推
		const next = await host.settle("completed");
		assert.equal(next, undefined);
		assert.match(host.audit(), /"kind":"idle-armed"/);
	} finally {
		host.cleanup();
	}
});

test("auto_timer：同 cwd 默认只留一个（新点替换旧点），stack:true 才并存", async () => {
	const host = createHost();
	try {
		await host.boot();
		await host.callTool("auto_timer", { action: "set", after: "25m", note: "第一次 checkpoint" });
		const second = await host.callTool("auto_timer", { action: "set", after: "40m", note: "第二次 checkpoint" });
		assert.match(second.content[0].text, /已替换本 cwd 之前排的 1 个计时器/);
		const list = readTimers();
		assert.equal(list.length, 1, "同一个 cwd 只该挂一个待响计时器");
		assert.match(list[0].note, /第二次 checkpoint/);
		assert.equal(list[0].cwd, host.ctx.cwd);
		assert.match(host.audit(), /timer-superseded/);

		const stacked = await host.callTool("auto_timer", { action: "set", after: "50m", note: "故意并存", stack: true });
		assert.doesNotMatch(stacked.content[0].text, /已替换/);
		assert.equal(readTimers().length, 2);

		// 别的 cwd 的计时器不归本会话撤
		writeTimers([...readTimers(), { id: "tm-other", dueAt: Date.now() + 600_000, note: "别的仓", createdAt: new Date().toISOString(), cwd: "/tmp/proj-b" }]);
		await host.callTool("auto_timer", { action: "set", after: "10m", note: "再排一次" });
		assert.deepEqual(readTimers().map((t) => t.cwd).sort(), ["/tmp/proj-a", "/tmp/proj-b"]);
	} finally {
		host.cleanup();
	}
});

test("计时器消息带 cwd/kind/dedupeKey，且有效期短（到点后 20 分钟就过期）", async () => {
	const host = createHost();
	try {
		await host.boot();
		await host.callTool("auto_timer", { action: "set", after: "1s", note: "到点看读数" });
		await sleep(1400);
		const [msg] = host.inbox();
		assert.equal(msg.cwd, host.ctx.cwd);
		assert.equal(msg.kind, "timer");
		assert.equal(msg.dedupeKey, `timer:${host.ctx.cwd}`);
		const ttl = Date.parse(msg.expiresAt) - Date.now();
		assert.ok(ttl <= 20 * 60_000 && ttl > 15 * 60_000, `有效期应约 20 分钟，实际 ${Math.round(ttl / 60_000)} 分钟`);
	} finally {
		host.cleanup();
	}
});

test("auto_switch off = 完整收工信号：撤待响计时器 + 扣下未投递的 pi-auto 消息", async () => {
	const host = createHost();
	try {
		await host.boot();
		await host.callTool("auto_timer", { action: "set", after: "1s", note: "到点看读数" });
		await sleep(1400); // 已经 fired：消息躺在信箱里，计时器文件已清
		assert.equal(readTimers().length, 0);
		assert.equal(host.inbox().length, 1);
		writeTimers([{ id: "tm-later", dueAt: Date.now() + 600_000, note: "还排着的", createdAt: new Date().toISOString(), cwd: host.ctx.cwd }]);

		const off = await host.callTool("auto_switch", { action: "off", note: "收工" });
		assert.match(off.content[0].text, /顺手清场：撤掉 1 个待响计时器、扣下 1 条未投递的 pi-auto 消息/);
		assert.equal(readTimers().length, 0);
		assert.equal(host.inbox().length, 0, "收工后不该再被自己的旧指令叫醒");
		assert.match(host.audit(), /off-cleared/);

		// 别人的消息（微信网关）不许被 off 顺手删掉
		const inboxDir = join(mailboxRoot(), "inbox", String(process.pid));
		writeFileSync(join(inboxDir, `${Date.now()}-wechat.json`), `${JSON.stringify({ text: "从微信发的", from: "wechat-gateway", cwd: host.ctx.cwd })}\n`);
		await host.callTool("auto_switch", { action: "on" });
		await host.callTool("auto_switch", { action: "off" });
		assert.equal(host.inbox().length, 1, "非 pi-auto 来源的消息不动");
	} finally {
		host.cleanup();
	}
});

// ---------------------------------------------------------------- 批次交接（会话完成 ≠ 项目完成）
test("renewBrief：只写「已完成（不要重做）」+「项目剩余（先核实）」+ 指针，不替 agent 判断还剩多少活", () => {
	const brief = renewBrief(
		"/tmp/proj-a",
		"sess-1",
		{ done: "lane A/B 收口，gate --all 绿", todo: "docs/TODO.md §一 三条不依赖人", human: "发信政策待用户点头", history: ["§540-F PASS 行数"] },
		() => "",
	);
	assert.match(brief, /这不是项目完成/);
	assert.match(brief, /不要重做[\s\S]*lane A\/B 收口/);
	assert.match(brief, /今天早先批次已完成[\s\S]*§540-F PASS 行数/);
	assert.match(brief, /项目剩余（不依赖人）[\s\S]*docs\/TODO\.md §一/);
	assert.match(brief, /卡人的项[\s\S]*发信政策待用户点头/);
	assert.match(brief, /已无活 ⇒ `auto_switch/);
});

test("auto_switch handoff：目录不 retire、开关保持 on，settle 时派 /handoff-new", async () => {
	const host = createHost();
	try {
		writeFileSync(join(host.dir, "settings.json"), '{"packages":["npm:pi-agent-handoff"]}\n');
		await host.boot();
		const res = await host.callTool("auto_switch", { action: "handoff", done: "这一批做完了", todo: "docs/TODO.md §一" });
		assert.equal(res.isError, undefined);
		assert.match(res.content[0].text, /本轮结束后交棒（今天第 1 次，不设上限）/);
		const st = host.state();
		assert.equal(st.keepAlive, true, "交棒不是收工：开关必须保持 on，新会话才接得上");
		assert.equal(st.phase, "renew");
		assert.equal(st.renewCount, 1);
		assert.equal(retiredToday("/tmp/proj-a"), false, "不许 retire 掉这个目录");
		assert.match(host.audit(), /renew-requested/);

		await host.settled();
		assert.equal(host.sent.length, 1);
		assert.match(host.sent[0].text, /^\/handoff-new /);
		assert.match(host.sent[0].text, /不要重做/);
		assert.match(host.audit(), /renew-handoff/);
		// 交棒那一轮不该再排 idle 轻推
		assert.doesNotMatch(host.audit(), /"kind":"idle-armed".*renew/);
	} finally {
		host.cleanup();
	}
});

test("PI_AUTO_RENEW_MAX 默认 -1 = 不限制：一天交棒多次都允许（0 才关）", async () => {
	const host = createHost();
	try {
		writeFileSync(join(host.dir, "settings.json"), '{"packages":["npm:pi-agent-handoff"]}\n');
		process.env.PI_AUTO_RENEW_MIN_GAP_MS = "0";
		await host.boot();
		assert.equal(renewCap({}), -1, "默认不设上限");
		assert.equal(renewCap({ PI_AUTO_RENEW_MAX: "0" }), 0);
		assert.equal(renewCap({ PI_AUTO_RENEW_MAX: "2" }), 2);
		assert.equal(renewCap({ PI_AUTO_RENEW_MAX: "-1" }), -1);
		for (let i = 1; i <= 4; i += 1) {
			const res = await host.callTool("auto_switch", { action: "handoff", done: `第 ${i} 批` });
			assert.equal(res.isError, undefined);
			assert.match(res.content[0].text, new RegExp(`今天第 ${i} 次，不设上限`));
			await host.settled();
		}
		assert.equal(host.sent.length, 4, "不设上限 ⇒ 每次都能交棒");
		assert.equal(host.state().renewCount, 4);
	} finally {
		delete process.env.PI_AUTO_RENEW_MIN_GAP_MS;
		host.cleanup();
	}
});

test("交棒意图被 Esc 打断（aborted）⇒ 撤回，不换会话", async () => {
	const host = createHost();
	try {
		writeFileSync(join(host.dir, "settings.json"), '{"packages":["npm:pi-agent-handoff"]}\n');
		await host.boot();
		await host.callTool("auto_switch", { action: "handoff", done: "这批做完了", todo: "docs/TODO.md §一" });
		await host.settled(true);
		assert.equal(host.sent.length, 0, "被中断的意图不许拿来换会话");
		assert.match(host.audit(), /renew-cancelled/);
		assert.equal(host.state().keepAlive, true, "开关状态不变，下一轮还能继续");
	} finally {
		host.cleanup();
	}
});

test("auto_switch handoff 的降级：手开会话 / 次数用尽 / 缺 done 都不换会话", async () => {
	const interactive = createHost({ boot: false });
	try {
		await interactive.boot();
		const res = await interactive.callTool("auto_switch", { action: "handoff", done: "干完一批" });
		assert.match(res.content[0].text, /手开会话/);
		assert.equal(interactive.sent.length, 0);
	} finally {
		interactive.cleanup();
	}

	const host = createHost();
	try {
		writeFileSync(join(host.dir, "settings.json"), '{"packages":["npm:pi-agent-handoff"]}\n');
		process.env.PI_AUTO_RENEW_MAX = "0";
		await host.boot();
		const noDone = await host.callTool("auto_switch", { action: "handoff" });
		assert.equal(noDone.isError, true);
		assert.match(noDone.content[0].text, /需要 done/);
		assert.equal(host.state().keepAlive, true, "参数错误不改开关");

		const capped = await host.callTool("auto_switch", { action: "handoff", done: "干完一批" });
		assert.match(capped.content[0].text, /PI_AUTO_RENEW_MAX=0/);
		assert.equal(host.state().keepAlive, false, "交棒不可用 ⇒ 退化成正常收工");
		assert.equal(retiredToday("/tmp/proj-a"), true, "退化后写 retire，服务不再拉起");
		assert.match(host.audit(), /renew-degraded/);
		await host.settled();
		assert.equal(host.sent.length, 0, "降级后不许再派 /handoff-new");
		delete process.env.PI_AUTO_RENEW_MAX;
	} finally {
		host.cleanup();
	}
});

test("重启/重启会话后：过期的计时器立刻叫一次，没到点的继续排着", async () => {
	const host = createHost();
	try {
		writeTimers([
			{ id: "tm-past", dueAt: Date.now() - 60_000, note: "早就该醒了", createdAt: new Date().toISOString() },
			{ id: "tm-future", dueAt: Date.now() + 3_600_000, note: "还早", createdAt: new Date().toISOString() },
		]);
		await host.boot();
		const inbox = host.inbox();
		assert.equal(inbox.length, 1);
		assert.match(inbox[0].text, /早就该醒了/);
		assert.deepEqual(readTimers().map((t) => t.id), ["tm-future"]);
		await host.shutdown("quit");
		assert.equal(readTimers().length, 0, "退出时清掉本进程的计时器");
	} finally {
		host.cleanup();
	}
});

test("/timer 命令（TUI 用户入口）：set / list / cancel，落同一份 timers/<pid>.json", async () => {
	const host = createHost();
	try {
		await host.boot();
		const notes = [];
		host.ctx.ui.notify = (m) => notes.push(m);
		await host.commands.timer.handler("25m 看批进度", host.ctx);
		assert.equal(readTimers().length, 1);
		assert.equal(readTimers()[0].source, "tui");
		assert.match(readTimers()[0].note, /看批进度/);
		assert.match(notes.at(-1), /计时器已排/);
		assert.match(host.audit(), /"source":"tui"/);

		await host.commands.timer.handler("list", host.ctx);
		assert.match(notes.at(-1), /本会话计时器（1 个）/);

		await host.commands.timer.handler("cancel all", host.ctx);
		assert.equal(readTimers().length, 0);
		assert.match(notes.at(-1), /已取消 1 条/);

		await host.commands.timer.handler("明天早上", host.ctx);
		assert.equal(readTimers().length, 0, "认不出的时长不落盘");
		assert.match(notes.at(-1), /用法/);
	} finally {
		host.cleanup();
	}
});

test("pi-auto timer（CLI）：请求文件由会话接管（无锁、不抢写权威列表）", async () => {
	const host = createHost();
	try {
		process.env.PI_AUTO_TIMER_POLL_MS = "20";
		await host.boot();
		const dir = timersReqDir();
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "1-req.json"), JSON.stringify({ action: "set", dueAt: Date.now() + 60_000, note: "CLI 排的", source: "cli" }));
		for (let i = 0; i < 100 && readTimers().length === 0; i += 1) await sleep(20);
		assert.equal(readTimers().length, 1, "请求要合并进权威列表");
		assert.equal(readTimers()[0].source, "cli");
		assert.match(host.audit(), /"source":"cli"/);
		assert.equal(readdirSync(dir).filter((f) => f.endsWith(".json")).length, 0, "请求文件用后即删");

		writeFileSync(join(dir, "2-req.json"), JSON.stringify({ action: "cancel", id: "all", source: "cli" }));
		for (let i = 0; i < 100 && readTimers().length !== 0; i += 1) await sleep(20);
		assert.equal(readTimers().length, 0, "cancel 请求也要生效");
	} finally {
		host.cleanup();
	}
});

// ---------------------------------------------------------------- 后台命令（auto_bg）
test("auto_bg：run 脱离会话起进程，命令结束时 mailbox 带回 rc 与日志尾", async () => {
	const host = createHost();
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		host.ctx.cwd = host.dir; // 后台命令真的要 chdir，得用存在的目录
		await host.boot();
		const run = await host.callTool("auto_bg", { action: "run", command: "echo hello-bg; exit 3" });
		assert.equal(run.isError, undefined);
		assert.equal(readJobs().length, 1);
		const job = readJobs()[0];
		assert.ok(existsSync(job.log));
		assert.match(host.audit(), /bg-start/);
		assert.match(host.status["pi-auto"], /bg1/, "底栏要显示后台命令数");

		for (let i = 0; i < 100 && host.inbox().length === 0; i++) await sleep(50);
		const inbox = host.inbox();
		assert.equal(inbox.length, 1, "命令结束应叫醒会话");
		assert.match(inbox[0].text, /后台命令结束/);
		assert.match(inbox[0].text, /rc=3/);
		assert.match(inbox[0].text, /hello-bg/);
		assert.equal(readJobs().length, 0, "完成后从索引里摘掉");
		await sleep(100);
		assert.equal(host.inbox().length, 1, "不许重复叫醒");
	} finally {
		host.cleanup();
	}
});

test("auto_bg：list / tail / cancel（kill 整个进程组）", async () => {
	const host = createHost();
	try {
		process.env.PI_AUTO_BG_POLL_MS = "1000";
		host.ctx.cwd = host.dir;
		await host.boot();
		await host.callTool("auto_bg", { action: "run", command: "sleep 30; echo never" });
		const job = readJobs()[0];
		const list = await host.callTool("auto_bg", { action: "list" });
		assert.match(list.content[0].text, /running/);
		assert.equal(existsSync(bgIndexPath()), true);
		const cancel = await host.callTool("auto_bg", { action: "cancel", id: job.id });
		assert.equal(cancel.isError, undefined);
		assert.equal(readJobs().length, 0);
		assert.doesNotMatch(host.status["pi-auto"], /bg\d/, "取消后底栏不再显示后台命令");
		await sleep(100);
		let gone = false;
		try {
			process.kill(job.pid, 0);
		} catch {
			gone = true;
		}
		assert.equal(gone, true, "cancel 应真的杀掉进程");
		const tail = await host.callTool("auto_bg", { action: "tail", id: job.id });
		assert.equal(tail.isError, true, "取消后索引里没有它");
	} finally {
		host.cleanup();
	}
});

test("auto_bg：pid ≤ 1 的脏条目不发信号（-1 会 kill(1)、0 会打自己的进程组）", async () => {
	const host = createHost();
	const realKill = process.kill;
	const kills = [];
	let job;
	try {
		process.env.PI_AUTO_BG_POLL_MS = "1000";
		host.ctx.cwd = host.dir;
		await host.boot();
		const dirty = (id, pid) => ({
			id,
			pid,
			command: "x",
			cwd: host.dir,
			log: join(host.dir, `${id}.log`),
			rcFile: join(host.dir, `${id}.rc`),
			startedAt: new Date(0).toISOString(),
		});
		writeJobs([dirty("bg-dirty-neg", -1), dirty("bg-dirty-zero", 0), dirty("bg-dirty-one", 1)]);
		assert.equal(JSON.parse(readFileSync(bgIndexPath(), "utf8")).length, 3, "索引里确实写进了脏条目");
		assert.equal(readJobs().length, 0, "readJobs 丢弃 pid ≤ 1 的脏条目");

		process.kill = (pid, signal) => {
			kills.push([pid, signal]);
			return true;
		};
		const cancelDirty = await host.callTool("auto_bg", { action: "cancel", id: "all" });
		assert.equal(cancelDirty.isError, true, "脏条目不可见，cancel 没有目标");
		assert.deepEqual(kills, [], "pid ≤ 1 一律不发信号");

		await host.callTool("auto_bg", { action: "run", command: "sleep 30; echo never" });
		job = readJobs()[0];
		assert.ok(job.pid > 1, "正常后台命令的 pid 是真的子进程");
		kills.length = 0;
		const cancel = await host.callTool("auto_bg", { action: "cancel", id: job.id });
		assert.equal(cancel.isError, undefined);
		assert.deepEqual(kills, [[-job.pid, "SIGTERM"]], "正常 pid 发 -pid（整个进程组）");
	} finally {
		process.kill = realKill;
		if (job) {
			try {
				realKill(-job.pid, "SIGTERM");
			} catch {
				/* 已经死了 */
			}
		}
		host.cleanup();
	}
});

// ---------------------------------------------------------------- 交接线（30–40% 且本轮 idle）
test("handoff 判据：阈值默认 35、可环境覆盖；stage 只到线才提醒、提醒过就升级", () => {
	assert.equal(HANDOFF_DEFAULT_AT, 35);
	assert.equal(handoffThreshold({}), 35);
	assert.equal(handoffThreshold({ PI_AUTO_HANDOFF_AT: "32" }), 32);
	assert.equal(handoffThreshold({ PI_AUTO_HANDOFF_AT: "abc" }), 35);
	assert.equal(handoffThreshold({ PI_AUTO_HANDOFF_AT: "0" }), 35);
	assert.equal(handoffMode({}), "remind");
	assert.equal(handoffMode({ PI_AUTO_HANDOFF: "auto" }), "auto");
	assert.equal(handoffMode({ PI_AUTO_HANDOFF: "off" }), "off");
	assert.equal(handoffMode({ PI_AUTO_HANDOFF: "乱写" }), "remind");

	assert.equal(handoffStage(null, 35, 0), 0, "读数未知不催");
	assert.equal(handoffStage(34.9, 35, 0), 0);
	assert.equal(handoffStage(35, 35, 0), 1);
	assert.equal(handoffStage(36, 35, 1), 2, "提醒过还没交接 ⇒ 升级");
	assert.match(handoffContinuationText(3, 36, 35, 1), /交接线/);
	assert.match(handoffContinuationText(3, 36, 35, 1), /36\.0%/);
	assert.match(handoffContinuationText(3, 36, 35, 2), /升级/);
	assert.equal(handoffCoolingDown(null), false);
	assert.equal(handoffCoolingDown(new Date().toISOString()), true, "刚交接完在冷却里");
	assert.equal(handoffCoolingDown(new Date(Date.now() - 3_600_000).toISOString()), false, "一小时后不再冷却");
	assert.equal(handoffCoolingDown("不是时间"), false);
});

test("mechanicalBrief：只写仓内可核实事实（指针/提交/工作树），不编状态", () => {
	const calls = [];
	const brief = mechanicalBrief("/repo/x", "sess-9", 36.2, 35, (file, args) => {
		calls.push([file, ...args].join(" "));
		if (args[0] === "log") return "abc123 fix(a): x\ndef456 feat(b): y\n";
		if (args[0] === "status") return " M tools/a.sh\n?? notes.md\n";
		throw new Error("nope");
	});
	assert.match(brief, /上下文 36\.2% ≥ 35%/);
	assert.match(brief, /abc123 fix\(a\): x/);
	assert.match(brief, /M tools\/a\.sh/);
	assert.match(brief, /sess-9/);
	assert.match(brief, /自动交接/);
	assert.ok(calls.some((c) => c.startsWith("git log --oneline -5")));
	assert.ok(calls.some((c) => c.startsWith("git status --short")));
});

test("无人值守会话：上下文到线经 mailbox 提醒交接（不强制续轮，两次后升级）", async () => {
	const host = createHost({ boot: true });
	try {
		process.env.PI_AUTO_HANDOFF_COOLDOWN_MS = "0";
		await host.boot();
		host.setPercent(20);
		assert.equal(await host.settle("completed"), undefined);
		assert.equal(host.inbox().length, 0, "没到线不提醒");

		host.setPercent(36);
		assert.equal(await host.settle("completed"), undefined, "提醒交接也不许强制续轮");
		assert.equal(host.inbox().length, 1);
		assert.match(host.inbox()[0].text, /交接线/);
		assert.match(host.audit(), /handoff-nudge/);
		assert.equal(host.state().handoffReminders, 1);
		assert.equal(host.state().idleDueAt ?? null, null, "交接提醒优先，不叠 idle 轻推");

		await host.settle("completed");
		assert.equal(host.inbox().length, 2);
		// 两条消息可能落在同一毫秒 ⇒ inbox 目录顺序不可靠，按正文集合断言
		assert.match(host.inbox().map((m) => m.text).join("\n"), /升级/);
		assert.equal(host.state().handoffReminders, 2);
	} finally {
		host.cleanup();
	}
});

test("交接后缩回低水位：重新武装（不会一直催）", async () => {
	const host = createHost({ boot: true });
	try {
		process.env.PI_AUTO_HANDOFF_COOLDOWN_MS = "0";
		await host.boot();
		host.setPercent(36);
		await host.settle("completed");
		assert.equal(host.inbox().length, 1);
		host.setPercent(12);
		await host.settle("completed");
		assert.match(host.audit(), /handoff-rearm/);
		assert.equal(host.state().handoffStage, 0);
		assert.equal(host.state().handoffReminders, 0);
		host.setPercent(40);
		await host.settle("completed");
		assert.equal(host.inbox().length, 2);
		assert.match(host.inbox().map((m) => m.text).join("\n"), /交接线/);
	} finally {
		host.cleanup();
	}
});

test("手开会话（keepAlive=off）：只 ui.notify 提一句，不注入消息、不触发新一轮", async () => {
	const host = createHost({ boot: false });
	try {
		await host.boot();
		host.setPercent(45);
		const out = await host.settle("completed");
		assert.equal(out, undefined, "手开会话不许被插件续轮");
		assert.equal(host.sent.length, 0, "不许注入消息");
		assert.match(host.audit(), /handoff-notify/);
		assert.equal(host.state().handoffReminders, 1);
		// 同一条线只提醒一次
		await host.settle("completed");
		assert.equal((host.audit().match(/handoff-notify/g) ?? []).length, 1);
	} finally {
		host.cleanup();
	}
});

test("PI_AUTO_HANDOFF=auto：插件自己拼 brief 并在 settle 后派 /handoff-new", async () => {
	const host = createHost({ boot: true });
	try {
		writeFileSync(join(host.dir, "settings.json"), '{"packages":["npm:pi-agent-handoff"]}\n');
		process.env.PI_AUTO_HANDOFF = "auto";
		await host.boot();
		host.setPercent(37);
		const out = await host.settle("completed");
		assert.equal(out, undefined, "auto 模式不跑额外一轮，直接 settle");
		assert.match(host.audit(), /handoff-auto-pending/);
		await host.settled(false);
		assert.equal(host.sent.length, 1);
		assert.match(host.sent[0].text, /^\/handoff-new /);
		assert.match(host.sent[0].text, /自动交接/);
		assert.equal(host.sent[0].opts.expandPromptTemplates, true);
		assert.match(host.audit(), /handoff-auto/);
	} finally {
		host.cleanup();
	}
});

test("auto 模式但没装 pi-agent-handoff ⇒ 退回提醒（不派不存在的命令）", async () => {
	const host = createHost({ boot: true });
	try {
		writeFileSync(join(host.dir, "settings.json"), '{"packages":[]}\n');
		process.env.PI_AUTO_HANDOFF = "auto";
		await host.boot();
		host.setPercent(37);
		assert.equal(await host.settle("completed"), undefined);
		assert.equal(host.inbox().length, 1, "退回 remind：提醒走 mailbox，不强制续轮");
		assert.match(host.inbox()[0].text, /交接线/);
		await host.settled(false);
		assert.equal(host.sent.length, 0);
	} finally {
		host.cleanup();
	}
});

test("交接（reason=new）不丢计时器；真退出才清；死 pid 的孤儿计时器会被清掉", async () => {
	const host = createHost({ boot: true });
	try {
		writeTimers([{ id: "tm-keep", dueAt: Date.now() + 3_600_000, note: "交接后还要用", createdAt: new Date().toISOString() }]);
		await host.boot();
		assert.equal(readTimers().length, 1, "启动时恢复");
		await host.shutdown("new");
		assert.equal(readTimers().length, 1, "换会话不是退出，计时器留着");
		await host.shutdown("reload");
		assert.equal(readTimers().length, 1, "/reload 不是退出，计时器留着（曾在这里被拆掉）");
		await host.shutdown("quit");
		assert.equal(readTimers().length, 0, "真退出清掉");

		// 死 pid 的孤儿文件：写到别的 pid，重新 boot 应被清掉
		const deadPid = 999_999;
		writeTimers([{ id: "tm-orphan", dueAt: Date.now() + 60_000, note: "孤儿", createdAt: new Date().toISOString() }], deadPid);
		await host.boot();
		assert.equal(existsSync(join(host.dir, "state", "auto", "timers", `${deadPid}.json`)), false);
		assert.match(host.audit(), /timer-prune/);
	} finally {
		host.cleanup();
	}
});

test("换会话回灌：同 pid + 同 cwd 重新实例化后保留 renewDone/renewCount/idle 当天预算/交接线", async () => {
	const cwd = "/tmp/proj-rehydrate";
	const first = createHost({ boot: true, cwd, sessionId: "sess-old" });
	const shared = first.dir;
	const today = localDate(new Date());
	const stamp = new Date().toISOString();
	// 上一次会话留下的跨会话账（保留）+ 只属于上一次会话的账（重置）
	const carried = {
		keepAlive: true,
		renewCount: 3,
		renewDate: today,
		renewDone: ["完成批次一：lane A/B 收口", "完成批次二"],
		lastRenewAt: stamp,
		idleNudges: 2,
		idleDate: today,
		handoffStage: 2,
		handoffPercent: 88,
		handoffReminders: 1,
		lastHandoffAt: stamp,
		rounds: 7,
		outcome: "error",
		phase: "settle",
		lastNudgeAt: stamp,
		idleDueAt: stamp,
		contextPercentMax: 91,
		startedAt: new Date(0).toISOString(),
		sessionId: "sess-old",
	};
	let second;
	try {
		await first.boot();
		writeFileSync(statePath(process.pid), `${JSON.stringify({ ...first.state(), ...carried }, null, 2)}\n`);
		// /new、交接换会话、/reload 都是「同一 pid、同一状态根，扩展实例重新创建」
		first.cleanup({ keepFiles: true });

		second = createHost({ boot: true, cwd, sessionId: "sess-new", dir: shared });
		await second.boot();
		const st = second.state();
		assert.equal(st.keepAlive, true, "keepAlive 属于会话开关，回灌不能把它写回默认值");
		assert.equal(st.renewCount, 3, "当天已交棒次数要跨会话累计");
		assert.equal(st.renewDate, today);
		assert.deepEqual(st.renewDone, carried.renewDone, "「已完成（不要重做）」清单要带到新会话");
		assert.equal(st.lastRenewAt, stamp);
		assert.equal(st.idleNudges, 2, "idle 当天预算要跨会话累计，否则换会话就能刷掉上限");
		assert.equal(st.idleDate, today);
		assert.equal(st.handoffStage, 2, "交接线进度要留住，否则新会话基线超线却当没提醒过");
		assert.equal(st.handoffPercent, 88);
		assert.equal(st.handoffReminders, 1);
		assert.equal(st.lastHandoffAt, stamp, "交接冷却要看上次真正交棒的时刻");
		// 只属于「这一次会话」的账必须从 0 起算
		assert.equal(st.rounds, 0);
		assert.equal(st.outcome, "completed");
		assert.equal(st.phase, "start");
		assert.equal(st.lastNudgeAt, null);
		assert.equal(st.idleDueAt, null);
		assert.equal(st.contextPercentMax, null);
		assert.equal(st.sessionId, "sess-new", "sessionId 取新会话的");
		assert.notEqual(st.startedAt, carried.startedAt, "startedAt 是新会话的起点");
		assert.match(second.audit(), /"resumed":true/, "回灌要留审计痕迹");
	} finally {
		second?.cleanup();
	}
});

test("换会话回灌只在同 cwd 生效：同 pid 但目录变了 ⇒ 状态从默认值重建", async () => {
	const host = createHost({ boot: true, cwd: "/tmp/proj-a" });
	try {
		// 磁盘上是「另一个目录」的状态（同一 pid 文件被别的 cwd 用过）：不许把它的账算到本目录
		writeFileSync(
			statePath(process.pid),
			`${JSON.stringify({ pid: process.pid, cwd: "/tmp/other-cwd", phase: "renew", renewCount: 3, keepAlive: true }, null, 2)}\n`,
		);
		await host.boot();
		const st = host.state();
		assert.equal(st.cwd, "/tmp/proj-a");
		assert.equal(st.renewCount, undefined);
		assert.equal(st.phase, "start");
	} finally {
		host.cleanup();
	}
});


test("daemon 写的「已递过」标记不被扩展写盘抹掉：touch 写盘前从磁盘合并 renewNudgeAt/renewFallbackAt", async () => {
	const host = createHost({ boot: true, cwd: "/tmp/proj-daemon-marks" });
	try {
		await host.boot();
		// daemon（lib.sh）在会话跑着的时候把两个标记写进同一份状态文件：扩展内存态里没有它们
		const stamp = new Date().toISOString();
		const before = { ...host.state(), renewNudgeAt: stamp, renewFallbackAt: stamp };
		writeFileSync(statePath(process.pid), `${JSON.stringify(before, null, 2)}\n`);
		// 任何会写盘的动作（on 也走 touch）：整份重写不许把它们抹掉
		await host.callTool("auto_switch", { action: "on" });
		const after = host.state();
		assert.equal(after.renewNudgeAt, stamp, "renewNudgeAt 丢了 ⇒ 停滞 nudge 会每 ≥10min 重递一次");
		assert.equal(after.renewFallbackAt, stamp, "renewFallbackAt 丢了 ⇒ 兜底 brief 会重复注入");
	} finally {
		host.cleanup();
	}
});

test("换会话回灌的进程身份闸：pid 复用（procStart 不同）不回灌，本进程写的状态才回灌", async () => {
	const cwd = "/tmp/proj-rehydrate-stale";
	const today = localDate(new Date());
	const first = createHost({ boot: true, cwd, sessionId: "sess-old" });
	const shared = first.dir;
	let second;
	let third;
	let fourth;
	try {
		await first.boot();
		// 别人的会话状态：同 pid + 同 cwd（死会话状态留 1 天 + pid 被本进程复用），procStart 不同
		writeFileSync(
			statePath(process.pid),
			`${JSON.stringify(
				{
					...first.state(),
					procStart: "1-reused-by-another-process",
					keepAlive: true,
					renewCount: 3,
					renewDate: today,
					renewDone: ["别人的批次：不要重做"],
					handoffStage: 2,
					lastHandoffAt: new Date().toISOString(),
					updatedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
				},
				null,
				2,
			)}\n`,
		);
		first.cleanup({ keepFiles: true });

		second = createHost({ boot: true, cwd, sessionId: "sess-new", dir: shared });
		await second.boot();
		const stale = second.state();
		assert.equal(stale.renewCount, undefined, "pid 复用留下的交棒次数不许灌进新会话");
		assert.equal(stale.renewDone, undefined, "外人状态的「不要重做」清单不许灌进新会话");
		assert.equal(stale.handoffStage, undefined, "外人状态的交接线进度会压住新会话的提醒");
		assert.equal(stale.lastHandoffAt, undefined);
		assert.equal(stale.rounds, 0);
		assert.equal(stale.phase, "start");
		const lastStart = second.audit().trim().split("\n").filter((l) => l.includes('"kind":"session-start"')).pop();
		assert.match(lastStart, /"resumed":false/, "不回灌要在 audit 里看得出来");
		second.cleanup({ keepFiles: true });

		// 对照组：本进程写的状态（正常 /new、交接、/reload）照样回灌
		third = createHost({ boot: true, cwd, sessionId: "sess-third", dir: shared });
		await third.boot();
		writeFileSync(
			statePath(process.pid),
			`${JSON.stringify(
				{ ...third.state(), keepAlive: true, renewCount: 3, renewDate: today, renewDone: ["今天批次"], updatedAt: new Date().toISOString() },
				null,
				2,
			)}\n`,
		);
		third.cleanup({ keepFiles: true });
		fourth = createHost({ boot: true, cwd, sessionId: "sess-fourth", dir: shared });
		await fourth.boot();
		assert.deepEqual(fourth.state().renewDone, ["今天批次"], "新鲜状态必须回灌");
		assert.equal(fourth.state().renewCount, 3);
	} finally {
		// 状态根由最后一个 host 删（中间的用 keepFiles 留着给下一次 boot）
		if (fourth) fourth.cleanup();
		else if (third) third.cleanup();
		else second?.cleanup();
	}
});


test("idle 到点写盘不抹 daemon 标记：fireIdle 走同一个写盘口径（saveState）", async () => {
	const host = createHost({ boot: true, cwd: "/tmp/proj-daemon-marks-idle" });
	try {
		process.env.PI_AUTO_IDLE_NUDGE = "20ms";
		await host.boot();
		await host.settle("completed"); // 排上 idle 轻推（idleDueAt 非空）
		const stamp = new Date().toISOString();
		// daemon（lib.sh）在 idle 到点之前写了三个标记：扩展内存态里没有它们
		writeFileSync(
			statePath(process.pid),
			`${JSON.stringify({ ...host.state(), renewNudgeAt: stamp, renewFallbackAt: stamp, renewNudgeFailAt: stamp }, null, 2)}\n`,
		);
		for (let i = 0; i < 200 && host.inbox().length === 0; i += 1) await sleep(20);
		assert.equal(host.inbox().length, 1, "idle 到点应推一次（fireIdle 真的写了盘）");
		const after = host.state();
		assert.equal(after.renewNudgeAt, stamp, "fireIdle 整份重写抹掉 renewNudgeAt ⇒ 停滞 nudge 每 ≥10min 重递一次");
		assert.equal(after.renewFallbackAt, stamp, "fireIdle 抹掉 renewFallbackAt ⇒ 兜底 brief 会被重复注入");
		assert.equal(after.renewNudgeFailAt, stamp, "fireIdle 抹掉 renewNudgeFailAt ⇒ 失败退避失效");
		assert.equal(after.idleNudges, 1, "确实是 idle 到点那条写盘路径");
	} finally {
		host.cleanup();
	}
});

test("工具开始也算活动刷新：tool_execution_start 只刷新 updatedAt，不动 keepAlive/rounds/phase", async () => {
	const host = createHost({ boot: true, cwd: "/tmp/proj-tool-activity" });
	try {
		await host.boot();
		await host.turnEnd("completed"); // 让 phase/outcome 落成非首装默认值，比对才有意义
		const before = host.state();
		// 跨一个毫秒边界就够了（ISO 是毫秒精度）；不等真时间的那 10 分钟
		await sleep(10);
		await host.emit("tool_execution_start", { toolCallId: "call-1", toolName: "bash", args: { command: "sleep 1800" } });
		const after = host.state();
		assert.ok(
			Date.parse(after.updatedAt) > Date.parse(before.updatedAt),
			`长工具调用期间 updatedAt 必须变新（stall 判据看的是最后一次活动写盘）：${before.updatedAt} → ${after.updatedAt}`,
		);
		assert.notEqual(after.updatedAt, before.updatedAt, "ISO 字符串要变");
		assert.equal(after.keepAlive, before.keepAlive, "只刷新 updatedAt：keepAlive 不许被动");
		assert.equal(after.rounds, before.rounds, "只刷新 updatedAt：rounds 不许被动");
		assert.equal(after.phase, before.phase, "只刷新 updatedAt：phase 不许被动（否则 renew 声明会被抹掉）");
		assert.equal(after.handoffStage, before.handoffStage, "只刷新 updatedAt：handoffStage 不许被动");

		// 节流：30 s 内紧接着的第二次工具开始整次跳过（不读盘/不写盘/不 paint）⇒ 盘上的 updatedAt 不变
		await sleep(10);
		await host.emit("tool_execution_start", { toolCallId: "call-2", toolName: "bash", args: { command: "sleep 1801" } });
		const throttled = host.state();
		assert.equal(
			throttled.updatedAt,
			after.updatedAt,
			`距上次活动刷新 < ${30_000}ms ⇒ 不许再写盘（工具密集的会话会放大整份写盘）：${after.updatedAt} → ${throttled.updatedAt}`,
		);
		assert.equal(throttled.keepAlive, before.keepAlive);
		assert.equal(throttled.rounds, before.rounds);
		assert.equal(throttled.phase, before.phase);
	} finally {
		host.cleanup();
	}
});

test("活动刷新节流的间隔可配：PI_AUTO_ACTIVITY_TOUCH_MS=0 ⇒ 每次 tool_execution_start 都刷新", async () => {
	process.env.PI_AUTO_ACTIVITY_TOUCH_MS = "0";
	const host = createHost({ boot: true, cwd: "/tmp/proj-tool-activity-nothrottle" });
	try {
		await host.boot();
		await host.turnEnd("completed");
		const first = host.state();
		await sleep(10);
		await host.emit("tool_execution_start", { toolCallId: "call-1", toolName: "bash", args: { command: "sleep 1" } });
		const second = host.state();
		assert.ok(Date.parse(second.updatedAt) > Date.parse(first.updatedAt), "第一次必须刷新");
		await sleep(10);
		await host.emit("tool_execution_start", { toolCallId: "call-2", toolName: "bash", args: { command: "sleep 2" } });
		const third = host.state();
		assert.ok(
			Date.parse(third.updatedAt) > Date.parse(second.updatedAt),
			`PI_AUTO_ACTIVITY_TOUCH_MS=0 关掉节流 ⇒ 第二次也要刷新：${second.updatedAt} → ${third.updatedAt}`,
		);
		// 沿用上一批口径：活动刷新不动会话字段
		assert.equal(third.keepAlive, second.keepAlive, "keepAlive 不许被动");
		assert.equal(third.rounds, second.rounds, "rounds 不许被动");
		assert.equal(third.phase, second.phase, "phase 不许被动");
	} finally {
		host.cleanup();
	}
});

test("写盘只剩一个口径：pi-auto/src/session/*.ts 里 writeState( 只出现在 runtime.ts 的 saveState 内", () => {
	const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "session");
	const hits = readdirSync(dir)
		.filter((f) => f.endsWith(".ts"))
		.map((f) => ({ f, n: readFileSync(join(dir, f), "utf8").split("writeState(").length - 1 }))
		.filter((x) => x.n > 0);
	assert.deepEqual(hits, [{ f: "runtime.ts", n: 1 }], "idle.ts 等写盘点必须走 rt.saveState()，不许直接 writeState(");
});

test("回灌用进程身份闸（procStart）替代时间闸：闲置 >10 分钟的真 /new 仍回灌，pid 复用才拦", async () => {
	const cwd = "/tmp/proj-rehydrate-proc";
	const today = localDate(new Date());
	const own = procStartTime();
	assert.ok(own, "Linux 上应能读到 /proc/self/stat 的进程启动时刻");
	const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
	const diskState = (over = {}) => ({
		pid: process.pid,
		cwd,
		slug: "proj-rehydrate-proc",
		sessionId: "sess-old",
		boot: true,
		keepAlive: true,
		rounds: 7,
		outcome: "completed",
		phase: "renew",
		startedAt: new Date(0).toISOString(),
		updatedAt: twoHoursAgo,
		renewCount: 3,
		renewDate: today,
		renewDone: ["闲置窗口里的账"],
		...over,
	});
	const first = createHost({ boot: true, cwd, sessionId: "sess-1" });
	const shared = first.dir;
	let second;
	let third;
	let fourth;
	try {
		await first.boot();
		// 本进程写的状态：procStart 相同，但 2 小时没动过（会话闲置后才真 /new）
		writeFileSync(statePath(process.pid), `${JSON.stringify(diskState({ procStart: own }), null, 2)}\n`);
		first.cleanup({ keepFiles: true });

		second = createHost({ boot: true, cwd, sessionId: "sess-2", dir: shared });
		await second.boot();
		assert.deepEqual(second.state().renewDone, ["闲置窗口里的账"], "procStart 相同 ⇒ 即使 updatedAt 是 2 小时前也必须回灌");
		assert.equal(second.state().renewCount, 3);
		assert.equal(second.state().procStart, own, "写态要带上本进程的 procStart");
		const resumedLater = second.audit().trim().split("\n").filter((l) => l.includes('"kind":"session-start"')).pop();
		assert.match(resumedLater, /"resumed":true/);

		// 别人留下的状态（死会话留 1 天 + pid 被本进程复用）：pid/cwd 一样但 procStart 不同
		writeFileSync(statePath(process.pid), `${JSON.stringify(diskState({ procStart: `${own}-reused-by-new-process` }), null, 2)}\n`);
		second.cleanup({ keepFiles: true });

		third = createHost({ boot: true, cwd, sessionId: "sess-3", dir: shared });
		await third.boot();
		assert.equal(third.state().renewCount, undefined, "procStart 不同（pid 复用）⇒ 别人的账不许灌进来");
		assert.equal(third.state().renewDone, undefined);
		const notResumed = third.audit().trim().split("\n").filter((l) => l.includes('"kind":"session-start"')).pop();
		assert.match(notResumed, /"resumed":false/);

		// 旧版扩展写下的状态（没有 procStart）：回落新鲜度闸，2 小时前 ⇒ 不回灌
		const legacy = diskState();
		writeFileSync(statePath(process.pid), `${JSON.stringify(legacy, null, 2)}\n`);
		third.cleanup({ keepFiles: true });

		fourth = createHost({ boot: true, cwd, sessionId: "sess-4", dir: shared });
		await fourth.boot();
		assert.equal(fourth.state().renewCount, undefined, "没有 procStart 的旧状态按 updatedAt 判：2 小时前不回灌");
		assert.equal(fourth.state().renewDone, undefined);
	} finally {
		if (fourth) fourth.cleanup();
		else if (third) third.cleanup();
		else second?.cleanup();
	}
});

test("收工标记绑的是会话+工单（不是目录）：写 sessionId/scope/promptHash，需求变了当天还能重新拉起", async () => {
	const host = createHost({ boot: true });
	try {
		await host.boot();
		updatePlan((p) => {
			p.projects = [{ dir: host.ctx.cwd, enabled: true, prompt: "需求A" }];
		});
		assert.match(jobFingerprint(host.ctx.cwd), /^[0-9a-f]{40}$/);
		const off = await host.callTool("auto_switch", { action: "off", note: "做完了" });
		assert.match(off.content[0].text, /本会话已收工/);
		assert.match(off.content[0].text, /不再为这份需求拉起本目录/);

		const raw = JSON.parse(readFileSync(retiredFile(host.ctx.cwd), "utf8"));
		assert.equal(raw.scope, "session");
		assert.equal(raw.sessionId, "sess-1");
		assert.equal(raw.reason, "做完了");
		assert.equal(raw.boot, true);
		assert.match(raw.promptHash, /^[0-9a-f]{40}$/);
		assert.equal(retiredToday(host.ctx.cwd), true);

		// 同一目录换了工单 ⇒ 今天的收工标记不再算数（服务可以重新拉起）
		updatePlan((p) => {
			p.projects[0].prompt = "需求B";
		});
		assert.equal(retiredToday(host.ctx.cwd), false);

		// legacy 标记（升级前写的、没有 promptHash）仍按已收工处理
		// 收工标记的日期口径是**本地日**（paths.ts:localDate，lib.sh:pi_today 同口径）：拿 UTC 的 toISOString()
		// 在 UTC 与本地不同日的时间窗（如 CST 早上）会写成昨天，这条用例就会假红。
		writeFileSync(retiredFile(host.ctx.cwd), JSON.stringify({ date: localDate(new Date()), reason: "old" }));
		assert.equal(retiredToday(host.ctx.cwd), true);
	} finally {
		host.cleanup();
	}
});

test("交接冷却：刚提醒完同一进程换会话不再乒乓（阈值低于新会话基线也不会无限换）", async () => {
	const host = createHost({ boot: true });
	try {
		process.env.PI_AUTO_HANDOFF_COOLDOWN_MS = "600000";
		await host.boot();
		host.setPercent(36);
		await host.settle("completed");
		assert.equal(host.inbox().length, 1);
		assert.ok(host.state().lastHandoffAt, "要记下提醒时刻");

		// 交接出来的新会话：基线仍超线 ⇒ 冷却期内不再提醒
		await host.settle("completed");
		assert.equal(host.inbox().length, 1, "冷却期内不再提醒");
		assert.match(host.audit(), /handoff-cooldown/);

		// 冷却可以设 0（自测/调试口径）⇒ 立刻又能提醒
		process.env.PI_AUTO_HANDOFF_COOLDOWN_MS = "0";
		await host.settle("completed");
		assert.equal(host.inbox().length, 2);
	} finally {
		host.cleanup();
	}
});

test("冷却默认值不会被空环境变量吃掉（Number(\"\")===0 的坑）", async () => {
	const host = createHost({ boot: true });
	try {
		await host.boot();
		host.setPercent(36);
		await host.settle("completed");
		assert.equal(host.inbox().length, 1);
		await host.settle("completed");
		assert.equal(host.inbox().length, 1, "未设 PI_AUTO_HANDOFF_COOLDOWN_MS ⇒ 默认 10 分钟冷却生效");
		assert.match(host.audit(), /handoff-cooldown/);
	} finally {
		host.cleanup();
	}
});

test("收工后不再弹交接提醒（retired 当天 ⇒ 手开会话分支也不 notify）", async () => {
	const host = createHost({ boot: false });
	try {
		await host.boot();
		retire(host.ctx.cwd, "agent off", { sessionId: "sess-1", boot: true });
		host.setPercent(60);
		assert.equal(await host.settle("completed"), undefined);
		assert.doesNotMatch(host.audit(), /handoff-notify/);
	} finally {
		host.cleanup();
	}
});

// ---------------------------------------------------------------- 信箱根（单一真源）
// 写方历史上各设一名（PI_AUTO_MAILBOX_DIR / PI_WECHAT_MAILBOX），读方只认 PI_MAILBOX_DIR 与两个只读别名；
// 只要有一侧漏认一个名字，就会「设了没人读、消息落进没人看的目录」。以下逐名对拍读方。
const MAILBOX_ENV_NAMES = ["PI_MAILBOX_DIR", "PI_AUTO_MAILBOX_DIR", "PI_WECHAT_MAILBOX"];

/** 清干三个信箱 env 名后打补丁，跑一段再原样还回去。 */
function withMailboxEnv(vars, fn) {
	const saved = new Map();
	for (const key of [...MAILBOX_ENV_NAMES, "HOME", "PI_CODING_AGENT_DIR"]) saved.set(key, process.env[key]);
	for (const key of MAILBOX_ENV_NAMES) delete process.env[key];
	for (const [key, value] of Object.entries(vars)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return fn();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

/** 读方的根：直接调 `bin/mailbox-send` 的 `mailbox_root()`（Python 侧），不手抄期望值。 */
const MAILBOX_SEND_BIN = join(dirname(dirname(fileURLToPath(import.meta.url))), "..", "pi-mailbox", "bin", "mailbox-send");
const MAILBOX_SEND_PROBE = `
import importlib.machinery, importlib.util, sys
loader = importlib.machinery.SourceFileLoader("mailbox_send", sys.argv[1])
spec = importlib.util.spec_from_loader("mailbox_send", loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)
print(mod.mailbox_root())
`;

function pythonMailboxRoot(vars) {
	const full = { ...process.env };
	for (const key of MAILBOX_ENV_NAMES) delete full[key];
	Object.assign(full, vars);
	return execFileSync("python3", ["-c", MAILBOX_SEND_PROBE, MAILBOX_SEND_BIN], { env: full, encoding: "utf8" }).trim();
}

test("mailboxRoot：三组 env 名逐个生效、PI_MAILBOX_DIR 胜、空串退默认、PI_CODING_AGENT_DIR 不改根", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-auto-mailbox-"));
	try {
		const primary = join(dir, "primary");
		const legacy = join(dir, "legacy");
		const wechat = join(dir, "wechat");
		const dflt = join(homedir(), ".pi", "agent", "mailbox");
		const cases = [
			[{ PI_MAILBOX_DIR: primary }, primary, "PI_MAILBOX_DIR 生效"],
			[{ PI_AUTO_MAILBOX_DIR: legacy }, legacy, "旧名 PI_AUTO_MAILBOX_DIR 仍可读（别名）"],
			[{ PI_WECHAT_MAILBOX: wechat }, wechat, "旧名 PI_WECHAT_MAILBOX 仍可读（别名）"],
			[
				{ PI_MAILBOX_DIR: primary, PI_AUTO_MAILBOX_DIR: legacy, PI_WECHAT_MAILBOX: wechat },
				primary,
				"三个全设时 PI_MAILBOX_DIR 胜",
			],
			[
				{ PI_MAILBOX_DIR: "", PI_AUTO_MAILBOX_DIR: "", PI_WECHAT_MAILBOX: "" },
				dflt,
				"空串按未设，退默认 ~/.pi/agent/mailbox（不迁移数据）",
			],
			[{ PI_MAILBOX_DIR: "", PI_WECHAT_MAILBOX: wechat }, wechat, "空串的 PI_MAILBOX_DIR 不遮住别名"],
		];
		for (const [vars, want, label] of cases) withMailboxEnv(vars, () => assert.equal(mailboxRoot(), want, label));

		// PI_CODING_AGENT_DIR 只影响 plan/session/timers 根，不许把信箱一起挪走
		withMailboxEnv({ PI_MAILBOX_DIR: primary, PI_CODING_AGENT_DIR: join(dir, "agent-dir") }, () =>
			assert.equal(mailboxRoot(), primary, "信箱根不跟 PI_CODING_AGENT_DIR"),
		);
		withMailboxEnv({ PI_CODING_AGENT_DIR: join(dir, "agent-dir") }, () =>
			assert.equal(mailboxRoot(), dflt, "默认根不跟 PI_CODING_AGENT_DIR"),
		);

		// 行为：两个都设时，投递必须落到 PI_MAILBOX_DIR（读方只认这个），别名目录不许再有件
		withMailboxEnv({ PI_MAILBOX_DIR: primary, PI_AUTO_MAILBOX_DIR: legacy, PI_CODING_AGENT_DIR: dir }, () => {
			enqueueMailbox("别名回归", { kind: "test" });
		});
		const inbox = join(primary, "inbox", String(process.pid));
		const files = readdirSync(inbox).filter((f) => f.endsWith(".json"));
		assert.equal(files.length, 1, "应投到 PI_MAILBOX_DIR");
		assert.equal(JSON.parse(readFileSync(join(inbox, files[0]), "utf8")).text, "别名回归");
		assert.equal(existsSync(join(legacy, "inbox", String(process.pid))), false, "旧名目录不许有件（否则读方收不到）");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// 跨语言逐字对拍：pi-auto（TS 写方）算出的根必须与 bin/mailbox-send（Python 读方）同一个字节串，
// 包括 `~/mbox` 的 ~ 展开 —— 两边展开方式不同就又是一个「设了没人读」。
test("mailboxRoot 与 bin/mailbox-send 的 mailbox_root() 逐字相同（三个 env 名 + 全设 + 空串 + ~ 展开）", (t) => {
	if (!existsSync(MAILBOX_SEND_BIN)) return t.skip(`找不到读方脚本 ${MAILBOX_SEND_BIN}`);
	const home = mkdtempSync(join(tmpdir(), "pi-auto-mailbox-home-"));
	try {
		const dir = join(home, "dir");
		const cases = [
			["只设 PI_WECHAT_MAILBOX", { PI_WECHAT_MAILBOX: join(dir, "wechat") }],
			["只设 PI_AUTO_MAILBOX_DIR", { PI_AUTO_MAILBOX_DIR: join(dir, "legacy") }],
			["只设 PI_MAILBOX_DIR", { PI_MAILBOX_DIR: join(dir, "primary") }],
			[
				"三个全设",
				{
					PI_MAILBOX_DIR: join(dir, "primary"),
					PI_AUTO_MAILBOX_DIR: join(dir, "legacy"),
					PI_WECHAT_MAILBOX: join(dir, "wechat"),
				},
			],
			["三个都是空串（退默认）", { PI_MAILBOX_DIR: "", PI_AUTO_MAILBOX_DIR: "", PI_WECHAT_MAILBOX: "" }],
			["PI_MAILBOX_DIR=~/mbox（~ 展开）", { PI_MAILBOX_DIR: "~/mbox" }],
		];
		for (const [label, vars] of cases) {
			const ours = withMailboxEnv(vars, () => mailboxRoot());
			const theirs = pythonMailboxRoot(vars);
			assert.equal(ours, theirs, `${label}：写方 pi-auto 与读方 mailbox-send 的根必须逐字相同`);
			assert.ok(!ours.includes("~"), `${label}：根里不许残留 ~（${ours}）`);
		}
		// `~` 真展开到 home，而不是当前工作目录下的字面量 `./~`
		assert.equal(withMailboxEnv({ PI_MAILBOX_DIR: "~/mbox" }, () => mailboxRoot()), join(homedir(), "mbox"));
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
