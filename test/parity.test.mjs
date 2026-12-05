// bash ↔ TS 同源逻辑的对拍门（2026-12-05 审计：同一份知识抄了两份，只有注释在保证一致）。
//
// lib.sh 与 extensions/pi-auto.ts 各有一份「同口径」实现：
//   pi_slug_for        ↔ slugFor        （同时是 retired/<slug>.json 的文件名）
//   pi_job_fingerprint ↔ jobFingerprint （判断「这份工单今天已收工」）
//   pi_plan_today_hash ↔ todayHash      （今日补充的重新投递判据）
// 任何一边改动而另一边没跟上，都会让「收工标记/今日补充」静默错位，所以这里逐字对拍。
//
// 跑法：node --test test/parity.test.mjs（npm run test 已包含）
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { jobFingerprint, slugFor, todayHash } from "../extensions/pi-auto.ts";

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
