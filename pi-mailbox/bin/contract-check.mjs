#!/usr/bin/env node
// 跨仓契约 gate（唯一机检真源，不含产品逻辑）——「同一条判据下次自动红」。
//
// 用法：node pi-mailbox/bin/contract-check.mjs
// 输出：PASS|FAIL <id> <证据>，末行 `SUMMARY pass=N fail=N`
// 退出码：0 全过 / 1 有 FAIL / 77 诚实 SKIP（脚本自身位置向上找不到 pi-plugins 根，如 CI 单仓 checkout）
//
// 纪律：
//   - 每条检查只读源码或 import 模块做**行为**断言，不改任何产品代码；
//   - 不联网、不依赖本机历史数据，临时目录一律 mkdtemp 并在 finally 里删；
//   - 拿不到前提（文件/函数不存在）一律 FAIL，不许 SKIP 冒充通过；唯一 SKIP 是「不在 pi-plugins 检出里」。
//
// 检查项以 2026-12-05 `.pi/plans/plugin-interface-remediation-20261205/contract-check.mjs` 的 C1–C13 为底，
// 删掉 4 个退役插件（sub-view / sessions-index / undo / review-chain）的 7 条：
//   C1 4 份 mailboxRoot 行为同式 · C2 contract.md 与读方版本一致 · C3 读方无多处硬编码信箱根
//   C4 core.mjs CORE_API_VERSION 冻结面 · C5 autoRoot() 行为
//   C6 pi-auto 路径口径（state/timers/bg 同根）· C7 pi-auto 不再当信箱写方 · C8 pi-auto 单元分层
//   C9 wechat 依赖精确版本
//   C10 wechat vendor 探针 · C11 handoff auto 前置判据 · C12 handoff validate 接 --check
//   C13 write-guard 缺 truncation 按截断
// 2026-12-06 衔接整改批新增（handoff × pi-auto × mailbox 的这条链路本身进 gate）：
//   C14 /handoff-new 命令名同源 · C15 brief 32 KiB 上限同源 + 命令通道拒绝
//   C16 pi-auto 会话状态回灌不变量 · C17 pi-auto 无 tmux/守护进程残留
// 2026-12-07 pi-auto 2.0（单元化 + 自唤醒改走 pi.sendUserMessage）：
//   C1 去 pi-auto 写方；C6 bash↔TS 对拍（lib.sh 1.0 已删）改为同根路径口径；
//   C7/C8 plan.json 两条（plan.json 1.0 已删）改为「不自写信箱」「单元分层」；C17 CLI 停滞支改为残留检查。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const home = os.homedir();
const AGENT_DIR = path.join(home, ".pi", "agent");

/**
 * pi-plugins 根 = 从脚本自身位置向上第一个同时含 `registry.tsv` 与 `pi-agent-handoff/` 的目录。
 * 单仓 CI checkout 里没有兄弟目录 ⇒ 返回 undefined，调用方走 77 诚实 SKIP（不是假 PASS）。
 */
function findPluginsRoot(start) {
	let dir = path.resolve(start);
	for (;;) {
		if (fs.existsSync(path.join(dir, "registry.tsv")) && fs.existsSync(path.join(dir, "pi-agent-handoff"))) return dir;
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

const ROOT = findPluginsRoot(HERE);
if (!ROOT) {
	console.log(`SKIP contract-check 从 ${HERE} 向上找不到 pi-plugins 根（需同时含 registry.tsv 与 pi-agent-handoff）`);
	console.log("SUMMARY pass=0 fail=0");
	process.exit(77);
}

let pass = 0;
let fail = 0;
const ok = (id, evidence = "") => {
	pass += 1;
	console.log(`PASS ${id} ${evidence}`.trimEnd());
};
const bad = (id, evidence = "") => {
	fail += 1;
	console.log(`FAIL ${id} ${evidence}`.trimEnd());
};
const short = (error) => String(error?.message ?? error).replace(/\s+/g, " ").slice(0, 140);
const read = (rel) => {
	try {
		return fs.readFileSync(path.join(ROOT, rel), "utf8");
	} catch {
		return undefined;
	}
};
const importTs = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const json = (rel) => {
	try {
		return JSON.parse(read(rel));
	} catch {
		return undefined;
	}
};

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

/** 同 withEnv，但等 async fn 跑完才恢复（finally 不能只等同步返回）。 */
async function withEnvAsync(patch, fn) {
	const saved = new Map();
	for (const [k, v] of Object.entries(patch)) {
		saved.set(k, process.env[k]);
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	try {
		return await fn();
	} finally {
		for (const [k, v] of saved) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

/** 扩展在子代理进程里**故意不注册**（inChildProcess()）；契约 gate 自身可能就跑在子代理里，先清掉这些判据。 */
const CHILD_ENV = [
	"PI_SUBAGENT_CHILD",
	"PI_SUBAGENT_DEPTH",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_SUBAGENT_RUN_ID",
	"PI_SUBAGENT_INDEX",
	"PI_ASYNC_NATIVE_RUNNER",
	"PI_FABRIC_DEPTH",
	"PI_FABRIC_AGENT_NAME",
];
const childEnvCleared = Object.fromEntries(CHILD_ENV.map((name) => [name, undefined]));

/** 带 cache-busting 查询串重新 import 一份模块（模块级的目录常量按当时的 env 求值）。 */
function freshImport(rel, tag) {
	return import(`${pathToFileURL(path.join(ROOT, rel)).href}?contract-${tag}-${Date.now()}-${Math.random()}`);
}

/** 跑一节 bash（source pi-auto/lib.sh）拿路径口径；undefined 的环境变量真的不传。 */
function bashProbe(script, env) {
	const merged = Object.fromEntries(Object.entries({ ...process.env, ...env }).filter(([, v]) => v !== undefined));
	return execFileSync("bash", ["-c", `source ./lib.sh\n${script}`], {
		cwd: path.join(ROOT, "pi-auto"),
		env: merged,
		encoding: "utf8",
		timeout: 20_000,
	}).trim();
}

// ───────────────────────────── C1–C4：信箱根单一真源 ─────────────────────────────

/** 4 份实现（读方 1 + 写方 3）必须同式：同一组 env 下算出同一个绝对路径。
 * pi-auto 2.0 起不再是写方（自唤醒走 pi.sendUserMessage），见 C7。 */
const MAILBOX_IMPLS = [
	["pi-mailbox/index.ts", "读方 mailbox"],
	["pi-session-lock/core.mjs", "写方 session-lock"],
	["pi-session-follow/lib/mailbox.js", "写方 session-follow"],
	["pi-wechat-gateway/src/config.ts", "写方 wechat"],
];

async function checkMailboxRoots() {
	const id = "C1 四方 mailboxRoot 行为同式";
	const loaded = [];
	const failed = [];
	for (const [rel, label] of MAILBOX_IMPLS) {
		try {
			const mod = await importTs(rel);
			if (typeof mod.mailboxRoot !== "function") failed.push(`${label} 未导出 mailboxRoot`);
			else loaded.push([label, mod.mailboxRoot]);
		} catch (error) {
			failed.push(`${label} import 失败: ${short(error)}`);
		}
	}
	if (failed.length > 0) {
		bad(id, failed.join(" | "));
		return;
	}
	const cases = [
		[{ PI_MAILBOX_DIR: "/tmp/mbx-main" }, "/tmp/mbx-main", "PI_MAILBOX_DIR"],
		[{ PI_AUTO_MAILBOX_DIR: "/tmp/mbx-auto" }, "/tmp/mbx-auto", "旧名 PI_AUTO_MAILBOX_DIR"],
		[{ PI_WECHAT_MAILBOX: "/tmp/mbx-wechat" }, "/tmp/mbx-wechat", "旧名 PI_WECHAT_MAILBOX"],
		[
			{ PI_MAILBOX_DIR: "/tmp/mbx-1", PI_AUTO_MAILBOX_DIR: "/tmp/mbx-2", PI_WECHAT_MAILBOX: "/tmp/mbx-3" },
			"/tmp/mbx-1",
			"PI_MAILBOX_DIR 优先级最高",
		],
		[{ PI_MAILBOX_DIR: "   ", PI_AUTO_MAILBOX_DIR: "/tmp/mbx-blank" }, "/tmp/mbx-blank", "空白按未设"],
		[{ PI_MAILBOX_DIR: "~/mbox" }, path.join(home, "mbox"), "~ 前缀两侧都展开"],
		[{ PI_CODING_AGENT_DIR: "/tmp/agent-elsewhere" }, path.join(AGENT_DIR, "mailbox"), "默认不跟 PI_CODING_AGENT_DIR"],
		[{}, path.join(AGENT_DIR, "mailbox"), "默认 <home>/.pi/agent/mailbox"],
	];
	const drift = [];
	for (const [env, want, label] of cases) {
		for (const [impl, fn] of loaded) {
			let got;
			try {
				got = fn({ ...env });
			} catch (error) {
				drift.push(`${impl} ${label} 抛异常: ${short(error)}`);
				continue;
			}
			if (path.resolve(got) !== path.resolve(want)) drift.push(`${impl} ${label}: got=${got} want=${want}`);
		}
	}
	if (drift.length === 0) ok(id, `${loaded.length} 份 × ${cases.length} 例（含 ~ 展开/空值/优先级/默认根）`);
	else bad(id, drift.slice(0, 4).join(" | "));
}

async function checkContractDoc() {
	const id = "C2 contract.md 与读方版本一致";
	const doc = read("pi-mailbox/contract.md");
	if (!doc) {
		bad(id, "pi-mailbox/contract.md 不存在");
		return;
	}
	let readerVersion;
	try {
		readerVersion = (await importTs("pi-mailbox/index.ts")).CONTRACT_VERSION;
	} catch (error) {
		bad(id, `import pi-mailbox/index.ts 失败: ${short(error)}`);
		return;
	}
	const declared = Number(/contractVersion\s*[:：]\s*(\d+)/.exec(doc)?.[1]);
	const missingDirs = ["presence", "inbox", "logs"].filter((d) => !doc.includes(`${d}/`));
	const problems = [];
	if (!Number.isInteger(declared)) problems.push("contract.md 缺 contractVersion 数字");
	else if (declared !== readerVersion) problems.push(`contract.md=v${declared} 读方 CONTRACT_VERSION=${readerVersion}`);
	if (!/mailboxRoot/.test(doc)) problems.push("contract.md 未提 mailboxRoot");
	if (missingDirs.length > 0) problems.push(`缺子目录: ${missingDirs.join(",")}`);
	if (problems.length === 0) ok(id, `contractVersion=${readerVersion} + presence/inbox/logs + mailboxRoot`);
	else bad(id, problems.join(" | "));
}

function checkNoHardcodedRoot() {
	const id = "C3 读方不再多处硬编码信箱根";
	const idx = read("pi-mailbox/index.ts") ?? "";
	const hardcoded = (idx.match(/path\.join\(os\.homedir\(\),\s*"\.pi",\s*"agent",\s*"mailbox"\)/g) ?? []).length;
	if (hardcoded <= 1 && /PI_MAILBOX_DIR/.test(idx)) ok(id, `硬编码 ${hardcoded} 次（只应在 mailboxRoot 默认分支）`);
	else bad(id, `硬编码 ${hardcoded} 次 / PI_MAILBOX_DIR 缺失`);
}

function checkCoreApiVersion() {
	const id = "C4 core.mjs CORE_API_VERSION 冻结面";
	const core = read("pi-session-lock/core.mjs") ?? "";
	const version = /export const CORE_API_VERSION\s*=\s*(\d+)/.exec(core);
	const readme = read("pi-session-lock/README.md") ?? "";
	const problems = [];
	if (!version) problems.push("core.mjs 未见 export const CORE_API_VERSION");
	if (!/CORE_API_VERSION/.test(readme)) problems.push("pi-session-lock/README.md 未列冻结面");
	if (problems.length === 0) ok(id, `CORE_API_VERSION=${version[1]} + README 已列`);
	else bad(id, problems.join(" | "));
}

// ───────────────────────────── C5–C8：pi-auto 状态根与 plan ─────────────────────────────

async function checkAutoRoot() {
	const id = "C5 autoRoot() 行为";
	let mod;
	try {
		mod = await importTs("pi-auto/src/contract.ts");
	} catch (error) {
		bad(id, `import 失败: ${short(error)}`);
		return;
	}
	if (typeof mod.autoRoot !== "function") {
		bad(id, "pi-auto/src/contract.ts 未导出 autoRoot()");
		return;
	}
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-autoroot-"));
	try {
		const defaultRoot = path.join(AGENT_DIR, "state", "auto");
		const cases = [
			[{ PI_AUTO_STATE_DIR: path.join(tmp, "xdg") }, defaultRoot, "PI_AUTO_STATE_DIR 不影响 autoRoot"],
			[{ PI_AUTO_AGENT_STATE: path.join(tmp, "agent-state") }, path.join(tmp, "agent-state"), "PI_AUTO_AGENT_STATE 生效"],
			[{}, defaultRoot, "默认 <agentDir>/state/auto"],
		];
		const drift = [];
		for (const [env, want, label] of cases) {
			const clean = { PI_AUTO_AGENT_STATE: undefined, PI_AUTO_STATE_DIR: undefined, PI_CODING_AGENT_DIR: undefined, ...env };
			const got = withEnv(clean, () => mod.autoRoot());
			if (path.resolve(got) !== path.resolve(want)) drift.push(`${label}: got=${got} want=${want}`);
		}
		if (drift.length === 0) ok(id, `${cases.length} 例`);
		else bad(id, drift.join(" | "));
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

/** C6：pi-auto 的三类落盘路径必须同根（`autoRoot()` 一个口径，不许各算一份）。 */
async function checkAutoPaths() {
	const id = "C6 pi-auto 路径口径（state/timers/bg 同根）";
	let mod;
	try {
		mod = await importTs("pi-auto/src/contract.ts");
	} catch (error) {
		bad(id, `import 失败: ${short(error)}`);
		return;
	}
	const missing = ["statePath", "timersPath", "bgIndexPath", "autoRoot"].filter((k) => typeof mod[k] !== "function");
	if (missing.length) {
		bad(id, `contract.ts 未导出 ${missing.join("/")}`);
		return;
	}
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-paths-"));
	try {
		const env = { PI_AUTO_AGENT_STATE: tmp, PI_AUTO_STATE_DIR: undefined, PI_CODING_AGENT_DIR: undefined };
		const drift = [];
		withEnv(env, () => {
			const root = path.resolve(mod.autoRoot());
			for (const [label, file, want] of [
				["state", mod.statePath(7), path.join(root, "session-7.json")],
				["timers", mod.timersPath(7), path.join(root, "timers", "7.json")],
				["bg", mod.bgIndexPath(7), path.join(root, "bg", "7.json")],
			]) {
				if (path.resolve(file) !== path.resolve(want)) drift.push(`${label} got=${file} want=${want}`);
			}
		});
		if (drift.length === 0) ok(id, "session/timers/bg 三路径同根（PI_AUTO_AGENT_STATE 已设）");
		else bad(id, drift.join(" | "));
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

/** C7：pi-auto 自唤醒不再写文件信箱（`pi.sendUserMessage` 直投）；写方清单与源码双向对拍。 */
function checkAutoNoMailboxWriter() {
	const id = "C7 pi-auto 不再是信箱写方";
	const contract = read("pi-mailbox/contract.md") ?? "";
	const inDoc = /\|\s*\d+\s*\|[^\n]*pi-auto[^\n]*enqueueMailbox/.test(contract);
	/** 去注释后的源码（注释里写「以前绕信箱」不算写方）。 */
	const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
	const files = [];
	const walk = (dir) => {
		let names;
		try {
			names = fs.readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			const full = path.join(dir, name);
			if (fs.statSync(full).isDirectory()) walk(full);
			else if (/\.tsx?$/.test(name)) files.push(full);
		}
	};
	walk(path.join(ROOT, "pi-auto", "src"));
	walk(path.join(ROOT, "pi-auto", "extensions"));
	const codeHits = files.filter((f) => /enqueueMailbox\s*\(|mailboxRoot\s*\(/.test(stripComments(fs.readFileSync(f, "utf8"))));
	const problems = [];
	if (inDoc) problems.push("contract.md 写方清单仍列 pi-auto/enqueueMailbox");
	if (codeHits.length) problems.push(`源码仍有信箱写方：${codeHits.map((f) => path.relative(ROOT, f)).slice(0, 3).join("/")}`);
	if (problems.length === 0) ok(id, `${files.length} 个源码文件无信箱写方；contract.md 已去 pi-auto`);
	else bad(id, problems.join(" | "));
}

/** C8：单元分层可机检（kit ← policy ← units ← 唯一入口；units 之间零 import）。 */
function checkAutoUnits() {
	const id = "C8 pi-auto 单元分层";
	const src = path.join(ROOT, "pi-auto", "src");
	const files = [];
	const walk = (dir) => {
		for (const name of fs.readdirSync(dir)) {
			const full = path.join(dir, name);
			if (fs.statSync(full).isDirectory()) walk(full);
			else if (/\.ts$/.test(name)) files.push(full);
		}
	};
	walk(src);
	const unitOf = (rel) => /^units\/([^/]+)\//.exec(rel)?.[1] ?? null;
	const problems = [];
	for (const file of files) {
		const rel = path.relative(src, file).split(path.sep).join("/");
		const text = fs.readFileSync(file, "utf8");
		for (const spec of [...text.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1])) {
			if (!spec.startsWith(".")) {
				if (/tmux|mailbox/i.test(spec)) problems.push(`${rel} import ${spec}`);
				continue;
			}
			const target = path.relative(src, path.resolve(path.dirname(file), spec)).split(path.sep).join("/");
			const from = unitOf(rel);
			const to = unitOf(target);
			if (from && to && from !== to) problems.push(`${rel} → ${target}（跨单元）`);
			if (rel.startsWith("kit/") && to !== null) problems.push(`${rel} → ${target}（kit 不许 import units）`);
			if (rel.startsWith("policy/") && to !== null) problems.push(`${rel} → ${target}（policy 只许 import kit）`);
		}
	}
	const entries = json("pi-auto/package.json")?.pi?.extensions;
	if (!Array.isArray(entries) || entries.length !== 1) problems.push(`pi.extensions=${JSON.stringify(entries)}（需唯一入口）`);
	if (problems.length === 0) ok(id, `${files.length} 个源文件依赖方向成立；入口 ${entries?.[0]}`);
	else bad(id, problems.slice(0, 3).join(" | "));
}

// ───────────────────────────── C9–C12：wechat / handoff ─────────────────────────────

function checkWechatVendorVersion() {
	const id = "C9 wechat 第三方依赖精确版本";
	const version = json("pi-wechat-gateway/package.json")?.dependencies?.["@tencent-weixin/openclaw-weixin"];
	if (typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version)) ok(id, version);
	else bad(id, `当前=${version}（需去掉 ^/~）`);
}

function checkWechatVendorProbe() {
	const id = "C10 wechat vendor 启动探针存在";
	const probe = read("pi-wechat-gateway/src/vendor-probe.ts");
	if (probe && /getUpdates/.test(probe) && /sendMessageWeixin/.test(probe)) ok(id, "vendor-probe.ts 检查 getUpdates+sendMessageWeixin");
	else bad(id, probe ? "缺 getUpdates/sendMessageWeixin 检查" : "src/vendor-probe.ts 不存在");
}

async function checkHandoffReadiness() {
	const id = "C11 handoff auto 前置判据";
	let mod;
	try {
		mod = await importTs("pi-agent-handoff/extensions/pi-agent-handoff.ts");
	} catch (error) {
		bad(id, `import 失败: ${short(error)}`);
		return;
	}
	if (typeof mod.handoffAutoReadiness !== "function") {
		bad(id, "未导出 handoffAutoReadiness(patchState)");
		return;
	}
	const blocked = mod.handoffAutoReadiness("unpatched");
	const absent = mod.handoffAutoReadiness("absent");
	const allowed = mod.handoffAutoReadiness("patched");
	const blockedOk = (r) => r && r.ok === false && typeof r.reason === "string" && r.reason.length > 0;
	if (blockedOk(blocked) && blockedOk(absent) && allowed?.ok === true) ok(id, "unpatched/absent→blocked(有原因)、patched→ok");
	else bad(id, `unpatched=${JSON.stringify(blocked)} absent=${JSON.stringify(absent)} patched=${JSON.stringify(allowed)}`);
}

function checkHandoffValidate() {
	const id = "C12 handoff validate 接上 patch --check";
	const validate = json("pi-agent-handoff/package.json")?.scripts?.validate ?? "";
	if (/--check/.test(validate)) ok(id, validate);
	else bad(id, `validate=${validate}`);
}

// ───────────────────────────── C13：write-guard fail-closed ─────────────────────────────

async function checkWriteGuardTruncation() {
	const id = "C13 write-guard 缺 truncation 按截断处理";
	let mod;
	try {
		mod = await importTs("pi-file-write-guard/src/readkind.ts");
	} catch (error) {
		bad(id, `import 失败: ${short(error)}`);
		return;
	}
	if (typeof mod.readKindOf !== "function") {
		bad(id, "src/readkind.ts 未导出 readKindOf(arguments, details)");
		return;
	}
	const cases = [
		[{}, {}, "truncated", "details 缺失（未知）⇒ 保守按截断"],
		[{}, { truncation: { truncated: true } }, "truncated", "truncation.truncated=true"],
		[{}, { truncation: { truncated: false } }, "full", "truncation.truncated=false"],
		[{ offset: 10 }, { truncation: { truncated: false } }, "ranged", "ranged read（无 content hash）"],
		[{}, { truncation: { truncated: "yes" } }, "truncated", "非布尔 truncated ⇒ 保守按截断"],
	];
	const broken = cases
		.map(([args, details, want, label]) => ({ got: mod.readKindOf(args, details), want, label }))
		.filter(({ got, want }) => got !== want)
		.map(({ got, want, label }) => `${label}: got=${got} want=${want}`);
	if (broken.length === 0) ok(id, `${cases.length} 例行为断言`);
	else bad(id, broken.slice(0, 2).join(" | "));
}

// ───────────────────────────── C14–C17：handoff × pi-auto × mailbox 衔接 ─────────────────────────────

/** C14：pi-auto 派发字面量里的命令名必须等于 handoff 扩展 registerCommand 的名字（两侧都从源码抓）。 */
function checkHandoffCommandName() {
	const id = "C14 /handoff-new 命令名同源";
	const dispatchSrc = read("pi-auto/src/units/session/settle.ts") ?? "";
	const handoffSrc = read("pi-agent-handoff/extensions/pi-agent-handoff.ts") ?? "";
	const dispatched = /sendUserMessage\(\s*`\/([\w-]+)\s/.exec(dispatchSrc)?.[1];
	const registered = /registerCommand\(\s*"([\w-]+)"/.exec(handoffSrc)?.[1];
	if (!dispatched) bad(id, "pi-auto/src/units/session/settle.ts 未见 sendUserMessage(`/<name> …`) 派发字面量");
	else if (!registered) bad(id, "pi-agent-handoff 未见 registerCommand(\"<name>\")");
	else if (dispatched !== registered) bad(id, `pi-auto 派发=${dispatched} ≠ handoff 注册=${registered}`);
	else ok(id, `pi-auto 派发=${dispatched} == handoff 注册=${registered}`);
}

/** C15：brief 上限同源（解析常量）+ 命令通道行为（>32 KiB 拒绝且不换会话）。 */
async function checkBriefLimit() {
	const id = "C15 brief 32 KiB 上限同源 + 命令通道拒绝";
	const src = read("pi-agent-handoff/extensions/pi-agent-handoff.ts") ?? "";
	const expr = /const MAX_BRIEF_BYTES\s*=\s*([0-9\s*+()\-/]+);/.exec(src)?.[1]?.trim();
	if (!expr) {
		bad(id, "pi-agent-handoff 未见 const MAX_BRIEF_BYTES = <数字表达式>");
		return;
	}
	let constant;
	try {
		if (!/^[0-9\s*+()\-/]+$/.test(expr)) throw new Error(`不安全表达式: ${expr}`);
		constant = new Function(`return (${expr});`)();
	} catch (error) {
		bad(id, `MAX_BRIEF_BYTES 解析失败: ${short(error)}`);
		return;
	}
	if (constant !== 32768) {
		bad(id, `MAX_BRIEF_BYTES=${expr} → ${constant}（需 32768）`);
		return;
	}
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-brief-"));
	try {
		const notes = [];
		const calls = { newSession: 0 };
		const commands = {};
		const api = {
			registerTool: () => undefined,
			registerCommand: (name, def) => (commands[name] = def),
			on: () => undefined,
			sendUserMessage: () => undefined,
		};
		await withEnvAsync({ ...childEnvCleared, PI_CODING_AGENT_DIR: tmp, PI_AGENT_HANDOFF_CONFIG: undefined }, async () => {
			const mod = await freshImport("pi-agent-handoff/extensions/pi-agent-handoff.ts", "brief");
			mod.default(api);
		});
		const handler = commands["handoff-new"]?.handler;
		if (typeof handler !== "function") {
			bad(id, "pi-agent-handoff 未注册 handoff-new 命令");
			return;
		}
		const ctx = {
			mode: "tui",
			cwd: tmp,
			sessionManager: { getSessionId: () => "sid-brief", getSessionFile: () => path.join(tmp, "s.jsonl") },
			ui: { notify: (message, kind) => notes.push({ message: String(message), kind }) },
			waitForIdle: async () => true,
			newSession: async () => {
				calls.newSession += 1;
				return { cancelled: false };
			},
		};
		await handler("x".repeat(32 * 1024 + 1), ctx);
		const rejected = notes.some((n) => n.kind === "error" && /too large/i.test(n.message));
		if (rejected && calls.newSession === 0) ok(id, `MAX_BRIEF_BYTES=${expr} → 32768；32769 字节 brief 被拒（notify error）且 newSession=0`);
		else bad(id, `MAX_BRIEF_BYTES=${expr} → 32768；32769 字节 rejected=${rejected} newSession=${calls.newSession}`);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

/** C16：pi-auto 的 session_start 是「先回灌再 touch」——预写状态 → 重载实例 → 保留字段还在、轮次归零。 */
async function checkAutoRehydrate() {
	const id = "C16 pi-auto 会话状态回灌不变量";
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-rehydrate-"));
	try {
		const agentDir = path.join(tmp, "agent");
		const stateDir = path.join(tmp, "state", "auto");
		const proj = path.join(tmp, "proj");
		for (const dir of [agentDir, stateDir, proj]) fs.mkdirSync(dir, { recursive: true });
		const file = path.join(stateDir, `session-${process.pid}.json`);
		const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
		fs.writeFileSync(
			file,
			JSON.stringify({
				pid: process.pid,
				cwd: proj,
				slug: "proj",
				sessionId: "old-session",
				boot: true,
				keepAlive: true,
				rounds: 7,
				outcome: "completed",
				phase: "renew",
				updatedAt: new Date().toISOString(),
				renewCount: 3,
				renewDate: today,
				renewDone: ["batch-a"],
				handoffStage: 1,
				handoffPercent: 88,
			}),
		);
		const env = {
			...childEnvCleared,
			PI_CODING_AGENT_DIR: agentDir,
			PI_AUTO_AGENT_STATE: stateDir,
			PI_AUTO_STATE_DIR: path.join(tmp, "xdg"),
			PI_MAILBOX_DIR: path.join(tmp, "mailbox"),
			PI_AUTO_SKIP_DAEMON_CHECK: "1",
			PI_AUTO_SESSION_ID: "contract-rehydrate",
		};
		const handlers = {};
		const api = {
			registerTool: () => undefined,
			registerCommand: () => undefined,
			on: (event, handler) => ((handlers[event] ??= []).push(handler), undefined),
			sendUserMessage: () => undefined,
		};
		const ctx = {
			cwd: proj,
			mode: "tui",
			sessionManager: { getSessionId: () => "new-session", getSessionFile: () => path.join(tmp, "s.jsonl"), getCwd: () => proj },
			ui: { notify: () => undefined, setStatus: () => undefined },
			isIdle: () => true,
			getContextUsage: () => ({ tokens: null, contextWindow: 200_000, percent: null }),
		};
		const result = await withEnvAsync(env, async () => {
			const mod = await freshImport("pi-auto/extensions/pi-auto.ts", "rehydrate");
			mod.default(api);
			for (const handler of handlers.session_start ?? []) await handler({ reason: "startup" }, ctx);
			for (const handler of handlers.session_shutdown ?? []) await handler({ reason: "shutdown" }, ctx);
			return JSON.parse(fs.readFileSync(file, "utf8"));
		});
		const keep = ["keepAlive", "renewCount", "renewDone", "handoffStage", "handoffPercent"];
		const drift = [];
		if (result.keepAlive !== true) drift.push(`keepAlive=${result.keepAlive}`);
		if (result.renewCount !== 3) drift.push(`renewCount=${result.renewCount}`);
		if (JSON.stringify(result.renewDone) !== JSON.stringify(["batch-a"])) drift.push(`renewDone=${JSON.stringify(result.renewDone)}`);
		if (result.handoffStage !== 1) drift.push(`handoffStage=${result.handoffStage}`);
		if (result.handoffPercent !== 88) drift.push(`handoffPercent=${result.handoffPercent}`);
		if (result.rounds !== 0) drift.push(`rounds=${result.rounds}`);
		if (result.phase !== "start") drift.push(`phase=${result.phase}`);
		if (drift.length === 0) ok(id, `预写 renewCount=3/renewDone/handoffStage=1/keepAlive=true → 重载后仍在；rounds=0 phase=start（保留 ${keep.join("/")}）`);
		else bad(id, `回灌丢字段: ${drift.join(" | ")}`);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

/** C17：pi-auto 2.0 无 tmux / 无守护进程残留（1.0 删掉服务侧后不许回流）。 */
function checkAutoNoLegacyRuntime() {
	const id = "C17 pi-auto 无 tmux/守护进程残留";
	const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
	const files = [];
	const walk = (dir) => {
		for (const name of fs.readdirSync(dir)) {
			const full = path.join(dir, name);
			if (fs.statSync(full).isDirectory()) walk(full);
			else files.push(full);
		}
	};
	for (const sub of ["src", "extensions", "docs"]) walk(path.join(ROOT, "pi-auto", sub));
	const hits = [];
	for (const file of files) {
		if (!/\.(ts|md)$/.test(file)) continue;
		const rel = path.relative(path.join(ROOT, "pi-auto"), file);
		const text = stripComments(fs.readFileSync(file, "utf8"));
		if (rel.startsWith("extensions/") || rel.startsWith("src/")) {
			if (/tmux/.test(text)) hits.push(`${rel}: tmux`);
			if (/spawn\(\s*["'](?:pi-auto-daemon|tmux)["']/.test(text)) hits.push(`${rel}: spawn 守护进程/tmux`);
		}
	}
	if (!fs.existsSync(path.join(ROOT, "pi-auto", "pi-auto"))) {
		if (hits.length === 0) ok(id, `${files.length} 个文件：无 tmux/守护进程；CLI 入口已删`);
		else bad(id, hits.slice(0, 3).join(" | "));
	} else {
		bad(id, "pi-auto/pi-auto CLI 仍存在（1.0 起已删，别回流）");
	}
}

// ───────────────────────────── 跑 ─────────────────────────────
const checks = [
	["C1", checkMailboxRoots],
	["C2", checkContractDoc],
	["C3", checkNoHardcodedRoot],
	["C4", checkCoreApiVersion],
	["C5", checkAutoRoot],
	["C6", checkAutoPaths],
	["C7", checkAutoNoMailboxWriter],
	["C8", checkAutoUnits],
	["C9", checkWechatVendorVersion],
	["C10", checkWechatVendorProbe],
	["C11", checkHandoffReadiness],
	["C12", checkHandoffValidate],
	["C13", checkWriteGuardTruncation],
	["C14", checkHandoffCommandName],
	["C15", checkBriefLimit],
	["C16", checkAutoRehydrate],
	["C17", checkAutoNoLegacyRuntime],
];
for (const [id, check] of checks) {
	try {
		await check();
	} catch (error) {
		bad(`${id}-crashed`, short(error));
	}
}
console.log(`SUMMARY pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
