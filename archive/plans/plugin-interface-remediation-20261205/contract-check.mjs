#!/usr/bin/env node
// 契约不变量检查（本批整改的机检真源，不含产品逻辑）。
//
// 用法：node contract-check.mjs [--lane L1|L2|L3|L4|L5|all]
// 输出：PASS/FAIL/SKIP <id> <证据>；退出码 0（全过或无 FAIL）/ 1（有 FAIL）
//
// 纪律：
//   - 每条检查只读源码或 import 模块做**行为**断言，不改任何产品代码；
//   - 不缓存、不联网、不依赖本机历史数据（临时目录一律 mkdtemp）；
//   - 拿不到前提（函数不存在/文件不存在）一律 FAIL，不许 SKIP 冒充通过（唯一例外：标注 SKIP 的语义检查项）。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.resolve(HERE, "../../.."); // ~/pi-plugins
const argv = process.argv.slice(2);
const laneArg = (() => {
	const i = argv.indexOf("--lane");
	return i >= 0 ? (argv[i + 1] ?? "all") : "all";
})();
const lanes = laneArg === "all" ? ["L1", "L2", "L3", "L4", "L5"] : [laneArg];

let fail = 0;
let pass = 0;
const results = [];
const ok = (id, evidence = "") => {
	pass += 1;
	results.push(`PASS ${id} ${evidence}`.trimEnd());
};
const bad = (id, evidence = "") => {
	fail += 1;
	results.push(`FAIL ${id} ${evidence}`.trimEnd());
};
const read = (rel) => {
	try {
		return fs.readFileSync(path.join(ROOT, rel), "utf8");
	} catch {
		return undefined;
	}
};

async function importTs(rel) {
	return import(pathToFileURL(path.join(ROOT, rel)).href);
}

/** 临时改 process.env 跑一段，跑完恢复。 */
function withEnv(patch, fn) {
	const saved = new Map();
	for (const [k, v] of Object.entries(patch)) {
		saved.set(k, process.env[k]);
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	try {
		return fn();
	} finally {
		for (const [k, v] of saved) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

/** 跑一节 bash（source lib.sh）拿路径口径。 */
function bashProbe(expr, env) {
	return execFileSync("bash", ["-c", `source ./lib.sh\n${expr}`], {
		cwd: path.join(ROOT, "pi-auto"),
		env: { ...process.env, ...env },
		encoding: "utf8",
		timeout: 20_000,
	}).trim();
}

const home = os.homedir();
const HOME_MAILBOX = path.join(home, ".pi", "agent", "mailbox");

// ───────────────────────────── L1：信箱单一真源 ─────────────────────────────
async function checkL1() {
	const files = [
		"pi-mailbox/index.ts",
		"pi-mailbox/bin/mailbox-send",
		"pi-auto/src/state.ts",
		"pi-session-lock/follow.mjs",
		"pi-wechat-gateway/src/config.ts",
	];
	const missing = files.filter((f) => !/PI_MAILBOX_DIR/.test(read(f) ?? ""));
	if (missing.length === 0) ok("C1 五方都认 PI_MAILBOX_DIR", `files=${files.length}`);
	else bad("C1 五方都认 PI_MAILBOX_DIR", `缺: ${missing.join(",")}`);

	const contract = read("pi-mailbox/contract.md");
	if (contract && /contractVersion/i.test(contract) && /presence/i.test(contract) && /inbox/i.test(contract)) {
		ok("C2 pi-mailbox/contract.md 存在且含版本+两类文件字段");
	} else {
		bad("C2 pi-mailbox/contract.md 存在且含版本+两类文件字段", contract ? "缺 contractVersion/presence/inbox 关键字" : "文件不存在");
	}

	let mod;
	try {
		mod = await importTs("pi-mailbox/index.ts");
	} catch (error) {
		bad("C3 mailboxRoot() 行为", `import 失败: ${String(error).slice(0, 120)}`);
		return;
	}
	if (typeof mod.mailboxRoot !== "function") {
		bad("C3 mailboxRoot() 行为", "未导出 mailboxRoot(env)");
		return;
	}
	const cases = [
		[{ PI_MAILBOX_DIR: "/tmp/mbx-x" }, "/tmp/mbx-x", "PI_MAILBOX_DIR 生效"],
		[{ PI_AUTO_MAILBOX_DIR: "/tmp/mbx-a" }, "/tmp/mbx-a", "PI_AUTO_MAILBOX_DIR 别名"],
		[{ PI_WECHAT_MAILBOX: "/tmp/mbx-w" }, "/tmp/mbx-w", "PI_WECHAT_MAILBOX 别名"],
		[{ PI_MAILBOX_DIR: "/tmp/mbx-1", PI_AUTO_MAILBOX_DIR: "/tmp/mbx-2" }, "/tmp/mbx-1", "PI_MAILBOX_DIR 优先级最高"],
		[{}, HOME_MAILBOX, "默认仍是 ~/.pi/agent/mailbox（不迁移数据）"],
	];
	const broken = [];
	for (const [env, want, label] of cases) {
		let got;
		try {
			got = mod.mailboxRoot(env);
		} catch (error) {
			broken.push(`${label}: threw ${String(error).slice(0, 60)}`);
			continue;
		}
		if (path.resolve(got) !== path.resolve(want)) broken.push(`${label}: got=${got} want=${want}`);
	}
	if (broken.length === 0) ok("C3 mailboxRoot() 行为", `${cases.length} 例`);
	else bad("C3 mailboxRoot() 行为", broken.slice(0, 3).join(" | "));

	// core.mjs 对外冻结面版本常量（pi-hub 等外部消费者靠它判兼容）
	const core = read("pi-session-lock/core.mjs") ?? "";
	const coreVer = /export const CORE_API_VERSION\s*=\s*(\d+)/.exec(core);
	if (coreVer) ok("C4b core.mjs 导出 CORE_API_VERSION", `v${coreVer[1]}`);
	else bad("C4b core.mjs 导出 CORE_API_VERSION", "core.mjs 未见 export const CORE_API_VERSION");

	// 读方仍硬编码（不经 mailboxRoot）会漏掉 override
	const idx = read("pi-mailbox/index.ts") ?? "";
	const hardcoded = (idx.match(/path\.join\(os\.homedir\(\),\s*"\.pi",\s*"agent",\s*"mailbox"\)/g) ?? []).length;
	if (hardcoded <= 1 && /PI_MAILBOX_DIR/.test(idx)) ok("C4 读方不再多处硬编码信箱根", `硬编码出现 ${hardcoded} 次`);
	else bad("C4 读方不再多处硬编码信箱根", `硬编码出现 ${hardcoded} 次`);
}

// ───────────────────────────── L2：pi-auto 状态根 + plan ─────────────────────────────
async function checkL2() {
	let mod;
	try {
		mod = await importTs("pi-auto/src/state.ts");
	} catch (error) {
		bad("C5 autoRoot() 行为", `import 失败: ${String(error).slice(0, 120)}`);
		return;
	}
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auto-contract-"));
	try {
		const agentDefault = path.join(home, ".pi", "agent", "state", "auto");
		const cases = [
			[
				{ PI_AUTO_STATE_DIR: path.join(tmp, "xdg") },
				agentDefault,
				"PI_AUTO_STATE_DIR 不再影响 autoRoot",
			],
			[{ PI_AUTO_AGENT_STATE: path.join(tmp, "agent-state") }, path.join(tmp, "agent-state"), "PI_AUTO_AGENT_STATE 生效"],
			[{}, agentDefault, "默认 <agentDir>/state/auto"],
		];
		const broken = [];
		for (const [env, want, label] of cases) {
			const got = withEnv({ PI_AUTO_AGENT_STATE: undefined, PI_AUTO_STATE_DIR: undefined, ...env }, () => mod.autoRoot());
			if (path.resolve(got) !== path.resolve(want)) broken.push(`${label}: got=${got}`);
		}
		if (broken.length === 0) ok("C5 autoRoot() 行为", `${cases.length} 例`);
		else bad("C5 autoRoot() 行为", broken.join(" | "));

		// bash ↔ TS 路径逐字相同（含 PI_AUTO_STATE_DIR 被设置的情形）
		const env = { PI_AUTO_STATE_DIR: path.join(tmp, "xdg2"), PI_AUTO_AGENT_STATE: undefined, PI_AUTO_PLAN_FILE: undefined };
		const bashPlan = bashProbe('printf "%s" "$PI_AUTO_PLAN_FILE"', env);
		// 契约是 timers/req/<pid>（lib.sh:716 与 timersReqDir(pid) 同口径），探针必须带 pid
		const bashTimers = bashProbe('printf "%s" "$PI_AUTO_AGENT_STATE/timers/req/123"', env);
		const bashSession = bashProbe('printf "%s/%s" "$PI_AUTO_AGENT_STATE" "session-123.json"', env);
		const tsPlan = withEnv({ ...env }, () => mod.planFile());
		const tsTimers = withEnv({ ...env }, () => mod.timersReqDir(123));
		const tsSession = withEnv({ ...env }, () => mod.statePath(123));
		const drift = [];
		if (path.resolve(tsPlan) !== path.resolve(bashPlan)) drift.push(`plan ts=${tsPlan} bash=${bashPlan}`);
		if (path.resolve(tsTimers) !== path.resolve(bashTimers)) drift.push(`timers ts=${tsTimers} bash=${bashTimers}`);
		if (path.resolve(tsSession) !== path.resolve(bashSession)) drift.push(`session ts=${tsSession} bash=${bashSession}`);
		if (drift.length === 0) ok("C6 bash↔TS 三个路径逐字一致（PI_AUTO_STATE_DIR 已设）", "plan/timers/session");
		else bad("C6 bash↔TS 三个路径逐字一致（PI_AUTO_STATE_DIR 已设）", drift.join(" | "));

		// plan 前向兼容：version 3 拒写 + 未知顶层键保留
		const planPath = path.join(tmp, "plan.json");
		fs.writeFileSync(
			planPath,
			JSON.stringify({
				version: 3,
				extraTop: { keep: 1 },
				today: { date: "2026-12-05", prompt: "x", hash: "h", deliveredTo: [] },
				projects: [],
				schedules: [],
			}),
		);
		const envPlan = { PI_AUTO_PLAN_FILE: planPath };
		let threw = false;
		let after;
		try {
			withEnv(envPlan, () => mod.updatePlan((p) => { p.today.prompt = "y"; }));
		} catch {
			threw = true;
		}
		try {
			after = JSON.parse(fs.readFileSync(planPath, "utf8"));
		} catch {
			after = undefined;
		}
		if (threw) {
			ok("C7 plan.json version>2 拒写", "updatePlan 抛出");
		} else if (after && after.version === 3 && after.extraTop && after.extraTop.keep === 1) {
			ok("C7 plan.json version>2 拒写", "未抛但保留 version=3 与未知顶层键");
		} else {
			bad(
				"C7 plan.json version>2 拒写",
				`未拒写且已改坏: version=${after?.version} extraTop=${JSON.stringify(after?.extraTop)}`,
			);
		}
		if (after && after.version === 2) {
			// 允许降到 2 并拒写？不允许：静默降级本身就是 §1.3 的缺陷
			if (!threw) bad("C8 未知顶层键保留", "version 被静默改写为 2");
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

// ───────────────────────────── L3：响亮失败 ─────────────────────────────
async function checkL3() {
	// wechat 版本锁
	const pkgRaw = read("pi-wechat-gateway/package.json");
	let wechatVer;
	try {
		wechatVer = JSON.parse(pkgRaw).dependencies?.["@tencent-weixin/openclaw-weixin"];
	} catch {
		wechatVer = undefined;
	}
	if (typeof wechatVer === "string" && /^\d+\.\d+\.\d+$/.test(wechatVer)) ok("C9 wechat 第三方依赖精确版本", wechatVer);
	else bad("C9 wechat 第三方依赖精确版本", `当前=${wechatVer}（需去掉 ^/~）`);

	const probe = read("pi-wechat-gateway/src/vendor-probe.ts");
	if (probe && /getUpdates/.test(probe) && /sendMessageWeixin/.test(probe)) ok("C10 wechat vendor 启动探针存在", "vendor-probe.ts");
	else bad("C10 wechat vendor 启动探针存在", probe ? "缺 getUpdates/sendMessageWeixin 检查" : "文件不存在");

	// handoff：auto 模式的可测判据
	let handoff;
	try {
		handoff = await importTs("pi-agent-handoff/extensions/pi-agent-handoff.ts");
	} catch (error) {
		bad("C11 handoff auto 模式前置判据", `import 失败: ${String(error).slice(0, 120)}`);
		handoff = undefined;
	}
	if (handoff) {
		const fn = handoff.handoffAutoReadiness;
		if (typeof fn !== "function") {
			bad("C11 handoff auto 模式前置判据", "未导出 handoffAutoReadiness(patchState)");
		} else {
			const blocked = fn("unpatched");
			const allowed = fn("patched");
			const okShape =
				blocked && blocked.ok === false && typeof blocked.reason === "string" && blocked.reason.length > 0 &&
				allowed && allowed.ok === true;
			if (okShape) ok("C11 handoff auto 模式前置判据", "unpatched→blocked(有原因)、patched→ok");
			else bad("C11 handoff auto 模式前置判据", `unpatched=${JSON.stringify(blocked)} patched=${JSON.stringify(allowed)}`);
		}
		const validate = (() => {
			try {
				return JSON.parse(read("pi-agent-handoff/package.json")).scripts?.validate ?? "";
			} catch {
				return "";
			}
		})();
		if (/--check/.test(validate)) ok("C12 handoff validate 接上 patch --check", validate);
		else bad("C12 handoff validate 接上 patch --check", `validate=${validate}`);
	}

	// write-guard：无 truncation 字段的 read 结果必须按「截断」保守处理（行为断言，不靠 grep）
	let wgMod;
	try {
		wgMod = await importTs("pi-file-write-guard/src/readkind.ts");
	} catch (error) {
		wgMod = undefined;
		bad("C13 write-guard truncation 缺失按截断处理", `import readkind.ts 失败: ${String(error).slice(0, 100)}`);
	}
	if (wgMod) {
		if (typeof wgMod.readKindOf !== "function") {
			bad("C13 write-guard truncation 缺失按截断处理", "src/readkind.ts 未导出 readKindOf(arguments, details)");
		} else {
			const cases = [
				[{}, {}, "truncated", "details 缺失（未知）⇒ 保守按截断"],
				[{}, { truncation: { truncated: true } }, "truncated", "truncation.truncated=true"],
				[{}, { truncation: { truncated: false } }, "full", "truncation.truncated=false"],
				[{ offset: 10 }, {}, "truncated", "ranged read + 无 details"],
			];
			const broken = cases
				.filter(([args, details, want]) => wgMod.readKindOf(args, details) !== want)
				.map(([args, details, want]) => `got=${wgMod.readKindOf(args, details)} want=${want}`);
			if (broken.length === 0) ok("C13 write-guard truncation 缺失按截断处理", `${cases.length} 例行为断言`);
			else bad("C13 write-guard truncation 缺失按截断处理", broken.slice(0, 2).join(" | "));
		}
	}
}

// ───────────────────────────── L4：gate 收进仓 ─────────────────────────────
function checkL4() {
	const gate = path.join(ROOT, "pi-sub-view/tests/gate.sh");
	let stat;
	try {
		stat = fs.statSync(gate);
	} catch {
		stat = undefined;
	}
	if (stat && stat.isFile()) ok("C14 pi-sub-view/tests/gate.sh 在仓内", `${stat.size}B`);
	else bad("C14 pi-sub-view/tests/gate.sh 在仓内", "不存在");
	if (stat && (stat.mode & 0o111) !== 0) ok("C15 gate.sh 可执行位"); else bad("C15 gate.sh 可执行位");
	const scripts = (() => {
		try {
			return JSON.parse(read("pi-sub-view/package.json")).scripts ?? {};
		} catch {
			return {};
		}
	})();
	if (/gate/.test(scripts.gate ?? "")) ok("C16 npm run gate 接线", scripts.gate);
	else bad("C16 npm run gate 接线", `scripts.gate=${scripts.gate}`);
	const readme = read("pi-sub-view/README.md") ?? "";
	if (/tests\/gate\.sh/.test(readme) && !/\.pi\/plans\/pi-sub-view\/gate\.sh/.test(readme)) {
		ok("C17 README 验收段指向仓内 gate");
	} else {
		bad("C17 README 验收段指向仓内 gate", /\.pi\/plans\/pi-sub-view\/gate\.sh/.test(readme) ? "仍在指 .pi/plans" : "未提 tests/gate.sh");
	}
}

// ───────────────────────────── L5：文档与杂项 ─────────────────────────────
async function checkL5() {
	const bi = read("pi-sessions-index/build-index.py") ?? "";
	if (!/y700-elden/.test(bi) && !/coolapk-desktop-dev/.test(bi)) ok("C18 sessions-index 去掉硬编码项目目录");
	else bad("C18 sessions-index 去掉硬编码项目目录", "仍含 y700-elden / coolapk-desktop-dev");

	// 行为断言：生成的 workflow 脚本必须在使用 verdict 字段前校验它，缺失即 throw
	let rcMod;
	try {
		rcMod = await importTs("pi-review-chain/extensions/pi-review-chain.ts");
	} catch (error) {
		rcMod = undefined;
		bad("C19 review-chain 缺 verdict 即失败", `import 失败: ${String(error).slice(0, 100)}`);
	}
	if (rcMod) {
		const script = rcMod.buildScript({ task: "T", fix: true, rounds: 2, reviewer: "reviewer" });
		const guard = /(!:?\s*(v1|v2)\.verdict|not in \["ok", *"blocked"\]|!\[?"ok")[\s\S]{0,240}?throw/.test(script);
		if (guard) ok("C19 review-chain 缺 verdict 即失败", "生成脚本含 verdict 校验 + throw");
		else bad("C19 review-chain 缺 verdict 即失败", "生成脚本没有「缺/非法 verdict ⇒ throw」的分支");
	}

	const undo = read("pi-undo/README.md") ?? "";
	if (/resetLeaf/.test(undo) && /(best[- ]effort|契约外)/i.test(undo)) ok("C20 undo README 标注 resetLeaf 契约外分支");
	else bad("C20 undo README 标注 resetLeaf 契约外分支", "README 提到 resetLeaf 但未标注契约外/best-effort");

	const lockReadme = read("pi-session-lock/README.md") ?? "";
	if (/CORE_API_VERSION/.test(lockReadme)) ok("C21 session-lock README 列冻结面");
	else bad("C21 session-lock README 列冻结面", "缺 CORE_API_VERSION");
}

const runners = { L1: checkL1, L2: checkL2, L3: checkL3, L4: checkL4, L5: checkL5 };
for (const lane of lanes) {
	if (!runners[lane]) {
		console.log(`FAIL unknown-lane ${lane}`);
		fail += 1;
		continue;
	}
	// 单条 lane 抛异常算 FAIL，不让检查器自己崩掉整批
	try {
		await runners[lane]();
	} catch (error) {
		bad(`${lane}-crashed`, String(error).slice(0, 160));
	}
	console.log(`--- ${lane}`);
	for (const line of results) {
		console.log(line);
	}
	results.length = 0;
}
console.log(`SUMMARY pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
