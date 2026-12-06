// bash ↔ TS 同源逻辑的对拍门（2026-12-05 审计：同一份知识抄了两份，只有注释在保证一致）。
//
// lib.sh 与 extensions/pi-auto.ts 各有一份「同口径」实现：
//   pi_slug_for        ↔ slugFor        （同时是 retired/<slug>.json 的文件名）
//   pi_job_fingerprint ↔ jobFingerprint （判断「这份工单今天已收工」）
//   pi_plan_today_hash ↔ todayHash      （今日补充的重新投递判据）
//   PI_AUTO_AGENT_STATE ↔ autoRoot()     （plan/session/timers 三处路径必须同一根）
// 任何一边改动而另一边没跟上，都会让「收工标记/今日补充/预约/计时器」静默错位，所以这里逐字对拍。
// 另有 plan.json 前向兼容格（version>2 拒写、未知顶层键不丢）。
//
// 跑法：node --test test/parity.test.mjs（npm run test 已包含）
//
// 2026-12-06：对拍从 `src/contract/*` 直接 import（不再穿过 barrel 与扩展入口），
// 另外多一条门断言 `extensions/pi-auto.ts` 仍 `export *` 同一份公开面。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import * as bgContract from "../src/contract/bg.ts";
import * as configContract from "../src/contract/config.ts";
import * as handoffContract from "../src/contract/handoff-text.ts";
import * as mailboxContract from "../src/contract/mailbox.ts";
import * as pathsContract from "../src/contract/paths.ts";
import * as planContract from "../src/contract/plan.ts";
import * as retiredContract from "../src/contract/retired.ts";
import * as timersContract from "../src/contract/timers.ts";
import { jobFingerprint } from "../src/contract/retired.ts";
import { planFile, readPlan, scheduleSlackMin, todayHash, updatePlan } from "../src/contract/plan.ts";
import { slugFor, statePath } from "../src/contract/paths.ts";
import { timersReqDir } from "../src/contract/timers.ts";

/** 契约层的 8 个文件（barrel 与扩展入口都必须与这个集合同面）。 */
const CONTRACT = {
	paths: pathsContract,
	config: configContract,
	plan: planContract,
	retired: retiredContract,
	timers: timersContract,
	bg: bgContract,
	mailbox: mailboxContract,
	"handoff-text": handoffContract,
};

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const LIB = join(REPO, "lib.sh");

/** 在一个临时 HOME 里跑 bash 侧实现（lib.sh 在 source 时按 HOME 建状态目录）。 */
function bashCall(home, expr, ...args) {
	return execFileSync("bash", ["-c", `source "${LIB}"\n${expr}`, "_", ...args], {
		env: {
			...process.env,
			HOME: home,
			PI_AUTO_AGENT_STATE: join(home, ".pi/agent/state/auto"),
			PI_AUTO_STATE_DIR: join(home, ".local/state/pi-auto"),
			PI_AUTO_LOG_DIR: join(home, ".local/state/pi-auto/logs"),
			PI_AUTO_PLAN_FILE: join(home, ".pi/agent/state/auto/plan.json"),
		},
		encoding: "utf8",
	}).trim();
}

function withHome(fn) {
	const home = mkdtempSync(join(tmpdir(), "pi-auto-parity-"));
	try {
		mkdirSync(join(home, ".pi/agent/state/auto"), { recursive: true });
		return fn(home);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

/** 临时设置/删除本进程的环境变量（TS 侧的路径解析读 process.env）。 */
function withEnv(patch, fn) {
	const saved = new Map();
	for (const [key, value] of Object.entries(patch)) {
		saved.set(key, process.env[key]);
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

/** 照调用方给的 env 跑一节 bash（不额外覆盖，undefined 的键视为删除）。 */
function bashProbe(env, expr) {
	const full = { ...process.env, ...env };
	for (const [key, value] of Object.entries(env)) if (value === undefined) delete full[key];
	return execFileSync("bash", ["-c", `source "${LIB}"\n${expr}`], { env: full, encoding: "utf8" }).trim();
}

// ---------------------------------------------------------------- slugFor

test("slugFor 与 pi_slug_for 逐字一致（含 home/多层/标点/非 home 路径）", () => {
	withHome((home) => {
		const vectors = [
			home,
			join(home, "proj-a"),
			join(home, "a/b/c"),
			join(home, "a.b@c"),
			join(home, "中文 目录"),
			"/tmp/lobcorp-remake-rs",
			"/tmp/parity-nohome/a/b",
		];
		// TS 侧用 os.homedir()（读 $HOME），所以对拍期间把本进程的 HOME 也指到临时家目录
		const realHome = process.env.HOME;
		process.env.HOME = home;
		try {
			for (const dir of vectors) {
				if (dir.startsWith(home)) mkdirSync(dir, { recursive: true }); // 非 home 路径只比算法，不落地
				assert.equal(slugFor(dir), bashCall(home, 'pi_slug_for "$1"', dir), `slug 口径漂移：${dir}`);
			}
		} finally {
			if (realHome === undefined) delete process.env.HOME;
			else process.env.HOME = realHome;
		}
	});
});

// ---------------------------------------------------------------- 今日补充 hash

test("todayHash 与 pi_plan_today_hash 逐字一致（含空作用域/中文/换行）", () => {
	withHome((home) => {
		const cases = [
			["今天顺手把 docs-health 清完", join(home, "pi-plugins")],
			["广播补充", ""],
			["多行\n补充", join(home, "x")],
		];
		for (const [prompt, dir] of cases) {
			assert.equal(todayHash(prompt, dir), bashCall(home, 'pi_plan_today_hash "$1" "$2"', prompt, dir), `today hash 漂移：${prompt}`);
		}
	});
});

// ---------------------------------------------------------------- 工单指纹

test("jobFingerprint 与 pi_job_fingerprint 逐字一致（plan.json 的 projects/today 两种来源）", () => {
	withHome((home) => {
		const planFile = join(home, ".pi/agent/state/auto/plan.json");
		const proj = join(home, "proj-a");
		const other = join(home, "proj-b");
		mkdirSync(proj, { recursive: true });
		mkdirSync(other, { recursive: true });
		const today = new Date();
		const localToday = new Date(today.getTime() - today.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);

		const plan = {
			version: 2,
			today: { date: localToday, dir: proj, prompt: "今天的补充", hash: "", deliveredTo: [] },
			projects: [
				{ dir: proj, enabled: true, prompt: "长期自动化需求" },
				{ dir: other, enabled: true, prompt: "" },
			],
			schedules: [],
		};
		writeFileSync(planFile, JSON.stringify(plan));

		// 进程内 TS 侧读同一份 plan.json
		process.env.PI_AUTO_PLAN_FILE = planFile;
		try {
			for (const dir of [proj, other]) {
				assert.equal(
					jobFingerprint(dir),
					bashCall(home, 'pi_job_fingerprint "$1"', dir),
					`工单指纹漂移：${dir}（收工标记会因此错位/当天被重复拉起）`,
				);
			}
			// 今日补充换了 ⇒ 指纹必须变（这是「需求变了就能重新拉起」的判据）
			const before = jobFingerprint(proj);
			writeFileSync(planFile, JSON.stringify({ ...plan, today: { ...plan.today, prompt: "换了补充" } }));
			assert.notEqual(jobFingerprint(proj), before);
			assert.equal(jobFingerprint(proj), bashCall(home, 'pi_job_fingerprint "$1"', proj), "改过 today 之后仍要一致");
		} finally {
			delete process.env.PI_AUTO_PLAN_FILE;
		}
	});
});

test("plan.json 跨天/过期判据：bash 的 pi_plan_tick 不该把 TS 写的 today 误判成脏", () => {
	// 只验 hash 契约的那一半：TS 算出的 today.hash 必须等于 bash 重算的结果，
	// 否则每个 tick 都会把 deliveredTo 重置、同一份补充被反复投递。
	withHome((home) => {
		const dir = join(home, "proj-a");
		mkdirSync(dir, { recursive: true });
		const prompt = "今天只做这一件";
		const tsHash = todayHash(prompt, dir);
		assert.equal(tsHash, bashCall(home, 'pi_plan_today_hash "$1" "$2"', prompt, dir));
	});
});

// ---------------------------------------------------------------- 状态根（三处路径）

/**
 * 2026-12-05 审计 §1.2：`PI_AUTO_STATE_DIR` 一度在 TS 侧被当成状态根，而 bash 侧它只是
 * CLI 运行态/日志根 ⇒ 设了它之后 plan/timers/session 三处读写分裂（预约写进去 daemon 看不到、
 * `pi-auto timer set` 投不到插件、daemon 扫不到任何 session-*.json）。
 * 这里对同一份 env 逐字对拍三处路径：状态根只认 `PI_AUTO_AGENT_STATE`（默认 `<agentDir>/state/auto`）。
 */
test("状态根：同一 env 下 bash 与 TS 的 plan/session/timers 路径逐字一致（含 PI_AUTO_STATE_DIR 已设）", () => {
	withHome((home) => {
		const pid = 4321;
		const agentDir = join(home, ".pi", "agent");
		const scenarios = [
			{
				label: "只设 PI_AUTO_STATE_DIR（CLI 运行态）⇒ 状态根不受影响",
				env: {
					HOME: home,
					PI_CODING_AGENT_DIR: agentDir,
					PI_AUTO_STATE_DIR: join(home, ".local", "state", "pi-auto"),
					PI_AUTO_AGENT_STATE: undefined,
					PI_AUTO_PLAN_FILE: undefined,
				},
				wantRoot: join(agentDir, "state", "auto"),
				wantPlan: join(agentDir, "state", "auto", "plan.json"),
			},
			{
				label: "PI_AUTO_AGENT_STATE 覆盖（两侧同名同义）",
				env: {
					HOME: home,
					PI_CODING_AGENT_DIR: agentDir,
					PI_AUTO_STATE_DIR: join(home, ".local", "state", "pi-auto"),
					PI_AUTO_AGENT_STATE: join(home, "agent-state"),
					PI_AUTO_PLAN_FILE: undefined,
				},
				wantRoot: join(home, "agent-state"),
				wantPlan: join(home, "agent-state", "plan.json"),
			},
			{
				label: "PI_AUTO_PLAN_FILE 只改 plan 一处，session/timers 仍走状态根",
				env: {
					HOME: home,
					PI_CODING_AGENT_DIR: agentDir,
					PI_AUTO_STATE_DIR: join(home, ".local", "state", "pi-auto"),
					PI_AUTO_AGENT_STATE: undefined,
					PI_AUTO_PLAN_FILE: join(home, "explicit", "plan.json"),
				},
				wantRoot: join(agentDir, "state", "auto"),
				wantPlan: join(home, "explicit", "plan.json"),
			},
		];
		for (const { label, env, wantRoot, wantPlan } of scenarios) {
			const bashPlan = bashProbe(env, 'printf "%s" "$PI_AUTO_PLAN_FILE"');
			const bashTimers = bashProbe(env, `printf "%s" "$PI_AUTO_AGENT_STATE/timers/req/${pid}"`);
			const bashSession = bashProbe(env, `printf "%s/%s" "$PI_AUTO_AGENT_STATE" "session-${pid}.json"`);
			const [tsPlan, tsTimers, tsSession] = withEnv(env, () => [planFile(), timersReqDir(pid), statePath(pid)]);
			assert.equal(tsPlan, bashPlan, `${label}：plan 路径漂移`);
			assert.equal(tsTimers, bashTimers, `${label}：timers 路径漂移`);
			assert.equal(tsSession, bashSession, `${label}：session 路径漂移`);
			assert.equal(tsPlan, wantPlan, `${label}：plan 路径不合 D2`);
			assert.equal(tsTimers, join(wantRoot, "timers", "req", String(pid)), `${label}：timers 根不合 autoRoot()`);
			assert.equal(tsSession, join(wantRoot, `session-${pid}.json`), `${label}：session 根不合 autoRoot()`);
		}
	});
});

// ---------------------------------------------------------------- plan.json 前向兼容

test("plan.json 前向兼容：version>2 拒写且原文件字节不变，未知顶层键不丢", () => {
	withHome((home) => {
		const file = join(home, ".pi", "agent", "state", "auto", "plan.json");
		const future = {
			version: 3,
			extraTop: { keep: 1 },
			futureFlag: true,
			today: { date: "2026-12-05", prompt: "x", hash: "h", deliveredTo: [] },
			projects: [],
			schedules: [],
		};
		const original = `${JSON.stringify(future, null, 2)}\n`;
		writeFileSync(file, original);
		withEnv({ PI_AUTO_PLAN_FILE: file }, () => {
			// 读可以（只读视图按盘上的版本号原样保留，不静默降级）
			assert.equal(readPlan().version, 3);
			assert.throws(() => updatePlan((plan) => (plan.today.prompt = "y")), /version=3/, "未来版本必须拒写");
			assert.throws(() => updatePlan((plan) => (plan.today.prompt = "y")), /升级/, "错误文案要给升级指引");
		});
		assert.equal(readFileSync(file, "utf8"), original, "拒写后原文件必须一个字节都不变");

		// 同版本（2）写回：未知顶层键保留，version 不被改写
		const v2 = { version: 2, extraTop: { keep: 2 }, futureFlag: false, today: future.today, projects: [], schedules: [] };
		writeFileSync(file, `${JSON.stringify(v2, null, 2)}\n`);
		withEnv({ PI_AUTO_PLAN_FILE: file }, () => {
			updatePlan((plan) => (plan.today.prompt = "y"));
		});
		const after = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(after.version, 2, "version 不得被静默改写");
		assert.deepEqual(after.extraTop, { keep: 2 }, "未知顶层键必须保留");
		assert.equal(after.futureFlag, false, "未知顶层键必须保留");
		assert.equal(after.today.prompt, "y", "认识的部分照常写入");
	});
});

// ---------------------------------------------------------------- 入口 re-export 门

// 契约层可以继续切分，但 `extensions/pi-auto.ts` 必须仍是同一份公开面（`export * from "../src/state.ts"`）：
// 只改 barrel 不改扩展（或反过来）会让「测试拿到的」与「宿主插件加载到的」不是同一套符号，
// 而且 ESM 的 `export *` 遇到重名会**静默丢符号**，所以这里按契约层逐个点名，缺一个就红。
test("extensions/pi-auto.ts 仍 re-export 契约层全部公开符号（barrel / 扩展入口同面）", async () => {
	const barrel = await import("../src/state.ts");
	const ext = await import("../extensions/pi-auto.ts");
	const owned = Object.entries(CONTRACT).flatMap(([file, mod]) => Object.keys(mod).map((name) => ({ file, name, value: mod[name] })));
	assert.deepEqual(
		Object.keys(barrel).sort(),
		owned.map((entry) => entry.name).sort(),
		"src/state.ts 必须只做 export *：不得新增、漏掉或因重名被 ESM 静默丢弃的符号",
	);
	const missing = owned.filter((entry) => !(entry.name in ext)).map((entry) => `${entry.file}:${entry.name}`);
	assert.deepEqual(missing, [], "扩展入口漏了契约层符号（有人只改了一处）");
	for (const entry of owned) {
		assert.equal(ext[entry.name], entry.value, `${entry.file}.${entry.name} 在扩展入口不是同一个导出`);
	}
	assert.equal(typeof ext.default, "function", "扩展入口的 default 必须仍是插件工厂");
});

// ---------------------------------------------------------------- 注册面门

// 语义拆分（src/contract → src/session）只许挪代码，不许改对外契约：工具名/命令名/钩子名是宿主与
// prompt 里写死的东西（`auto_switch`、`/timer`、`agent_before_settle`…），少一个或多一个都是行为变更。
// 这里按注册顺序逐字锁住三张表；注册面由 extensions/pi-auto.ts 的装配决定，拆到哪一层都必须回到这三张表。
const REGISTERED = {
	tools: ["auto_switch", "auto_schedule", "auto_today", "auto_timer", "auto_bg"],
	commands: ["auto", "timer"],
	events: ["agent_before_settle", "agent_settled", "turn_end", "tool_execution_start", "session_start", "session_shutdown"],
	// tool_execution_start 是 2026-12-06 有意新增的（不是拆分时笔误）：stall 判据改用「最后一次活动写盘」，
	// 长工具调用期间也要刷新 updatedAt。下一次改注册面请同样在这里补一行理由。
};

test("扩展注册面：工具/命令/钩子的 name 集合与拆分前逐字相同", async () => {
	// 扩展在子代理/async runner 进程里故意不注册：先把这些判据摘掉，测的是宿主会话形态。
	const saved = new Map();
	for (const key of ["PI_SUBAGENT_CHILD", "PI_SUBAGENT_PARENT_SESSION", "PI_SUBAGENT_DEPTH", "PI_FABRIC_DEPTH", "PI_FABRIC_AGENT_NAME", "PI_ASYNC_NATIVE_RUNNER"]) {
		saved.set(key, process.env[key]);
		delete process.env[key];
	}
	const tools = [];
	const commands = [];
	const events = [];
	try {
		const ext = await import("../extensions/pi-auto.ts");
		ext.default({
			registerTool: (def) => tools.push(def.name),
			registerCommand: (name) => commands.push(name),
			on: (event) => events.push(event),
			sendUserMessage: () => Promise.resolve(),
		});
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
	assert.deepEqual({ tools, commands, events }, REGISTERED, "注册面变了：工具名/命令名/钩子名是对外契约，语义拆分不许动");
});

// ---------------------------------------------------------------- 预约迟到窗口（schedules）
// 判据在 bash（pi_plan_sched_due / overdue），TS 只提供同一份默认值给 auto_schedule 的文案。
// 两边的默认值一旦漂移，「预约定成错过」的门槛就会跟人看到的不一样，所以这里对拍默认值与 env 覆盖。
test("预约迟到窗口：TS 默认值与 lib.sh 的 PI_AUTO_SCHED_SLACK_MIN 同源（含 env 覆盖）", () => {
	const bashDefault = bashProbe({ PI_AUTO_SCHED_SLACK_MIN: undefined }, 'printf %s "$PI_AUTO_SCHED_SLACK_MIN"');
	assert.equal(bashDefault, "90");
	assert.equal(scheduleSlackMin({}), Number(bashDefault));
	for (const value of ["0", "15", "240"]) {
		const fromBash = bashProbe({ PI_AUTO_SCHED_SLACK_MIN: value }, 'printf %s "$PI_AUTO_SCHED_SLACK_MIN"');
		assert.equal(scheduleSlackMin({ PI_AUTO_SCHED_SLACK_MIN: value }), Number(fromBash));
	}
});
