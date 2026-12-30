#!/usr/bin/env node
// 跨仓契约 gate（唯一机检真源，不含产品逻辑）——「同一条判据下次自动红」。
// 用法：node tests/contracts/contract-check.mjs
// 输出：PASS|FAIL|SKIP <id> <证据>，末行 `SUMMARY pass=N fail=N skip=N`；退出码 0 全过 / 1 有 FAIL / 77 只有诚实 SKIP
// （脚本向上找不到 pi-plugins 根 ⇒ 整体 SKIP 77；无 registry.tsv 时 C25 诚实 SKIP ⇒ 77）
// 纪律：只读源码或 import 做行为断言、不改产品代码；不联网、临时目录 mkdtemp 并在 finally 删；
// 拿不到前提一律 FAIL，不许 SKIP 冒充通过；SKIP 仅限：① 不在 pi-plugins 检出里（整体 77）；
// ② 依赖邻仓外部包（wechat-gateway-cli / mcp-stdio-server / pi-hub-client）的 check，
//    其候选目录全缺（外部前提不成立 ⇒ 计入 skip，退出码 77）；③ C22 pi-mcp 未装 / C25 registry.tsv 缺失（既有）。
// 检查项（C1–C41，C36/C37 已随 pi-hub-live-relay 吸收进 hub 退役；增删检查时同步这里与末尾 checks 表）：
//   C1–C4 mailboxRoot 同式 / contractVersion 文档↔读方 / 读方无多处硬编码根 / CORE_API_VERSION 冻结面
//   C5–C8 autoRoot 行为 / pi-auto 路径口径 / 不再当信箱写方 / 单元分层
//   C9–C13 wechat 精确依赖 / vendor 探针 / handoff 只读探测 + validate / write-guard 缺 truncation 按截断
//   C14–C17 /handoff-new 同源 / brief 32 KiB 上限 / 会话状态回灌 / 无 tmux 残留
//   C18–C24 MCP 协议版本 / systemd 渲染 / presence 必填集 / core 导出快照 / MCP 错误码 / auto 状态 schema / 批合并单点
//   C25–C28 registry↔package.json / CI 矩阵↔workspaces / presence 列表同式 / 名册入口唯一
//   C29 next/*.json marker 形状↔handoff-watch（纯函数在 `tests/contracts/contract-c29.mjs`）
//   C32 发布面无 export * 内部泄漏；C33–C34 hub 端点解析与 HTTP 传输层单一面（`pi-hub-client`）对拍
//   C35 lease hub 端点解析 env 口径（`pi-auto-lease#resolveLeaseEndpoint` ↔ C33 resolver 对拍）
//   C38 hub 插件依赖闭包（mailbox/integrity 两契约及其传递库）host peer 全 optional，且纯 Node 契约入口无 host import
//   C41 会话认领任务只读契约（taskboard 当前认领、handoff 历史上下文与 --avoid-claimed 路由）
// C2 读 `docs/contract-mailbox.md`，C4 读 `pi-session-integrity/core.mjs`。
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const home = os.homedir();
const AGENT_DIR = path.join(home, ".pi", "agent");

/**
 * pi-plugins 根 = 从脚本自身位置向上第一个含 `pi-agent-handoff/` 且能证明自己是这个 monorepo 的目录：
 * ① 开发仓形态：有 `registry.tsv`；② 无 registry.tsv 形态：`package.json` 的
 * `workspaces` 里有 `pi-agent-handoff`。两种形态都跑得动整套契约，只有依赖 SSOT 的 C25 诚实 SKIP。
 * 单仓 CI checkout（既没 registry 也没 monorepo workspaces）⇒ 返回 undefined，调用方走 77 诚实 SKIP（不是假 PASS）。
 */
function findPluginsRoot(start) {
	const looksMonorepo = (dir) => {
		try {
			const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
			return Array.isArray(manifest.workspaces) && manifest.workspaces.includes("pi-agent-handoff");
		} catch {
			return false;
		}
	};
	let dir = path.resolve(start);
	for (;;) {
		if (fs.existsSync(path.join(dir, "pi-agent-handoff"))) {
			if (fs.existsSync(path.join(dir, "registry.tsv")) || looksMonorepo(dir)) return dir;
		}
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

const ROOT = findPluginsRoot(HERE);
if (!ROOT) {
	console.log(`SKIP contract-check 从 ${HERE} 向上找不到 pi-plugins 根（需含 pi-agent-handoff/ 且带 registry.tsv 或 monorepo workspaces）`);
	console.log("SUMMARY pass=0 fail=0 skip=1");
	process.exit(77);
}

/** C21 快照重生：唯一允许写仓内文件的显式路径；其余检查一律只读。 */
if (process.argv.includes("--update-snapshot")) {
	const coreFile = path.join(ROOT, "pi-session-integrity/core.mjs");
	const keys = Object.keys(await import(pathToFileURL(coreFile).href)).sort();
	const target = path.join(ROOT, "tests/contracts/core-exports.snapshot.txt");
	fs.writeFileSync(target, `${keys.join("\n")}\n`);
	console.log(`WROTE ${path.relative(ROOT, target)}（${keys.length} 个导出名）`);
	process.exit(0);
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
let skipped = 0;
/** 诚实 SKIP：前提不成立（如邻仓外部包候选全缺），计入 skip ⇒ 末态退出码 77。 */
const skip = (id, evidence = "") => {
	skipped += 1;
	console.log(`SKIP ${id} ${evidence}`.trimEnd());
};
const short = (error) => String(error?.message ?? error).replace(/\s+/g, " ").slice(0, 140);
/**
 * 外迁/改名的通用仓（不在 pi-plugins monorepo 里）：逻辑包名 → 本机候选目录。
 * 目录从 `<home>/agent-utility/npm-packages/<dir>/package.json` 的 `name` 派生（不写死子目录名）；
 * 邻仓不在（CI / 没检出）⇒ 候选为空，调用方诚实 SKIP。
 */
const NPM_PACKAGES_DIR = path.resolve(ROOT, "..", "..", "npm-packages");
const NPM_PACKAGE_DIRS = (() => {
	const byName = new Map();
	let entries = [];
	try {
		entries = fs.readdirSync(NPM_PACKAGES_DIR, { withFileTypes: true });
	} catch {
		return byName;
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const dir = path.join(NPM_PACKAGES_DIR, entry.name);
		try {
			const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
			if (typeof manifest.name === "string" && manifest.name) byName.set(manifest.name, dir);
		} catch {
			/* 非 npm 包目录/容器仓：跳过 */
		}
	}
	return byName;
})();
const npmPackageDirs = (...names) => names.map((name) => NPM_PACKAGE_DIRS.get(name)).filter(Boolean);
const HUB_CANDIDATES = [
	process.env.PI_HUB_DIR,
	...npmPackageDirs("pi-hub-server"),
	path.join(NPM_PACKAGES_DIR, "pi-hub", "pi-hub-server"),
].filter(Boolean);
const EXTERNAL_PKG_CANDIDATES = {
	"wechat-gateway-cli": npmPackageDirs("wechat-gateway-cli", "pi-wechat-gateway"),
	"pi-wechat-gateway": npmPackageDirs("wechat-gateway-cli", "pi-wechat-gateway"),
	"mcp-stdio-server": npmPackageDirs("mcp-stdio-server"),
	"pi-hub-client": [path.join(ROOT, "pi-agent-handoff", "node_modules", "pi-hub-client"), ...npmPackageDirs("pi-hub-client")],
};
/** 2026-12-23 收敛后的 pi-auto 家族目录：根下统一放进 pi-auto-unified/。 */
const MOVED_PACKAGE_PREFIX = { "pi-auto": "pi-auto-unified/pi-auto", "pi-auto-core": "pi-auto-unified/pi-auto-core", "pi-auto-bg": "pi-auto-unified/pi-auto-bg", "pi-auto-boot": "pi-auto-unified/pi-auto-boot", "pi-auto-timer": "pi-auto-unified/pi-auto-timer", "pi-auto-lease": "pi-auto-unified/pi-auto-lease" };
/**
 * 邻仓外部包（已迁出 pi-plugins workspace）：返回第一个存在的候选目录，全缺返回 undefined。
 * 只在候选目录全缺时由调用方走 SKIP；目录在但内容/形状不对仍归 FAIL（不误跳真红）。
 */
function externalPkgDir(head) {
	const candidates = EXTERNAL_PKG_CANDIDATES[head];
	if (!candidates) return undefined;
	return candidates.find((dir) => fs.existsSync(dir));
}
function skipIfExternalMissing(id, head) {
	if (externalPkgDir(head)) return false;
	skip(id, `邻仓外部包 ${head} 候选目录全缺（${EXTERNAL_PKG_CANDIDATES[head].length} 个候选均不存在），本条前提不成立`);
	return true;
}
function resolveRel(rel) {
	const [head, ...rest] = String(rel).split("/");
	if (MOVED_PACKAGE_PREFIX[head]) return path.join(ROOT, MOVED_PACKAGE_PREFIX[head], ...rest);
	const candidates = EXTERNAL_PKG_CANDIDATES[head];
	if (!candidates) return path.join(ROOT, rel);
	const tail = rest.join("/");
	for (const dir of candidates) {
		const abs = path.join(dir, tail);
		if (fs.existsSync(abs)) return abs;
	}
	return path.join(candidates[0], tail);
}
const read = (rel) => {
	try {
		return fs.readFileSync(resolveRel(rel), "utf8");
	} catch {
		return undefined;
	}
};
const importTs = (rel) => import(pathToFileURL(resolveRel(rel)).href);
/**
 * C14/C15 的 handoff 扩展源码读取面：入口已拆 `extensions/parts/*.ts`（lane D），
 * 这里把入口与 parts 按文件名排序拼接成同一份文本；判据仍要求派发/注册在**同一份**文本里命中，不放宽。
 */
const readHandoffEntry = () => {
	const dir = "pi-agent-handoff/extensions/parts";
	let parts = [];
	try {
		parts = fs
			.readdirSync(path.join(ROOT, dir))
			.filter((name) => name.endsWith(".ts"))
			.sort()
			.map((name) => read(`${dir}/${name}`) ?? "");
	} catch (error) {
		throw new Error(`handoff extensions/parts 目录不可读: ${short(error)}`);
	}
	return [read("pi-agent-handoff/extensions/pi-agent-handoff.ts") ?? "", ...parts].join("\n");
};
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
	return import(`${pathToFileURL(resolveRel(rel)).href}?contract-${tag}-${Date.now()}-${Math.random()}`);
}

/** 跑一节 bash（source pi-auto/lib.sh）拿路径口径；undefined 的环境变量真的不传。 */
function bashProbe(script, env) {
	const merged = Object.fromEntries(Object.entries({ ...process.env, ...env }).filter(([, v]) => v !== undefined));
	return execFileSync("bash", ["-c", `source ./lib.sh\n${script}`], {
		cwd: path.join(ROOT, "pi-auto-unified", "pi-auto"),
		env: merged,
		encoding: "utf8",
		timeout: 20_000,
	}).trim();
}

// ───────────────────────────── C1–C4：信箱根单一真源 ─────────────────────────────

/** 信箱根的 3 个**出口**必须同式：同一组 env 下算出同一个绝对路径。
 * 2026-12-27 名册契约独立后：pi-mailbox 的 `contract` 本体 + wechat/peer-agent 转出 `pi-presence-contract`
 * 的 `registryRoot`（各自保留导出名 `mailboxRoot`）；本条仍按行为对拍，任一侧漂移就红。
 * 注：三侧已共享同一实现 ⇒ 本条的「交叉对拍」降级为出口连通性校验（根解析优先级/展开口径仍校验）。
 * pi-auto 2.0 起不再是写方（自唤醒走 pi.sendUserMessage），见 C7。 */
const MAILBOX_IMPLS = [
	["pi-mailbox/src/contract.mjs", "本体 mailbox/contract"],
	["wechat-gateway-cli/src/config.ts", "wechat（wechat-gateway-cli，保留 mailboxRoot 导出名，转出 registryRoot）"],
	["pi-peer-agent/src/state.mjs", "peer-agent（保留 mailboxRoot 导出名，转出 registryRoot）"],
];

/** 转出出口：当前没有（历史 lock/follow 已退役）。留空数组表达「谁都不许自带实现」。 */
const MAILBOX_REEXPORTS = [];

async function checkMailboxRoots() {
	const id = "C1 本体 + 独立读方（wechat/peer-agent）行为同式";
	const loaded = [];
	const failed = [];
	const missingExt = [];
	for (const rel of MAILBOX_REEXPORTS) {
		const src = read(rel);
		if (src === undefined) failed.push(`${rel} 不存在`);
		else if (!/from\s+"pi-mailbox\/contract"/.test(src)) failed.push(`${rel} 未从 "pi-mailbox/contract" import（别再抄一份实现）`);
	}
	for (const [rel, label] of MAILBOX_IMPLS) {
		const head = rel.split("/")[0];
		if (EXTERNAL_PKG_CANDIDATES[head] && !externalPkgDir(head)) {
			missingExt.push(label);
			continue;
		}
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
		[{ PI_MAILBOX_DIR: "   " }, path.join(AGENT_DIR, "mailbox"), "空白按未设"],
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
	// wechat 2026-12-23 改名后环境变量统一 WECHAT_GATEWAY_*：它独有的只读别名单独对拍（pi-mailbox 侧不认这个别名）。
	const wechatImpl = loaded.find(([label]) => label.startsWith("wechat"));
	if (wechatImpl) {
		const got = wechatImpl[1]({ WECHAT_GATEWAY_MAILBOX: "/tmp/mbx-wx" });
		if (path.resolve(got) !== path.resolve("/tmp/mbx-wx")) drift.push(`${wechatImpl[0]} WECHAT_GATEWAY_MAILBOX: got=${got} want=/tmp/mbx-wx`);
	}
	if (drift.length > 0) bad(id, drift.slice(0, 4).join(" | "));
	else if (missingExt.length > 0) skip(id, `本地侧 ${loaded.length} 份通过；外部 ${missingExt.join(" / ")} 候选全缺已跳过`);
	else ok(id, `${loaded.length} 份 × ${cases.length} 例（含 ~ 展开/空值/优先级/默认根）+ wechat 别名`);
}

async function checkContractDoc() {
	const id = "C2 contract.md 与读方版本一致";
	const doc = read("docs/contract-mailbox.md");
	if (!doc) {
		bad(id, "docs/contract-mailbox.md 不存在");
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

/** C3：默认根字面量唯一 owner 是 `pi-presence-contract/index.mjs:registryRoot()`（契约 D2）；
 * `pi-mailbox` 侧（`index.ts + src/`）不得再出现默认根字面量、不得有模块级目录常量（import 时固化 env），
 * 且 `src/paths.mjs` 必须转出/调用 `registryRoot` 并保留 `PI_MAILBOX_DIR` 别名处理。
 * 扫 `.ts` 与 `.mjs`（paths/presence/log/contract 是发布面的纯 JS）。 */
function checkNoHardcodedRoot() {
	const id = "C3 读方不再多处硬编码信箱根";
	const dir = path.join(ROOT, "pi-mailbox");
	const files = [path.join(dir, "index.ts")];
	const walk = (target) => {
		let names;
		try {
			names = fs.readdirSync(target);
		} catch {
			return;
		}
		for (const name of names) {
			const full = path.join(target, name);
			if (fs.statSync(full).isDirectory()) walk(full);
			else if (/\.(ts|mjs)$/.test(name)) files.push(full);
		}
	};
	walk(path.join(dir, "src"));
	walk(path.join(dir, "extensions"));
	const rel = (file) => path.relative(ROOT, file).split(path.sep).join("/");
	const sources = files.map((file) => [rel(file), fs.readFileSync(file, "utf8")]);
	const problems = [];
	const defaultRootRe = /path\.join\([\s\S]{0,160}?["']\.pi["'],\s*["']agent["'],\s*["']mailbox["']\)/;
	const defaultRootReAll = /path\.join\([\s\S]{0,160}?["']\.pi["'],\s*["']agent["'],\s*["']mailbox["']\)/g;
	const hardcoded = sources.filter(([, text]) => defaultRootRe.test(text)).map(([name]) => name);
	const ownerSrc = read("pi-presence-contract/index.mjs");
	if (ownerSrc === undefined) problems.push("pi-presence-contract/index.mjs 不存在（默认根唯一 owner 丢失）");
	else {
		const ownerMatches = ownerSrc.match(defaultRootReAll) ?? [];
		if (ownerMatches.length !== 1) problems.push(`默认根字面量在 pi-presence-contract/index.mjs 出现 ${ownerMatches.length} 处（应恰好 1 处）`);
	}
	// 模块级目录常量（`const MAILBOX = mailboxRoot()`）同理：import 时就把 env 固化了。
	const captured = sources.filter(([, text]) => /^const (MAILBOX|PRESENCE_DIR|INBOX_DIR|LOG_DIR)\s*=/m.test(text)).map(([name]) => name);
	const pathsSrc = sources.find(([name]) => name === "pi-mailbox/src/paths.mjs")?.[1] ?? "";
	if (hardcoded.length !== 0) problems.push(`mailbox 侧仍有默认根字面量（只应在 registry.mjs）: ${hardcoded.join(",")}`);
	if (captured.length) problems.push(`仍有模块级目录常量（import 时固化 env）: ${captured.join(",")}`);
	if (!/PI_MAILBOX_DIR/.test(pathsSrc)) problems.push("src/paths.mjs 未见 PI_MAILBOX_DIR");
	if (!/registryRoot/.test(pathsSrc)) problems.push("src/paths.mjs 未转出/调用 registryRoot");
	if (problems.length === 0) ok(id, `${files.length} 个文件（index.ts + src/ + extensions/）：默认根字面量只在 pi-presence-contract/index.mjs（1 处）、无模块级目录常量、PI_MAILBOX_DIR 与 registryRoot 在 paths.mjs`);
	else bad(id, problems.join(" | "));
}

function checkCoreApiVersion() {
	const id = "C4 guard core.mjs CORE_API_VERSION 冻结面";
	const core = read("pi-session-integrity/core.mjs") ?? "";
	const version = /export const CORE_API_VERSION\s*=\s*(\d+)/.exec(core);
	const readme = read("pi-session-integrity/README.md") ?? "";
	const problems = [];
	if (!core) problems.push("pi-session-integrity/core.mjs 不存在");
	if (!version) problems.push("core.mjs 未见 export const CORE_API_VERSION");
	if (!/CORE_API_VERSION/.test(readme)) problems.push("pi-session-integrity/README.md 未列冻结面");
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
	const contract = read("docs/contract-mailbox.md") ?? "";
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
	walk(path.join(ROOT, "pi-auto-unified", "pi-auto", "src"));
	walk(path.join(ROOT, "pi-auto-unified", "pi-auto", "extensions"));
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
	const src = path.join(ROOT, "pi-auto-unified", "pi-auto", "src");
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
	// pi-auto-unattended 是用户可见的功能包：主入口 + boot + lease 三个薄入口（设计定稿 2026-12-24）。
	const expectedEntries = ["./extensions/pi-auto.ts", "./extensions/pi-auto-boot.ts", "./extensions/pi-auto-lease.ts"];
	if (!Array.isArray(entries) || JSON.stringify(entries) !== JSON.stringify(expectedEntries)) {
		problems.push(`pi.extensions=${JSON.stringify(entries)}（应为 ${JSON.stringify(expectedEntries)}）`);
	}
	if (problems.length === 0) ok(id, `${files.length} 个源文件依赖方向成立；入口 ${entries.join(",")}`);
	else bad(id, problems.slice(0, 3).join(" | "));
}

// ───────────────────────────── C9–C12：wechat / handoff ─────────────────────────────

function checkWechatVendorVersion() {
	const id = "C9 wechat vendor 元数据（无外部依赖，版本 2.4.10，ilink_appid=bot）";
	if (skipIfExternalMissing(id, "wechat-gateway-cli")) return;
	const deps = json("wechat-gateway-cli/package.json")?.dependencies ?? {};
	const meta = json("wechat-gateway-cli/src/vendor/ilink/package.json");
	const problems = [];
	if ("@tencent-weixin/openclaw-weixin" in deps) problems.push(`仍声明外部依赖 @tencent-weixin/openclaw-weixin=${deps["@tencent-weixin/openclaw-weixin"]}`);
	if ("openclaw" in deps) problems.push(`仍声明外部依赖 openclaw=${deps.openclaw}`);
	if (fs.existsSync(resolveRel("wechat-gateway-cli/src/vendor/openclaw-weixin"))) problems.push("旧 vendor 目录 src/vendor/openclaw-weixin 仍存在");
	if (meta?.version !== "2.4.10") problems.push(`vendor 元数据 version=${JSON.stringify(meta?.version)}（需 2.4.10）`);
	if (meta?.ilink_appid !== "bot") problems.push(`vendor 元数据 ilink_appid=${JSON.stringify(meta?.ilink_appid)}（需 "bot"）`);
	if (problems.length === 0) ok(id, "外部依赖已删除；旧 vendor 目录不存在；src/vendor/ilink 元数据 version=2.4.10 ilink_appid=bot");
	else bad(id, problems.join(" | "));
}

async function checkWechatVendorProbe() {
	const id = "C10 wechat vendor 启动探针存在";
	if (skipIfExternalMissing(id, "wechat-gateway-cli")) return;
	const probe = read("wechat-gateway-cli/src/vendor-probe.ts");
	if (!probe) {
		bad(id, "src/vendor-probe.ts 不存在");
		return;
	}
	const problems = [];
	const expectedProbeSpecs = [
		"./vendor/ilink/api/api.js",
		"./vendor/ilink/messaging/send.js",
		"./vendor/ilink/messaging/send-media.js",
		"./vendor/ilink/auth/login-qr.js",
		"./vendor/ilink/cdn/pic-decrypt.js",
	];
	for (const spec of expectedProbeSpecs) {
		if (!probe.includes(spec)) problems.push(`探针未指向本地 vendor ${spec}`);
	}
	for (const sym of ["getUpdates", "sendMessageWeixin", "sendWeixinMediaFile", "startWeixinLoginWithQr", "waitForWeixinLogin", "downloadAndDecryptBuffer"]) {
		if (!probe.includes(sym)) problems.push(`vendor-probe.ts 缺 ${sym} 检查`);
	}
	try {
		const api = await importTs("wechat-gateway-cli/src/vendor/ilink/api/api.js");
		const send = await importTs("wechat-gateway-cli/src/vendor/ilink/messaging/send.js");
		const media = await importTs("wechat-gateway-cli/src/vendor/ilink/messaging/send-media.js");
		const login = await importTs("wechat-gateway-cli/src/vendor/ilink/auth/login-qr.js");
		const decrypt = await importTs("wechat-gateway-cli/src/vendor/ilink/cdn/pic-decrypt.js");
		for (const sym of ["getUpdates", "notifyStart", "notifyStop"]) {
			if (typeof api?.[sym] !== "function") problems.push(`vendor api.js 缺符号 ${sym}`);
		}
		if (typeof send?.sendMessageWeixin !== "function") problems.push("vendor send.js 缺符号 sendMessageWeixin");
		if (typeof media?.sendWeixinMediaFile !== "function") problems.push("vendor send-media.js 缺符号 sendWeixinMediaFile");
		for (const sym of ["startWeixinLoginWithQr", "waitForWeixinLogin"]) {
			if (typeof login?.[sym] !== "function") problems.push(`vendor login-qr.js 缺符号 ${sym}`);
		}
		if (typeof decrypt?.downloadAndDecryptBuffer !== "function") problems.push("vendor pic-decrypt.js 缺符号 downloadAndDecryptBuffer");
	} catch (error) {
		problems.push(`本地 vendor import 失败: ${short(error)}`);
	}
	if (problems.length === 0) ok(id, "探针检查 5 个 vendor 模块；本地 vendor 8 符号均在");
	else bad(id, problems.join(" | "));
}

/** C11：Python 补丁已删（上游 #3383 已合入）；探测器存在、能分辨支持/不支持，且探测前后一个文件都不写。 */
async function checkHandoffReadiness() {
	const id = "C11 handoff 无补丁 + 只读 sessionSwitch 探测";
	if (fs.existsSync(path.join(ROOT, "pi-agent-handoff", "bin", "pi-agent-handoff-patch"))) {
		bad(id, "bin/pi-agent-handoff-patch 仍存在（补丁已删，别再回流）");
		return;
	}
	const validate = json("pi-agent-handoff/package.json")?.scripts?.validate ?? "";
	if (/pi-agent-handoff-patch/.test(validate)) {
		bad(id, `validate 仍依赖补丁: ${validate}`);
		return;
	}
	let mod;
	try {
		mod = await importTs("pi-agent-handoff/extensions/pi-subagents-support.ts");
	} catch (error) {
		bad(id, `探测器 import 失败: ${short(error)}`);
		return;
	}
	if (typeof mod.detectSubagentsSupport !== "function" || typeof mod.resetSubagentsSupportCache !== "function") {
		bad(id, "未导出 detectSubagentsSupport()/resetSubagentsSupportCache()");
		return;
	}
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-handoff-probe-"));
	try {
		const pkg = path.join(tmp, "pi-subagents");
		const configSource = path.join(pkg, "src", "extension", "config.ts");
		const agentDir = path.join(tmp, "agent");
		fs.mkdirSync(path.join(pkg, "src", "extension"), { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });
		fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "pi-subagents", version: "0.91.0" }));
		fs.writeFileSync(configSource, "export function createSessionSwitchGuard(deps) { return deps; }\n");
		const snapshot = () => {
			const files = [];
			const walk = (dir) => {
				for (const name of fs.readdirSync(dir).sort()) {
					const full = path.join(dir, name);
					if (fs.statSync(full).isDirectory()) walk(full);
					else files.push(`${path.relative(tmp, full)}:${fs.readFileSync(full, "utf8")}`);
				}
			};
			walk(pkg);
			walk(agentDir);
			return files.join("\n");
		};
		const probe = () => mod.detectSubagentsSupport({ agentDir, packageJsonPath: path.join(pkg, "package.json") });
		const before = snapshot();
		const older = probe();
		const firstProbeQuiet = snapshot() === before;
		fs.writeFileSync(
			configSource,
			'export const DEFAULTS = { sessionSwitch: { promptTimeoutMs: 0, timeoutAnswer: "take" } };\n' +
				'export function validateSessionSwitchConfig(value) {\n' +
				'\tfor (const key of Object.keys(value)) {\n' +
				'\t\tif (key !== "promptTimeoutMs" && key !== "timeoutAnswer") throw new Error("config.sessionSwitch." + key + " is not supported");\n' +
				'\t}\n' +
				'}\n',
		);
		const rewritten = snapshot();
		mod.resetSubagentsSupportCache();
		const newer = probe();
		const readOnly = firstProbeQuiet && snapshot() === rewritten;
		const configPathOk = older.configPath === path.join(agentDir, "extensions", "subagent", "config.json");
		const olderOk = older.found === true && older.version === "0.91.0" && older.supportsSessionSwitch === false;
		const newerOk = newer.supportsSessionSwitch === true;
		// 旧 #3383 fork 的 `policy` 兼容分支已删：即使装上会解引用 policy 的旧 fork 源码，只剩 policy 的配置也不是答案。
		fs.writeFileSync(
			configSource,
			'export function validateSessionSwitchConfig(value) {\n' +
			'\tfor (const key of Object.keys(value)) {\n' +
			'\t\tif (key !== "promptTimeoutMs" && key !== "timeoutAnswer") throw new Error("config.sessionSwitch." + key + " is not supported");\n' +
			'\t}\n' +
			'}\n' +
			'export function resolveSessionSwitch(config) { return config.sessionSwitch?.policy ?? "ask"; }\n',
		);
		mod.resetSubagentsSupportCache();
		fs.mkdirSync(path.join(agentDir, "extensions", "subagent"), { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "extensions", "subagent", "config.json"),
			JSON.stringify({ sessionSwitch: { policy: "take" } }),
		);
		const policyIgnored = probe().configuredPolicy === undefined;
		if (olderOk && newerOk && readOnly && configPathOk && policyIgnored) {
			ok(id, `无补丁；只有 sessionSwitchGuard →不支持、有 sessionSwitch 键 →支持；探测前后文件集与内容不变；policy-only 配置不算答案；configPath=${path.relative(tmp, older.configPath)}`);
		} else {
			bad(
				id,
				`older=${JSON.stringify(older)} newer.supports=${newer.supportsSessionSwitch} readOnly=${readOnly} configPathOk=${configPathOk} policyIgnored=${policyIgnored}`,
			);
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

/** C12：validate 就是 test + check + pack:dry（补丁 --check 已随补丁删掉）。 */
function checkHandoffValidate() {
	const id = "C12 handoff validate = test + check + pack:dry";
	const validate = json("pi-agent-handoff/package.json")?.scripts?.validate ?? "";
	const steps = [/npm run test\b/, /npm run check\b/, /npm run pack:dry\b/].every((re) => re.test(validate));
	if (steps && !/--check|pi-agent-handoff-patch/.test(validate)) ok(id, validate);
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

/**
 * C14：交接的两条跨包同源字面量。
 *
 * 2026-12-10 P2 起 pi-auto 不再派发 `/handoff-new`（交接状态机全部移进 pi-agent-handoff），
 * 所以换成「谁还真的在用这个字符串 + 两侧的 provider 键必须逐字相同」：
 *   ① pi-agent-handoff 自己派发并注册的命令名一致（内部自洽，改名不会漏改）；
 *   ② `Symbol.for("pi.handoff.provider")` 在两侧源码里逐字相同（跨包服务定位键，改名会静默失效）。
 */
function checkHandoffCommandName() {
	const id = "C14 /handoff-new 命令名 + provider 键同源";
	const dispatchSrc = readHandoffEntry();
	const dispatch = /injectCommand\(\s*[A-Za-z_$][\w$]*\s*,\s*"\/([\w-]+)"/.exec(dispatchSrc)?.[1];
	const registered = /registerCommand\(\s*"([\w-]+)"/.exec(dispatchSrc)?.[1];
	const keyProvider = /Symbol\.for\(\s*"([\w.-]+)"\s*\)/.exec(read("pi-agent-handoff/src/provider.ts") ?? "")?.[1];
	const keyCaller = /Symbol\.for\(\s*"([\w.-]+)"\s*\)/.exec(read("pi-auto/src/units/session/handoff-bridge.ts") ?? "")?.[1];
	if (!dispatch) bad(id, "pi-agent-handoff 未见 injectCommand(pi, \"/<name>\" …) 派发字面量");
	else if (!registered) bad(id, "pi-agent-handoff 未见 registerCommand(\"<name>\")");
	else if (dispatch !== registered) bad(id, `handoff 派发=${dispatch} ≠ 注册=${registered}`);
	else if (!keyProvider) bad(id, "pi-agent-handoff/src/provider.ts 未见 Symbol.for(\"<key>\")");
	else if (!keyCaller) bad(id, "pi-auto/src/units/session/handoff-bridge.ts 未见 Symbol.for(\"<key>\")");
	else if (keyProvider !== keyCaller) bad(id, `provider 键 ${keyProvider} ≠ ${keyCaller}（跨包服务会静默找不到）`);
	else ok(id, `handoff 命令 ${dispatch} == 注册 ${registered}；provider 键 ${keyProvider} 两侧一致`);
}

/** C15：brief 上限同源（解析常量）+ 命令通道行为（>32 KiB 拒绝且不换会话）。 */
async function checkBriefLimit() {
	const id = "C15 brief 32 KiB 上限同源 + 命令通道拒绝";
	// spec 常量已随 handoff 拆分迁到 `src/brief.ts`；入口又拆出 `extensions/parts/*.ts`，所以读 brief.ts + 入口 + parts。
	// 不许放宽成「任一文件出现 32768 就算过」：仍要求是 `const MAX_BRIEF_BYTES = <数字表达式>` 且解析值 = 32768。
	const src = [read("pi-agent-handoff/src/brief.ts") ?? "", readHandoffEntry()].join("\n");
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

/**
 * C16：pi-auto 的 session_start 是「先回灌再 touch」——不变式是**按会话归属**，不是「一律保留」：
 *   - 同一个 sessionId 换实例（`/reload`、`/resume`）⇒ 会话内的账（handoffStage/handoffPercent/
 *     handoffReminders/idle 当天预算）原样接上，轮次归零；
 *   - 换了会话（`/new`、交棒 fork）⇒ 上面这些预算归零，开关回到新会话的默认值（2026-12-19 起最小侵入默认 **off**，不沿用上一会话的 off）。
 * 2026-12-11（plugin-responsibility-r12 / L3）：旧断言在 `sessionId` 不同的夹具上也要求保留 handoffStage，
 * 那正是 L3 要修的串味（新会话基线带着上一会话的交接 stage，第一轮就超线乒乓）⇒ 改成上面两条正/负不变式。
 */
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
		const env = {
			...childEnvCleared,
			PI_CODING_AGENT_DIR: agentDir,
			PI_AUTO_AGENT_STATE: stateDir,
			PI_AUTO_STATE_DIR: path.join(tmp, "xdg"),
			PI_MAILBOX_DIR: path.join(tmp, "mailbox"),
			PI_AUTO_SKIP_DAEMON_CHECK: "1",
			PI_AUTO_SESSION_ID: "contract-rehydrate",
		};
		const auditEvents = () => {
			try {
				return fs
					.readFileSync(path.join(stateDir, "audit.log"), "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line));
			} catch {
				/* 没有审计文件就当缺证据 */
				return [];
			}
		};
		/**
		 * 预写状态 → 重载实例 → 发一次 `session_start(reason)` + `session_shutdown`，返回磁盘上的状态与审计 kind。
		 * 每个用例用自己的实例（`freshImport` 后缀不同）、自己的状态文件与 audit.log，读数不互相污染。
		 * `opts.diskSessionId` / `opts.ctxSessionId` 决定「是同一个会话换实例」还是「换了会话」。
		 */
		const runStart = async (reason, opts = {}) => {
			const diskSessionId = opts.diskSessionId ?? "old-session";
			const ctxSessionId = opts.ctxSessionId ?? diskSessionId;
			fs.writeFileSync(
				file,
				JSON.stringify({
					pid: process.pid,
					cwd: proj,
					slug: "proj",
					sessionId: diskSessionId,
					boot: true,
					keepAlive: opts.keepAlive ?? true,
					rounds: 7,
					outcome: "completed",
					phase: "renew",
					updatedAt: new Date().toISOString(),
					renewCount: 3,
					renewDate: today,
					renewDone: ["batch-a"],
					handoffStage: 1,
					handoffPercent: 88,
					handoffReminders: 2,
					handoffFired: [35],
					idleNudges: 2,
					idleDate: today,
				}),
			);
			fs.rmSync(path.join(stateDir, "audit.log"), { force: true });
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
				sessionManager: {
					getSessionId: () => ctxSessionId,
					getSessionFile: () => path.join(tmp, "s.jsonl"),
					getCwd: () => proj,
					// 宿主 `SessionHeader`：`/fork`、交棒 `newSession({parentSession})` 才有值。
					getHeader: () => ({ type: "session", version: 3, id: ctxSessionId, cwd: proj }),
				},
				ui: { notify: () => undefined, setStatus: () => undefined },
				isIdle: () => true,
				getContextUsage: () => ({ tokens: null, contextWindow: 200_000, percent: null }),
			};
			return withEnvAsync(env, async () => {
				const mod = await freshImport("pi-auto/extensions/pi-auto.ts", `rehydrate-${reason}-${diskSessionId}-${ctxSessionId}-${opts.keepAlive}`);
				mod.default(api);
				for (const handler of handlers.session_start ?? []) await handler({ reason }, ctx);
				for (const handler of handlers.session_shutdown ?? []) await handler({ reason: "shutdown" }, ctx);
				// 读回磁盘：文件被删也算一处漂移（`off` 的会话换个实例之后不许 removeState —— 那会把 off 静默打成 on）。
				let state;
				try {
					state = JSON.parse(fs.readFileSync(file, "utf8"));
				} catch {
					state = { __missing: true };
				}
				return { state, events: auditEvents() };
			});
		};
		const keep = ["keepAlive", "renewCount", "renewDone", "handoffStage", "handoffPercent", "handoffReminders", "handoffFired"];
		/** 同一个会话换实例：预写的会话内账全在、轮次归零。 */
		const rehydrateDrift = (state) => {
			const drift = [];
			if (state.keepAlive !== true) drift.push(`keepAlive=${state.keepAlive}`);
			if (state.renewCount !== 3) drift.push(`renewCount=${state.renewCount}`);
			if (JSON.stringify(state.renewDone) !== JSON.stringify(["batch-a"])) drift.push(`renewDone=${JSON.stringify(state.renewDone)}`);
			if (state.handoffStage !== 1) drift.push(`handoffStage=${state.handoffStage}`);
			if (state.handoffPercent !== 88) drift.push(`handoffPercent=${state.handoffPercent}`);
			if (state.handoffReminders !== 2) drift.push(`handoffReminders=${state.handoffReminders}`);
			if (JSON.stringify(state.handoffFired) !== JSON.stringify([35])) drift.push(`handoffFired=${JSON.stringify(state.handoffFired)}`);
			if (state.idleNudges !== 2) drift.push(`idleNudges=${state.idleNudges}`);
			if (state.rounds !== 0) drift.push(`rounds=${state.rounds}`);
			return drift;
		};

		// ① 正例：`resume` 打开的是**同一份会话**（sessionId 相同）⇒ 会话内的账原样接上。
		// `session_start` 必须把相位对齐到 idle-wait（旧 idle 轻推已移除：不再排定时器，只留 skip/idle-retired 审计）。
		// 判据跟着语义走：不许放宽成 `phase !== "start"` —— 去掉那次对齐时必须变红。
		const resumed = await runStart("resume");
		const resumeDrift = resumed.state.__missing ? ["状态文件被删（同会话换实例必须留盘）"] : rehydrateDrift(resumed.state);
		if (resumed.state.phase !== "idle-wait") resumeDrift.push(`phase=${resumed.state.phase}（keepAlive 且无等待件时必须对齐 idle-wait）`);
		if (resumed.state.sessionId !== "old-session") resumeDrift.push(`sessionId=${resumed.state.sessionId}（同会话换实例，id 不该变）`);
		if (resumed.state.idleDueAt != null) resumeDrift.push(`idleDueAt=${resumed.state.idleDueAt}（idle 轻推已移除，不该再排定时器）`);
		if (!resumed.events.some((e) => e.kind === "skip" && e.reason === "idle-retired")) resumeDrift.push("缺审计 skip/idle-retired");
		if (resumeDrift.length === 0)
			ok(
				id,
				`预写 renewCount=3/renewDone/handoffStage=1/handoffPercent=88/handoffReminders=2/idleNudges=2 + keepAlive=true → 同 sessionId 重载后仍在；resume 后 rounds=0 phase=idle-wait + 审计 skip/idle-retired（保留 ${keep.join("/")}）`,
			);
		else bad(id, `回灌丢字段: ${resumeDrift.join(" | ")}`);

		// ② 负例（旧实现会红）：换了会话（disk="old-session"、ctx="new-session"）⇒ 会话内的预算**归零**，
		// 开关回到新会话默认（盘上写着 off 也不许沿用）。跨会话累计的账（renewCount/renewDone）仍保留。
		const reset = await runStart("new", { diskSessionId: "old-session", ctxSessionId: "new-session", keepAlive: false });
		const resetDrift = [];
		if (reset.state.__missing) resetDrift.push("状态文件被删（off 的会话换实例后不许 removeState）");
		if (reset.state.sessionId !== "new-session") resetDrift.push(`sessionId=${reset.state.sessionId}`);
		if (reset.state.keepAlive !== false) resetDrift.push(`keepAlive=${reset.state.keepAlive}（新会话回默认开关 off，不许沿用上一会话）`);
		// `idleDate` 不在此列：新会话自己 armIdle 会重新盖当天的戳（那是它自己的账，不是继承来的）。
		for (const field of ["handoffStage", "handoffPercent", "handoffReminders", "handoffFired", "idleNudges", "lastHandoffAt"]) {
			if (reset.state[field] !== undefined) resetDrift.push(`${field}=${JSON.stringify(reset.state[field])}（换了会话必须归零）`);
		}
		if (reset.state.renewCount !== 3) resetDrift.push(`renewCount=${reset.state.renewCount}（跨会话累计的账不该被一并清掉）`);
		if (reset.state.rounds !== 0) resetDrift.push(`rounds=${reset.state.rounds}`);
		if (reset.state.phase !== "start") resetDrift.push(`phase=${reset.state.phase}（新会话默认 off，session_start 后停在 start）`);
		if (resetDrift.length === 0)
			ok(`${id}（换会话归零）`, "disk=old-session → ctx=new-session：handoffStage/handoffPercent/handoffReminders/idleNudges 全归零、keepAlive 回默认 false（最小侵入），renewCount 仍在、rounds=0、phase=start");
		else bad(`${id}（换会话归零）`, resetDrift.join(" | "));

		// ③ `startup`（人刚开的空会话）**只审计不排程**：谁也没在等接续，默认 keepAlive=false（最小侵入），
		// 5 分钟后被投一条 steer 是惊吓不是帮忙。phase 必须停在 start，且不许有 `idle-armed`。
		const started = await runStart("startup", { diskSessionId: "old-session", ctxSessionId: "startup-session" });
		const startupDrift = [];
		if (started.state.keepAlive !== false) startupDrift.push(`keepAlive=${started.state.keepAlive}（默认关）`);
		if (started.state.rounds !== 0) startupDrift.push(`rounds=${started.state.rounds}`);
		if (started.state.phase !== "start") startupDrift.push(`phase=${started.state.phase}（startup 不该排 idle）`);
		if (!started.events.some((e) => e.kind === "skip" && e.reason === "startup-rearm-skip")) startupDrift.push("缺审计 skip/startup-rearm-skip");
		if (started.events.some((e) => e.kind === "skip" && e.reason === "idle-retired")) startupDrift.push("startup 不该走 idle-retired 对齐");
		if (startupDrift.length === 0)
			ok(`${id}（startup 不排程）`, "startup 回灌后 phase=start + 审计 startup-rearm-skip（人刚开的会话不许被自动叫醒）");
		else bad(`${id}（startup 不排程）`, startupDrift.join(" | "));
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
	for (const sub of ["src", "extensions", "docs"]) walk(path.join(ROOT, "pi-auto-unified", "pi-auto", sub));
	const hits = [];
	for (const file of files) {
		if (!/\.(ts|md)$/.test(file)) continue;
		const rel = path.relative(path.join(ROOT, "pi-auto-unified", "pi-auto"), file);
		const text = stripComments(fs.readFileSync(file, "utf8"));
		if (rel.startsWith("extensions/") || rel.startsWith("src/")) {
			if (/tmux/.test(text)) hits.push(`${rel}: tmux`);
			if (/spawn\(\s*["'](?:pi-auto-daemon|tmux)["']/.test(text)) hits.push(`${rel}: spawn 守护进程/tmux`);
		}
	}
	if (!fs.existsSync(path.join(ROOT, "pi-auto-unified", "pi-auto", "pi-auto"))) {
		if (hits.length === 0) ok(id, `${files.length} 个文件：无 tmux/守护进程；CLI 入口已删`);
		else bad(id, hits.slice(0, 3).join(" | "));
	} else {
		bad(id, "pi-auto/pi-auto CLI 仍存在（1.0 起已删，别回流）");
	}
}


// ───────────────────────────── C18：MCP 协议版本与 pi-mcp 同源 ─────────────────────────────

/** 两处 stdio MCP server 各自硬编码了 pi-mcp 的协议版本表（wechat / web-search）；这里与已装 pi-mcp 逐字对拍。 */
async function checkMcpProtocolVersions() {
	const id = "C18 MCP 协议版本与 pi-mcp 同源";
	const upstreamFile = path.join(ROOT, "node_modules/@earendil-works/pi-mcp/dist/protocol/types.js");
	if (!fs.existsSync(upstreamFile)) {
		bad(id, `pi-mcp 未安装：${path.relative(ROOT, upstreamFile)}（先 npm install）`);
		return;
	}
	let upstream;
	try {
		upstream = (await import(pathToFileURL(upstreamFile).href)).SUPPORTED_PROTOCOL_VERSIONS;
	} catch (error) {
		bad(id, `import pi-mcp 失败: ${short(error)}`);
		return;
	}
	if (!Array.isArray(upstream) || !upstream.length) {
		bad(id, "pi-mcp 未导出 SUPPORTED_PROTOCOL_VERSIONS 数组");
		return;
	}
	const parse = (rel, re) => {
		const src = read(rel) ?? "";
		const m = re.exec(src);
		if (!m) return undefined;
		return [...m[1].matchAll(/"(\d{4}-\d{2}-\d{2})"/g)].map((x) => x[1]);
	};
	const sides = [
		["wechat-gateway-cli/src/mcp.ts", /export const SUPPORTED_PROTOCOL_VERSIONS = \[([^\]]+)\]/, "wechat"],
		["web-search/mcp-server.mjs", /const PROTOCOL_VERSIONS = \[([^\]]+)\]/, "web-search"],
	];
	const drift = [];
	const missingExt = [];
	for (const [rel, re, label] of sides) {
		const head = rel.split("/")[0];
		if (EXTERNAL_PKG_CANDIDATES[head] && !externalPkgDir(head)) {
			missingExt.push(label);
			continue;
		}
		const got = parse(rel, re);
		if (!got) drift.push(`${label}: ${rel} 未找到协议版本常量`);
		else if (JSON.stringify(got) !== JSON.stringify(upstream)) drift.push(`${label}: ${got.join(",")} ≠ pi-mcp ${upstream.join(",")}`);
	}
	if (drift.length > 0) bad(id, drift.join(" | "));
	else if (missingExt.length > 0) skip(id, `本地侧已通过；外部 ${missingExt.join(" / ")} 候选全缺已跳过`);
	else ok(id, `${sides.length} 处与 pi-mcp [${upstream.join(", ")}] 逐字一致`);
}

// ───────────────────────────── C19：systemd 单元模板可渲染 ─────────────────────────────

/**
 * 仓库里唯一的 systemd 面是 wechat 的单元：仓库只放占位符模板，真实单元由 `install` 按运行态渲染。
 * 模板漂移上一轮真的发生过（已装单元与本仓模板不一致，只能人肉发现）⇒ 这里机检四条，不 spawn systemd：
 *  ① `renderUnit()` 用假 node 路径 + 假包根渲染后不得有 `@…@` 残留；
 *  ② ExecStart 必须是 `<node> <包根>/bin/*.mjs run`（不能是 src/main.ts：node 拒绝剥 node_modules 下的 .ts）；
 *  ③ `RestartPreventExitStatus` 必须同时含 3（前置不满足）与 78（配置错）——这两类重启不会自愈；
 *  ④ 仓库里的模板本身只含占位符：不许出现本机家目录字面量或代理端口。
 */
async function checkSystemdUnitRendering() {
	const id = "C19 systemd 单元模板可渲染";
	if (skipIfExternalMissing(id, "wechat-gateway-cli")) return;
	const templateRel = "wechat-gateway-cli/systemd/wechat-gateway.service";
	const template = read(templateRel);
	if (template === undefined) {
		bad(id, `缺模板 ${templateRel}`);
		return;
	}
	let mod;
	try {
		mod = await importTs("wechat-gateway-cli/src/main.ts");
	} catch (error) {
		bad(id, `import renderUnit 失败: ${short(error)}`);
		return;
	}
	if (typeof mod.renderUnit !== "function" || typeof mod.parseExecStart !== "function") {
		bad(id, "src/main.ts 未导出 renderUnit / parseExecStart");
		return;
	}
	const fakeNode = "/nonexistent-node/bin/node";
	const fakeRoot = "/nonexistent-pkg-root/wechat-gateway-cli";
	const rendered = mod.renderUnit(template, { execPath: fakeNode, packageRoot: fakeRoot });
	const problems = [];
	const leftover = /@[A-Z_]+@/.exec(rendered);
	if (leftover) problems.push(`渲染后仍有占位符 ${leftover[0]}`);
	const args = mod.parseExecStart(rendered);
	const bin = `${fakeRoot}/bin/wechat-gateway.mjs`;
	if (args[0] !== fakeNode) problems.push(`ExecStart 的 node=${args[0]}`);
	if (args[1] !== bin || !args[1].endsWith(".mjs")) problems.push(`ExecStart 的可执行文件=${args[1]}（要 ${bin}）`);
	if (args[2] !== "run") problems.push(`ExecStart 的子命令=${args[2]}（要 run）`);
	const prevent = (/^RestartPreventExitStatus=(.*)$/m.exec(rendered)?.[1] ?? "").trim().split(/\s+/);
	if (!prevent.includes("3") || !prevent.includes("78")) problems.push(`RestartPreventExitStatus=${prevent.join(" ")}（要含 3 与 78）`);
	if (/\/home\/|7890/.test(template)) problems.push("模板含本机家目录或代理端口（只能留占位符）");
	for (const ph of ["@NODE@", "@PKG_ROOT@", "@BIN@"]) if (!template.includes(ph)) problems.push(`模板缺占位符 ${ph}`);
	if (problems.length === 0) ok(id, `假根 ${fakeRoot}：无 @…@ 残留、ExecStart=<node> bin/*.mjs run、排除 3/78；模板仅占位符`);
	else bad(id, problems.slice(0, 3).join(" | "));
}

// ───────────────────────────── C20–C24：P2 收口批契约门 ─────────────────────────────

/** C20：presence 必填集以代码为准，contract.md 的 ✅ 字段必须 ⊇ 代码必填集（doc 更严不算错，漏标算错）。 */
function checkPresenceRequired() {
	const id = "C20 presence 必填集 doc⊇code";
	// 2026-12-27 名册契约独立成零依赖 pi-presence-contract：PRESENCE_REQUIRED 真源在该包；
	// pi-session-registry/lib 与 pi-mailbox/src/presence.mjs 只转出。
	const src = read("pi-presence-contract/index.mjs");
	if (src === undefined) {
		bad(id, "pi-presence-contract/index.mjs 不存在");
		return;
	}
	const required = [...(/export const PRESENCE_REQUIRED\s*=\s*\[([^\]]+)\]/.exec(src)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
	if (required.length === 0) {
		bad(id, "pi-presence-contract/index.mjs 未解析出 PRESENCE_REQUIRED");
		return;
	}
	const doc = read("docs/contract-mailbox.md") ?? "";
	// 2026-12-12 修：原判据把标题钉成字面量 `## 1. \`presence/`，contract.md 把路径锚成
	// `<root>/presence/…`（docs 门 C 腿要求锚点）后整段解析不到 ⇒ C20 变成恒红。
	// 改成结构性匹配：`## 1.` 段标题里出现 `presence/` 即可，段尾仍是下一个 `## `。
	const start = /^## 1\.[^\n]*presence\//m.exec(doc)?.index ?? -1;
	const end = start >= 0 ? doc.indexOf("\n## ", start + 1) : -1;
	const section = start >= 0 ? doc.slice(start, end >= 0 ? end : undefined) : "";
	const documented = [...section.matchAll(/^\|\s*`([^`]+)`\s*\|\s*✅/gm)].map((m) => m[1]);
	const missing = required.filter((name) => !documented.includes(name));
	if (documented.length === 0) bad(id, "contract.md presence 表未解析出任何 ✅ 字段");
	else if (missing.length > 0) bad(id, `code 必填 [${required.join(",")}] 中 doc 漏标: ${missing.join(",")}`);
	else ok(id, `code [${required.join(",")}] ⊆ doc ✅ [${documented.join(",")}]`);
}

/** C21：pi-session-integrity/core.mjs 的导出名冻结面（Object.keys 排序后逐行）；快照文件是唯一真源。 */
async function checkCoreExportSnapshot() {
	const id = "C21 core.mjs 导出名快照";
	const snapshotRel = "tests/contracts/core-exports.snapshot.txt";
	const snapshot = read(snapshotRel);
	if (snapshot === undefined) {
		bad(id, `缺 ${snapshotRel}（用 node tests/contracts/contract-check.mjs --update-snapshot 重生）`);
		return;
	}
	let keys;
	try {
		keys = Object.keys(await importTs("pi-session-integrity/core.mjs")).sort();
	} catch (error) {
		bad(id, `import core.mjs 失败: ${short(error)}`);
		return;
	}
	const pinned = snapshot.split("\n").map((line) => line.trim()).filter(Boolean);
	const added = keys.filter((name) => !pinned.includes(name));
	const missing = pinned.filter((name) => !keys.includes(name));
	if (added.length === 0 && missing.length === 0) ok(id, `${keys.length} 个导出名与快照一致`);
	else
		bad(
			id,
			[added.length ? `新增: ${added.join(",")}` : "", missing.length ? `缺失: ${missing.join(",")}` : ""]
				.filter(Boolean)
				.join(" | ") + "（确认后 --update-snapshot）",
		);
}

/** C22：stdio MCP 骨架的 errorCode 表与已装 @earendil-works/pi-mcp 同名同值。 */
async function checkMcpErrorCodes() {
	const id = "C22 MCP 错误码与 pi-mcp 同源";
	if (skipIfExternalMissing(id, "mcp-stdio-server")) return;
	const upstreamFile = path.join(ROOT, "node_modules/@earendil-works/pi-mcp/dist/protocol/jsonrpc.js");
	if (!fs.existsSync(upstreamFile)) {
		skip(id, `pi-mcp 未安装（${path.relative(ROOT, upstreamFile)}），无法对拍`);
		return;
	}
	let upstream;
	try {
		upstream = (await import(pathToFileURL(upstreamFile).href)).JSON_RPC_ERROR_CODES;
	} catch (error) {
		bad(id, `import pi-mcp jsonrpc 失败: ${short(error)}`);
		return;
	}
	let local;
	try {
		local = (await importTs("mcp-stdio-server/index.mjs")).JSON_RPC_ERROR_CODES;
	} catch (error) {
		bad(id, `import mcp-stdio-server 失败: ${short(error)}`);
		return;
	}
	if (!upstream || !local) {
		bad(id, `未导出 JSON_RPC_ERROR_CODES（upstream=${Boolean(upstream)} local=${Boolean(local)}）`);
		return;
	}
	const keysOf = (table) => Object.keys(table).sort();
	const drift = [];
	const upKeys = keysOf(upstream);
	const localKeys = keysOf(local);
	if (JSON.stringify(upKeys) !== JSON.stringify(localKeys)) drift.push(`键不同: local=[${localKeys.join(",")}] upstream=[${upKeys.join(",")}]`);
	for (const name of upKeys) {
		if (local[name] !== upstream[name]) drift.push(`${name}: local=${local[name]} upstream=${upstream[name]}`);
	}
	if (drift.length === 0) ok(id, `${upKeys.length} 个码同名同值（parseError/invalidRequest/methodNotFound/invalidParams/internalError）`);
	else bad(id, drift.join(" | "));
}

/** C23：pi-auto 状态 schema 快照（共享运行时在 pi-auto-core；形状冻结在 pi-auto-core/index.d.mts）。 */
async function checkAutoStateSchema() {
	const id = "C23 pi-auto AutoState schema 快照";
	const AUTO_STATE_FIELDS = [
		"pid",
		"cwd",
		"sessionId",
		"keepAlive",
		"rounds",
		"outcome",
		"phase",
		"startedAt",
		"updatedAt",
		"procStart",
		"handoffStage",
		"handoffPercent",
		"handoffReminders",
		"handoffFired",
		"contextPercentMax",
		"lastHandoffAt",
		"idleNudges",
		"idleDate",
		"idleDueAt",
	];
	const src = read("pi-auto-core/index.d.mts");
	if (src === undefined) {
		bad(id, "pi-auto-core/index.d.mts 不存在");
		return;
	}
	const block = /export interface AutoState\s*\{([\s\S]*?)\n\}/.exec(src)?.[1];
	if (!block) {
		bad(id, "未见 export interface AutoState");
		return;
	}
	const fields = [...block.matchAll(/^\s*([A-Za-z_$][\w$]*)\??:/gm)].map((m) => m[1]);
	const added = fields.filter((name) => !AUTO_STATE_FIELDS.includes(name));
	const missing = AUTO_STATE_FIELDS.filter((name) => !fields.includes(name));
	if (added.length === 0 && missing.length === 0) ok(id, `${fields.length} 个字段与快照一致`);
	else {
		const hints = [
			...added.map((name) => `新增 ${name}（先确认是否该进契约门）`),
			...missing.map((name) => `删除 ${name}（先确认消费方与回灌兼容）`),
		];
		bad(id, `${hints.join(" | ")}；快照名单在 contract-check.mjs 的 AUTO_STATE_FIELDS`);
	}
}

/** C24：批合并只有 kit.mergeBatch 一份实现，两个消费方都 import 并调用；出现第二段 dedupeKey 过滤即红。 */
function checkMergeBatchSingle() {
	const id = "C24 批合并单点（mailbox/wake 同调 kit.mergeBatch）";
	const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
	const consumers = ["pi-mailbox/src/delivery/plan.ts", "pi-auto-core/src/wake.mjs"];
	const problems = [];
	for (const rel of consumers) {
		const src = read(rel);
		if (src === undefined) {
			problems.push(`${rel} 不存在`);
			continue;
		}
		const code = stripComments(src);
		if (!/import\s*\{[^}]*\bmergeBatch\b[^}]*\}\s*from\s*"pi-plugin-kit"/.test(code)) problems.push(`${rel} 未从 pi-plugin-kit import mergeBatch`);
		else if (!/mergeBatch\s*\(/.test(code)) problems.push(`${rel} 未调用 mergeBatch()`);
		const second = /\.(?:filter|reduce)\s*\([^)]*dedupeKey|for\s*\([^)]*\)\s*\{[^}]{0,400}?dedupeKey/.exec(code);
		if (second) problems.push(`${rel} 出现第二份合并实现: ${second[0].replace(/\s+/g, " ").slice(0, 60)}`);
	}
	if (problems.length === 0) ok(id, `${consumers.length} 个消费方只 import/调 kit.mergeBatch；无 dedupeKey 过滤环`);
	else bad(id, problems.join(" | "));
}

/**
 * C27：名册扫描（"谁在线"）两份读面行为同式 —— `pi-mailbox/src/presence.mjs#listPresence`
 * 与 `pi-wechat-gateway/src/presence.ts#listPresence`。
 *
 * 2026-12-27 名册契约独立后：两边都转出/同式实现 `pi-presence-contract` 的 `listPresence`（wechat 保留
 * `(dir, staleMs)` 形参包装以兼容既有调用方），所以本条仍按行为对拍：同一份夹具两边 pid 集合一致，
 * 且过期口径同式（默认 90s）。
 * 注：两边已共享同一实现 ⇒ 本条的「交叉对拍」降级为出口连通性/夹具一致性校验（防薄包装改坏形参适配）。
 */
async function checkPresenceListSame() {
	const id = "C27 名册扫描两份实现行为同式（mailbox listPresence ↔ wechat listPresence）";
	if (skipIfExternalMissing(id, "wechat-gateway-cli")) return;
	const problems = [];
	let mailbox;
	let wechat;
	try {
		mailbox = await import(pathToFileURL(path.join(ROOT, "pi-mailbox/src/presence.mjs")).href);
	} catch (error) {
		problems.push(`pi-mailbox/src/presence.mjs import 失败: ${short(error)}`);
	}
	try {
		wechat = await importTs("wechat-gateway-cli/src/presence.ts");
	} catch (error) {
		problems.push(`wechat-gateway-cli/src/presence.ts import 失败: ${short(error)}`);
	}
	if (problems.length > 0) {
		bad(id, problems.join(" | "));
		return;
	}
	if (typeof mailbox.listPresence !== "function") problems.push("pi-mailbox 未导出 listPresence（读方口径应挂在契约出口）");
	if (typeof wechat.listPresence !== "function") problems.push("wechat 未导出 listPresence");
	if (problems.length > 0) {
		bad(id, problems.join(" | "));
		return;
	}
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-presence-"));
	try {
		const now = Date.now();
		const write = (name, value) => fs.writeFileSync(path.join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
		write("101.json", { pid: 101, cwd: "/p/a", heartbeatAt: new Date(now - 1_000).toISOString() });
		write("102.json", { pid: 102, cwd: "/p/b", heartbeatAt: new Date(now - 10 * 60_000).toISOString() }); // 过期
		write("103.json", { pid: 103, cwd: "/p/c" }); // 无心跳：两边都收（ts=0 不算过期）
		write("104.json", { cwd: "/p/d", heartbeatAt: new Date(now).toISOString() }); // 缺 pid
		write("105.json", "{坏"); // 坏件
		write("notes.txt", "ignore me");
		const readPids = (list) => [...new Set(list.map((entry) => Number(entry?.pid)))].sort((a, b) => a - b);
		const gotMailbox = readPids(mailbox.listPresence(dir));
		const gotWechat = readPids(wechat.listPresence(dir));
		if (JSON.stringify(gotMailbox) !== JSON.stringify(gotWechat)) {
			problems.push(`pid 集合漂移 mailbox=${JSON.stringify(gotMailbox)} wechat=${JSON.stringify(gotWechat)}`);
		}
		const want = [101, 103];
		if (JSON.stringify(gotMailbox) !== JSON.stringify(want)) {
			problems.push(`口径漂移（应只收未过期且字段齐的 [101,103]）: ${JSON.stringify(gotMailbox)}`);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
	if (problems.length === 0) ok(id, "同一份夹具（好/过期/缺字段/坏件/非 json）两边 pid 集合一致");
	else bad(id, problems.join(" | "));
}

/**
 * C28：读方名册入口唯一 —— 不许再出现第二个自己拼 `presence` 目录路径的地方。
 * 例外是**登记在案**的独立读方（wechat / pi-peer-agent）：它们是可选插件，
 * 必须「不装 pi-mailbox 也能用」；根解析由 C1 对拍。新增独立读方必须在此登记并写理由。
 */
function checkPresenceEntryUnique() {
	const id = "C28 名册读取入口唯一（pi-mailbox/addressing；独立读方白名单）";
	const allowed = new Set([
		"pi-mailbox/src/paths.mjs",
		"pi-mailbox/src/presence.mjs",
		"pi-mailbox/src/contract.mjs",
		"pi-mailbox/src/addressing.mjs",
		"pi-mailbox/index.ts",
		"wechat-gateway-cli/src/config.ts", // 独立实现 wechat 的根解析（C1 对拍）
		"wechat-gateway-cli/src/presence.ts", // 刻意的独立实现，C27 对拍
		"pi-peer-agent/src/state.mjs", // 可选插件独立读方（C1 对拍根解析；不装 mailbox 也要能找同 cwd 活会话）
		"pi-presence-contract/index.mjs", // 名册零依赖契约库（presence 路径/读写/GC 的唯一实现，2026-12-27）
		"pi-session-registry/src/registry.mjs", // 名册 peer 判据出口（契约面转出 pi-presence-contract，不另造路径口径）
		"pi-session-registry/extensions/pi-session-registry.ts", // 名册 writer 实现（经库的 presenceDir() 算路径并原子写，不另造口径）
		"tests/contracts/contract-check.mjs", // 本门自己的判据文本
	]);
	const patterns = [
		new RegExp(`${"presence"}[/\\\\][^\`"']*\\.json`),
		/path\.join\([^)\n]*["']presence["']/,
	];
	const problems = [];
	const walk = (dir) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === "node_modules" || entry.name === "test" || entry.name === ".git" || entry.name === "archive") continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
				continue;
			}
			if (!/\.(?:ts|mjs|js)$/.test(entry.name)) continue;
			const rel = path.relative(ROOT, full).split(path.sep).join("/");
			if (allowed.has(rel)) continue;
			const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
			const src = stripComments(fs.readFileSync(full, "utf8"));
			if (patterns.some((re) => re.test(src))) problems.push(rel);
		}
	};
	const workspaces = json("package.json")?.workspaces ?? [];
	for (const pkg of workspaces) {
		const abs = path.join(ROOT, pkg);
		if (fs.existsSync(abs)) walk(abs);
	}
	if (problems.length === 0) ok(id, `扫描 ${workspaces.length} 个 workspace：名册路径只在契约出口 + 登记独立读方`);
	else bad(id, `这些文件自己拼 presence 路径：${problems.join(", ")}（读方请 import "pi-mailbox/addressing"，或登记独立读方并加对拍）`);
}

// ───────────────────────────── C25–C26：发布面 / CI 对齐（第 7 轮审计） ─────────────────────────────

/** registry.tsv 第 3 列里本机 monorepo 的路径前缀（从 ROOT ↔ home 现算，不写死布局）。 */
const LOCAL_REPO_PREFIX = (() => {
	const rel = path.relative(home, ROOT).split(path.sep).join("/");
	return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? `~/${rel}/` : "";
})();

/**
 * C25：registry.tsv 第 6 列 install 的 `npm:<pkg>` 段 ↔ 对应包的 package.json `name`。
 *
 * 版本不绑也不比：版本真源是 git 历史 / `npm view`，本机已装版本看 `pi list`；
 * registry 只记 npm 包名，所以这里只判「包名与 package.json name 一致 + 清单可读」。
 */
function checkRegistryNpmVersions() {
	const id = "C25 registry npm 包名 ↔ package.json（不校验版本）";
	const tsv = read("registry.tsv");
	if (tsv === undefined) {
		// 没有 registry.tsv（非开发仓形态）就没有可比对象 ⇒ 诚实 SKIP，不假红也不假绿。
		skip(id, "registry.tsv 不存在（非开发仓形态）");
		return;
	}
	const problems = [];
	let inspected = 0;
	let skippedRows = 0;
	for (const line of tsv.split("\n")) {
		if (!line.trim() || line.startsWith("#")) continue;
		const cols = line.split("\t");
		if (cols.length < 6) continue;
		const rawPath = cols[2].trim();
		// 邻仓外部包行：候选目录全缺时拿不到 package.json 可比 ⇒ 该行诚实跳过（不把缺邻仓当 FAIL）。
		if (EXTERNAL_PKG_CANDIDATES[cols[0]] && !externalPkgDir(cols[0])) {
			skippedRows += 1;
			continue;
		}
		const localPrefix = LOCAL_REPO_PREFIX && rawPath.startsWith(LOCAL_REPO_PREFIX) ? LOCAL_REPO_PREFIX : undefined;
		let manifest;
		if (localPrefix) {
			manifest = json(`${rawPath.slice(localPrefix.length)}/package.json`);
		} else {
			const candidates = EXTERNAL_PKG_CANDIDATES[cols[0]] ?? [];
			for (const dir of candidates) {
				try {
					manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
					break;
				} catch {
					/* 试下一个候选 */
				}
			}
			if (!manifest) {
				const absDir = rawPath.startsWith("~/") ? path.join(home, rawPath.slice(2)) : path.resolve(ROOT, rawPath);
				try {
					manifest = JSON.parse(fs.readFileSync(path.join(absDir, "package.json"), "utf8"));
				} catch {
					manifest = json(`${path.basename(rawPath)}/package.json`);
				}
			}
		}
		for (const segment of cols[5].split(";").map((part) => part.trim())) {
			const m = /^npm:([^\s@（(]+)/.exec(segment);
			if (!m) continue; // 没有 npm 段：该行跳过
			inspected += 1;
			const pkgName = m[1];
			if (!manifest) {
				problems.push(`${cols[0]}: 缺 ${rawPath}/package.json`);
				continue;
			}
			if (manifest.name !== pkgName) problems.push(`${cols[0]}: npm 包名 ${pkgName} ≠ package.json name ${manifest.name}`);
		}
	}
	if (problems.length > 0) bad(id, problems.slice(0, 3).join(" | "));
	else if (inspected === 0 && skippedRows === 0) bad(id, "registry.tsv 未解析出任何 npm:<pkg> 段");
	else if (skippedRows > 0) skip(id, `${skippedRows} 行属邻仓外部包（候选目录全缺）已跳过；其余 ${inspected} 个 npm 包名与 package.json 一致`);
	else ok(id, `${inspected} 个 npm 包名与 package.json 一致（不记版本；版本看 git / npm view / pi list）`);
}

/** C26：CI 的 packages matrix 的 `pkg:` 集合 ↔ 根 package.json 的 `workspaces` 集合（双向差集为空）。
 *
 * 2026-12-13 起数据源从 ci.yml 的静态 `include:` 行搬到 `scripts/ci-matrix.json`：
 * 唯一的 job 级 `if` 是「按包跳过」判据，而 `jobs.<id>.if` 在 `strategy.matrix` 展开**之前**求值、
 * 拿不到 matrix 上下文 ⇒ 只能把整张矩阵改成 `changed` job 切好的动态矩阵。
 * 不变量没变（包名集合 ↔ workspaces 双向差集为空），所以 C26 保留原 id；另外新增一条副判据：
 * ci.yml 里**不许**再写死第二份 `- { pkg: … }` 静态 include（两份真源就会漂）。
 */
function checkCiMatrixWorkspaces() {
	const id = "C26 CI packages matrix ↔ workspaces（双向差集为空）";
	const raw = read("scripts/ci-matrix.json");
	if (raw === undefined) {
		bad(id, "scripts/ci-matrix.json 不存在（CI 包矩阵的唯一真源）");
		return;
	}
	let entries;
	try {
		entries = JSON.parse(raw);
	} catch (e) {
		bad(id, `scripts/ci-matrix.json 不是合法 JSON：${e.message}`);
		return;
	}
	if (!Array.isArray(entries) || entries.length === 0) {
		bad(id, "scripts/ci-matrix.json 是空表或不是数组");
		return;
	}
	const matrix = new Set(entries.map((e) => e && e.pkg).filter((p) => typeof p === "string"));
	const rootPkg = json("package.json");
	const workspaces = new Set((Array.isArray(rootPkg?.workspaces) ? rootPkg.workspaces : []).map((w) => path.basename(w)));
	if (matrix.size === 0) {
		bad(id, "scripts/ci-matrix.json 未解析出 pkg 项");
		return;
	}
	if (workspaces.size === 0) {
		bad(id, "根 package.json 的 workspaces 为空或不可解析");
		return;
	}
	// 副判据：ci.yml 不能又长出一份静态 include（注释里的行不算：以 `#` 开头的会被下面的正则排除）。
	const yml = read(".github/workflows/ci.yml");
	if (yml === undefined) {
		bad(id, ".github/workflows/ci.yml 不存在");
		return;
	}
	const dupe = [...yml.matchAll(/^\s*-\s*\{\s*pkg:\s*([A-Za-z0-9_./-]+)/gm)].map((m) => m[1]);
	if (dupe.length > 0) {
		bad(id, `ci.yml 又写死了 ${dupe.length} 行静态 matrix include（唯一真源应为 scripts/ci-matrix.json）`);
		return;
	}
	if (!/include:\s*\$\{\{\s*fromJson\(needs\.changed\.outputs\.matrix\)\s*\}\}/.test(yml)) {
		bad(id, "ci.yml 的 packages matrix 不是 include: fromJson(changed.outputs.matrix)");
		return;
	}
	const matrixOnly = [...matrix].filter((pkg) => !workspaces.has(pkg)).sort();
	const workspacesOnly = [...workspaces].filter((pkg) => !matrix.has(pkg)).sort();
	if (matrixOnly.length === 0 && workspacesOnly.length === 0) {
		ok(id, `matrix ${matrix.size} 项 == workspaces ${workspaces.size} 项（SSOT: scripts/ci-matrix.json）`);
		return;
	}
	bad(
		id,
		[
			matrixOnly.length ? `matrix 多出: ${matrixOnly.join(",")}` : "",
			workspacesOnly.length ? `workspaces 多出: ${workspacesOnly.join(",")}` : "",
		]
			.filter(Boolean)
			.join(" | "),
	);
}

/**
 * C29：pi-auto `next/<cwdTag>.json` marker 形状快照。消费方是**仓外**进程 `~/.pi/agent/bin/handoff-watch`
 * （它只 glob `next/*.json`、以文件内的 `cwd` 为准），所以字段增删不能只靠包内用例兜——契约冻结在
 * PLAN `handoff-watcher-20261210` §1.1。
 *
 * 本函数只负责「去哪读形状」，快照与对拍在 `tests/contracts/contract-c29.mjs` 的 `EXPECTED_KEYS`/`compareShape`
 * （gate.sh 的 D2 阴性控制直接 import 那两个纯导出，所以那边不读盘）。
 * 读顺序：① pi-auto 自己的用例里 `Object.keys(m).sort(), [...]` 断言（写方对外的自我声明）；
 * ② 退回写点 `pi-auto/src/units/session/marker.ts` 的 `NextMarker` 接口字段（`src/kit/paths.ts` 只造路径、
 * 不造形状，它不是形状真源）。两边都读不到 ⇒ FAIL，不许 SKIP。
 */
async function checkNextMarkerShape() {
	const id = "C29 pi-auto next/*.json marker 形状 ↔ handoff-watch 契约（PLAN handoff-watcher §1.1）";
	const { EXPECTED_KEYS, compareShape } = await import(pathToFileURL(path.join(HERE, "contract-c29.mjs")).href);
	let keys;
	let source;
	const literal = /Object\.keys\(m\)\.sort\(\),\s*(\[[^\]\n]*\])/.exec(read("pi-auto/test/next-marker.test.mjs") ?? "")?.[1];
	if (literal) {
		try {
			keys = JSON.parse(literal);
			source = "pi-auto/test/next-marker.test.mjs 的 Object.keys 断言";
		} catch {
			keys = undefined;
		}
	}
	if (!Array.isArray(keys)) {
		const block = /export interface NextMarker\s*\{([\s\S]*?)\n\}/.exec(read("pi-auto/src/units/session/marker.ts") ?? "")?.[1];
		if (!block) {
			bad(id, "读不到 pi-auto 的 marker 形状（next-marker.test.mjs 断言与 src/units/session/marker.ts 接口都没有）");
			return;
		}
		keys = [...block.matchAll(/^\s*([A-Za-z_$][\w$]*)\??:/gm)].map((m) => m[1]);
		source = "pi-auto/src/units/session/marker.ts 的 NextMarker 接口";
	}
	const { ok: same, added, missing } = compareShape(keys);
	if (same) {
		ok(id, `${keys.length} 个字段与快照一致（${source}）`);
		return;
	}
	bad(
		id,
		[
			added.length ? `新增 ${added.join(",")}` : "",
			missing.length ? `删除 ${missing.join(",")}` : "",
			`契约真源 PLAN handoff-watcher-20261210 §1.1；快照名单在 tests/contracts/contract-c29.mjs EXPECTED_KEYS（${EXPECTED_KEYS.length} 个字段，读自${source}）`,
		]
			.filter(Boolean)
			.join(" | "),
	);
}

/**
 * C32：发布面不收内部实现 —— 运行时代码里不许用 `export * from ...` 把内部模块整片 re-export
 * （pi-auto 的 extension 曾在 2026-12-16 前仍 `export * from "../src/contract.ts"`，把 48 个内部名漏到
 * `pi-auto-unattended` 根出口；当时已收窄到 `./contract`，该子路径后又随 hub 退役于 8.0.0 删除）。要暴露纯函数请显式列名并进 ownership §4。
 */
function checkNoWildcardExports() {
	const id = "C32 发布面无 export * 内部泄漏";
	const workspaces = json("package.json")?.workspaces ?? [];
	const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
	const problems = [];
	const walk = (dir) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === "node_modules" || entry.name === "test" || entry.name === "tests" || entry.name === ".git" || entry.name === "archive") continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (/\.(?:ts|mts|cts|tsx|mjs|cjs|js)$/.test(entry.name)) {
				const src = stripComments(fs.readFileSync(full, "utf8"));
				if (/^\s*export\s+\*\s+from/m.test(src)) problems.push(path.relative(ROOT, full).split(path.sep).join("/"));
			}
		}
	};
	for (const pkg of workspaces) {
		const abs = path.join(ROOT, pkg);
		if (fs.existsSync(abs)) walk(abs);
	}
	if (problems.length === 0) ok(id, `扫描 ${workspaces.length} 个 workspace：无 export * 整片泄漏`);
	else bad(id, `这些文件仍 export *：${problems.join(", ")}（改成显式导出并登记 ownership §4）`);
}

/**
 * C33：hub 端点解析两份同式独立实现的对拍 —— `pi-agent-handoff/src/providers/hub.ts#resolveHubEndpoint`
 * 与 `pi-peer-agent/src/transports/hub.mjs#resolveHubEndpoint`。
 *
 * 为什么允许两份：两包独立发布、不做合并；对外契约（`PI_HUB_URL` > `listen.json` > 回环，
 * token `PI_HUB_TOKEN` > token 文件，`0.0.0.0`/`::` 归一 127.0.0.1）必须同一行为。
 * 判据：同一组 env/配置文件夹具下两个 resolver 输出 `{url, token, tokenSource}` 完全一致，
 * 且等于手写期望；另核对客户端 brief 常量 40/32768 与 hub capability 一致。
 */
async function checkHubEndpointResolvers() {
	const id = "C33 hub 端点解析两份实现行为同式（handoff ↔ peer-agent；含 attach 回退 + capability 常量）";
	const problems = [];
	const load = async (rel, label) => {
		try {
			return await importTs(rel);
		} catch (error) {
			problems.push(`${label} import 失败: ${short(error)}`);
			return undefined;
		}
	};
	const [handoffHub, peerHub, peerEnv, handoffConfig, handoffBrief] = await Promise.all([
		load("pi-agent-handoff/src/providers/hub.ts", "handoff hub.ts"),
		load("pi-peer-agent/src/transports/hub.mjs", "peer-agent hub.mjs"),
		load("pi-peer-agent/src/env.mjs", "peer-agent env.mjs"),
		load("pi-agent-handoff/src/config.ts", "handoff config.ts"),
		load("pi-agent-handoff/src/brief.ts", "handoff brief.ts"),
	]);
	if (typeof handoffHub?.resolveHubEndpoint !== "function") problems.push("handoff hub.ts 未导出 resolveHubEndpoint");
	if (typeof peerHub?.resolveHubEndpoint !== "function") problems.push("peer-agent hub.mjs 未导出 resolveHubEndpoint");
	if (typeof peerHub?.HUB_MIN_BRIEF_CHARS !== "number") problems.push("peer-agent hub.mjs 未导出 HUB_MIN_BRIEF_CHARS");
	if (typeof peerEnv?.thresholds !== "function") problems.push("peer-agent env.mjs 未导出 thresholds");
	if (typeof handoffConfig?.readConfig !== "function") problems.push("handoff config.ts 未导出 readConfig");
	if (typeof handoffBrief?.MAX_BRIEF_BYTES !== "number") problems.push("handoff brief.ts 未导出 MAX_BRIEF_BYTES");
	if (problems.length > 0) {
		bad(id, problems.join(" | "));
		return;
	}

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-hub-endpoint-"));
	const listenFile = path.join(dir, "listen.json");
	const tokenFile = path.join(dir, "token");
	const clear = () => {
		fs.rmSync(listenFile, { force: true });
		fs.rmSync(tokenFile, { force: true });
	};
	const listen = (value) => fs.writeFileSync(listenFile, JSON.stringify(value));
	const token = (value) => fs.writeFileSync(tokenFile, value);
	const env = (patch = {}) => ({ PI_HUB_CONFIG_DIR: dir, ...patch });
	const LOOPBACK = ["127","0","0","1"].join(".");
	const at = (port) => `http://${LOOPBACK}:${port}`;
	// [标签, setup, env, 期望（undefined = 无端点）]
	const cases = [
		["默认回环 6768", () => {}, env(), { url: at(6768), token: "", tokenSource: "none" }],
		[
			"listen.json host/port + attach 回退主 token 文件（不注入窄令牌）",
			() => {
				listen({ host: "127.0.0.1", port: 7001 });
				token("main-token\n");
			},
			env(),
			{ url: at(7001), token: "main-token", tokenSource: "config-file" },
		],
		[
			"listen.json 0.0.0.0 归一回环",
			() => {
				listen({ host: "0.0.0.0", port: 7002 });
				token("main-token");
			},
			env(),
			{ url: at(7002), token: "main-token", tokenSource: "config-file" },
		],
		[
			"listen.json :: 归一回环",
			() => listen({ host: "::", port: 7003 }),
			env(),
			{ url: at(7003), token: "", tokenSource: "none" },
		],
		[
			"listen.json IPv6 加括号",
			() => listen({ host: "::1", port: 7004 }),
			env(),
			{ url: "http://[::1]:7004", token: "", tokenSource: "none" },
		],
		[
			"listen.json 缺 host ⇒ 回环",
			() => listen({ port: 7005 }),
			env(),
			{ url: at(7005), token: "", tokenSource: "none" },
		],
		[
			"listen.json 空对象 ⇒ 回环 6768",
			() => listen({}),
			env(),
			{ url: at(6768), token: "", tokenSource: "none" },
		],
		[
			"PI_HUB_URL 优先于 listen.json（去尾斜杠）",
			() => {
				listen({ host: "0.0.0.0", port: 7002 });
				token("main-token");
			},
			env({ PI_HUB_URL: "http://hub.example.test:8080///" }),
			{ url: "http://hub.example.test:8080", token: "main-token", tokenSource: "config-file" },
		],
		[
			"PI_HUB_TOKEN（窄令牌）优先于 token 文件",
			() => {
				listen({ port: 7006 });
				token("main-token");
			},
			env({ PI_HUB_TOKEN: "narrow-tok" }),
			{ url: at(7006), token: "narrow-tok", tokenSource: "PI_HUB_TOKEN" },
		],
		[
			"空白 PI_HUB_TOKEN 按未设 ⇒ attach 回退 token 文件",
			() => {
				listen({ port: 7007 });
				token("main-token");
			},
			env({ PI_HUB_TOKEN: "   " }),
			{ url: at(7007), token: "main-token", tokenSource: "config-file" },
		],
		[
			"只有 PI_HUB_URL、无任何 token",
			() => {},
			env({ PI_HUB_URL: at(7099) }),
			{ url: at(7099), token: "", tokenSource: "none" },
		],
		[
			"listen.json 端口非法（<=0）⇒ 无端点",
			() => listen({ port: 0 }),
			env(),
			undefined,
		],
	];
	try {
		for (const [label, setup, caseEnv, want] of cases) {
			clear();
			setup();
			const gotHandoff = handoffHub.resolveHubEndpoint(caseEnv);
			const gotPeer = peerHub.resolveHubEndpoint(caseEnv);
			const key = (value) => (value === undefined ? "undefined" : JSON.stringify(value));
			if (key(gotHandoff) !== key(gotPeer)) {
				problems.push(`${label}: 两份不一致 handoff=${key(gotHandoff)} peer=${key(gotPeer)}`);
			} else if (key(gotHandoff) !== key(want)) {
				problems.push(`${label}: got=${key(gotHandoff)} want=${key(want)}`);
			}
		}
		clear();
		// 客户端 brief 常量与 hub capability（40/32768）一致。
		const minBrief = peerHub.HUB_MIN_BRIEF_CHARS;
		const maxKickoffBytes = peerEnv.thresholds({}).maxKickoffBytes;
		const handoffMinBrief = handoffConfig.readConfig(path.join(dir, "agent-handoff-absent.json")).minBriefChars;
		const handoffMaxBrief = handoffBrief.MAX_BRIEF_BYTES;
		if (minBrief !== 40 || handoffMinBrief !== 40) {
			problems.push(`minBriefChars 漂移 peer=${minBrief} handoff=${handoffMinBrief}（hub capability=40）`);
		}
		if (maxKickoffBytes !== 32768 || handoffMaxBrief !== 32768) {
			problems.push(`maxBriefBytes 漂移 peer=${maxKickoffBytes} handoff=${handoffMaxBrief}（hub capability=32768）`);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
	if (problems.length === 0) {
		ok(id, `${cases.length} 组 env/夹具两份输出一致（含 0.0.0.0/:: 归一、attach 回退 token 文件）；brief 常量 40/32768`);
	} else {
		bad(id, problems.slice(0, 4).join(" | "));
	}
}

/**
 * C34：hub HTTP 传输层收敛对拍——`pi-hub-client#hubFetchJson/hubErrorOf/HUB_PATHS`
 * 已作为唯一传输实现，各消费方只保留各自失败语义；本条用注入 fetchImpl 覆盖 timeout/非 JSON/401/
 * 重试分支与「不得静默改超时」的边界（不联网、不碰真 hub）。
 */
async function checkHubHttpTransport() {
	const id = "C34 hub HTTP 传输层单一面（timeout/非 JSON/401/重试分支；消费方失败语义不变）";
	if (skipIfExternalMissing(id, "pi-hub-client")) return;
	const problems = [];
	const fail = (msg) => problems.push(msg);
	const load = async (rel, label) => {
		try {
			return await importTs(rel);
		} catch (error) {
			fail(`${label} import 失败: ${short(error)}`);
			return undefined;
		}
	};
	const [client, handoff, peer] = await Promise.all([
		load("pi-hub-client/index.mjs", "pi-hub-client"),
		load("pi-agent-handoff/src/providers/hub.ts", "handoff hub.ts"),
		load("pi-peer-agent/src/transports/hub.mjs", "peer-agent hub.mjs"),
	]);
	if (!client || !handoff || !peer) {
		bad(id, problems.join(" | "));
		return;
	}
	for (const name of ["hubFetchJson", "hubErrorOf"]) {
		if (typeof client[name] !== "function") fail(`pi-hub-client 未导出 ${name}`);
	}
	for (const name of ["handoff", "health", "sessions", "workspaces", "usage"]) {
		if (typeof client.HUB_PATHS?.[name] !== "string") fail(`HUB_PATHS.${name} 缺失`);
	}
	if (problems.length > 0) {
		bad(id, problems.join(" | "));
		return;
	}

	const LOOPBACK = ["127", "0", "0", "1"].join(".");
	const BASE = `http://${LOOPBACK}:6768`;
	const textResponse = (status, text) => ({ ok: status >= 200 && status < 300, status, text: async () => text });
	const jsonResponse = (status, value) => textResponse(status, JSON.stringify(value));

	try {
		// 1. hubFetchJson：URL/鉴权头/content-type/body/显式 timeout/一次 text 解析（当前主路径 /v1/sessions）。
		const seen = [];
		const res = await client.hubFetchJson({ url: BASE, token: "tok" }, {
			method: "POST",
			apiPath: `${client.HUB_PATHS.sessions}?x=1`,
			body: { a: 1 },
			timeoutMs: 2500,
			fetchImpl: async (url, init) => {
				seen.push({ url, init });
				return jsonResponse(201, { session: { id: "s1" } });
			},
		});
		if (seen.length !== 1) fail(`hubFetchJson 应调用 fetchImpl 一次，实际 ${seen.length}`);
		if (seen[0]?.url !== `${BASE}/v1/sessions?x=1`) fail(`URL 拼接漂移: ${seen[0]?.url}`);
		if (seen[0]?.init?.headers?.authorization !== "Bearer tok") fail("authorization 头不是小写 Bearer");
		if (seen[0]?.init?.headers?.["content-type"] !== "application/json") fail("有 body 时缺 content-type");
		if (seen[0]?.init?.body !== JSON.stringify({ a: 1 })) fail("body 未 JSON 序列化");
		if (!(seen[0]?.init?.signal instanceof AbortSignal)) fail("显式 timeoutMs 未挂 AbortSignal");
		if (res.parsed !== true || res.body?.session?.id !== "s1" || res.status !== 201 || res.ok !== true) fail("JSON 成功响应形状漂移");

		const noTimeoutCalls = [];
		await client.hubFetchJson({ url: BASE, token: "" }, {
			apiPath: client.HUB_PATHS.health,
			fetchImpl: async (url, init) => {
				noTimeoutCalls.push({ url, init });
				return jsonResponse(200, { ok: true });
			},
		});
		if (noTimeoutCalls[0]?.init?.signal !== undefined) fail("未传 timeoutMs 时不得默认加超时 signal");
		if (Object.keys(noTimeoutCalls[0]?.init?.headers ?? {}).length !== 0) fail("空 token / 无 body 时不应有额外头");

		const nonJson = await client.hubFetchJson({ url: BASE, token: "" }, {
			apiPath: client.HUB_PATHS.sessions,
			fetchImpl: async () => textResponse(200, "<html>login</html>"),
		});
		if (nonJson.parsed !== false || nonJson.body !== null || nonJson.rawText !== "<html>login</html>") {
			fail("非 JSON 响应未如实交出 parsed:false/rawText");
		}
		const empty = await client.hubFetchJson({ url: BASE, token: "" }, {
			apiPath: client.HUB_PATHS.health,
			fetchImpl: async () => textResponse(200, ""),
		});
		if (empty.parsed !== false || empty.body !== null || empty.rawText !== "") fail("空响应未按 parsed:false/rawText:'' 交出");

		const unauthorized = await client.hubFetchJson({ url: BASE, token: "bad" }, {
			apiPath: client.HUB_PATHS.sessions,
			fetchImpl: async () => jsonResponse(401, { error: { code: "unauthorized", message: "bad token" } }),
		});
		const nestedErr = client.hubErrorOf(unauthorized.body, unauthorized.status);
		if (unauthorized.status !== 401 || nestedErr.code !== "unauthorized" || nestedErr.message !== "bad token") {
			fail("401 嵌套错误信封解包漂移");
		}
		const flatErr = client.hubErrorOf({ code: "brief_too_short", message: "legacy flat" }, 400);
		const missingErr = client.hubErrorOf({}, 500);
		if (flatErr.code !== "brief_too_short" || flatErr.message !== "legacy flat") fail("扁平错误信封解包漂移");
		if (missingErr.code !== "" || missingErr.message !== "hub returned 500") fail("错误信封缺字段兜底漂移");

		// 2. handoff hubSubmit：不静默加超时；成功非 JSON → hub-bad-response；401 → unauthorized。
		const handoffSeen = [];
		const handoffGarbled = await handoff.hubSubmit({ url: BASE, token: "t", tokenSource: "PI_HUB_TOKEN" }, { from: "old", cwd: "/p", brief: "x".repeat(60) }, async (url, init) => {
			handoffSeen.push({ url, init });
			return textResponse(201, "<html>login</html>");
		});
		if (handoffGarbled.ok !== false || handoffGarbled.reason !== "hub-bad-response") fail("handoff 成功非 JSON 应 hub-bad-response");
		if (handoffSeen[0]?.init?.signal !== undefined) fail("handoff hubSubmit 现无超时，不得静默加 signal");
		if (handoffSeen[0]?.url !== `${BASE}/v1/sessions`) fail("handoff URL 漂移（主传输应为通用 /v1/sessions）");
		const handoffDenied = await handoff.hubSubmit({ url: BASE, token: "t", tokenSource: "PI_HUB_TOKEN" }, { from: "old", cwd: "/p", brief: "x".repeat(60) }, async () =>
			jsonResponse(401, { error: { code: "unauthorized", message: "bad token" } }),
		);
		if (handoffDenied.ok !== false || handoffDenied.reason !== "unauthorized" || handoffDenied.retryable !== false) {
			fail("handoff 401 词表漂移");
		}

		// 2b. 当前 hub + 窄令牌走通用会话面：handoff/peer 主路径都不碰已删除的 /v1/handoff。
		const narrowHandoffSeen = [];
		const narrowHandoff = await handoff.hubSubmit(
			{ url: BASE, token: "narrow", tokenSource: "PI_HUB_TOKEN" },
			{ from: "old", cwd: "/p", brief: "x".repeat(60) },
			async (url, init) => {
				narrowHandoffSeen.push({ url, method: init.method });
				if (init.method === "GET") return jsonResponse(200, { sessions: [], total: 0, truncated: false });
				if (url.endsWith("/v1/sessions")) return jsonResponse(201, { session: { id: "new-s1" } });
				if (url.endsWith("/v1/sessions/new-s1/prompt")) return jsonResponse(200, { disposition: "steered", claimed: true });
				if (url.endsWith("/v1/sessions/old/abort")) return jsonResponse(200, { ok: true });
				return jsonResponse(404, { error: { code: "not_found" } });
			},
		);
		if (narrowHandoff.ok !== true || narrowHandoff.id !== "new-s1") fail("handoff 窄令牌通用主路径漂移");
		if (narrowHandoffSeen.some((r) => r.url.includes("/v1/handoff"))) fail("handoff 窄令牌主路径不应请求 /v1/handoff");
		const narrowCap = await handoff.hubCapability(
			{ url: BASE, token: "narrow", tokenSource: "PI_HUB_TOKEN" },
			async () => jsonResponse(200, { sessions: [], total: 0, truncated: false }),
		);
		if (narrowCap?.available !== true || narrowCap.provider !== "hub") fail("handoff 窄令牌 GET /v1/sessions 探活漂移");

		const narrowPeerSeen = [];
		const narrowPeer = await peer.hubProbe(
			{ url: BASE, token: "narrow", tokenSource: "PI_HUB_TOKEN" },
			async (url) => {
				narrowPeerSeen.push(url);
				return jsonResponse(200, { sessions: [], total: 0, truncated: false, live: true });
			},
		);
		if (narrowPeer.available !== true || narrowPeer.transport !== "sessions") fail("peer 窄令牌 GET /v1/sessions 探活漂移");
		const narrowPeerSpawn = await peer.hubSpawn(
			{ url: BASE, token: "narrow", tokenSource: "PI_HUB_TOKEN" },
			{
				cwd: "/p",
				brief: "x".repeat(60),
				source: "cli",
				fetchImpl: async (url, init) => {
					narrowPeerSeen.push(url);
					if (!(init.signal instanceof AbortSignal)) fail("peer 窄令牌主路径必须保留 AbortSignal");
					if (url.endsWith("/v1/sessions")) return jsonResponse(201, { session: { id: "sess-narrow", pid: 99 } });
					if (url.endsWith("/v1/sessions/sess-narrow/prompt")) return jsonResponse(200, { ok: true });
					return jsonResponse(404, { error: { code: "not_found" } });
				},
			},
		);
		if (narrowPeerSpawn.ok !== true || narrowPeerSpawn.sessionId !== "sess-narrow" || narrowPeerSpawn.transport !== "sessions") {
			fail("peer 窄令牌通用主路径漂移");
		}
		if (narrowPeerSeen.some((url) => url.includes("/v1/handoff"))) fail("peer 窄令牌主路径不应请求 /v1/handoff");

		// 3. 旧 hub 回退（阴性控制/兼容）：通用端点不可用（404）⇒ 才回退 legacy /v1/handoff，
		//    from_not_found 掉 from 重试一次 + 超时信号 + 401/坏 JSON 词表。
		const postBodies = [];
		const peerRetryUrls = [];
		const peerRetry = await peer.hubSpawn(
			{ url: BASE, token: "narrow", tokenSource: "PI_HUB_TOKEN" },
			{
				cwd: "/p",
				brief: "x".repeat(60),
				source: "cli",
				from: "parent-abc",
				fetchImpl: async (url, init) => {
					peerRetryUrls.push(url);
					if (!(init.signal instanceof AbortSignal)) fail("peer hubSpawn 必须继续挂 AbortSignal");
					if (url.endsWith("/v1/sessions")) {
						return jsonResponse(404, { error: { code: "not_found", message: "old hub" } });
					}
					const body = JSON.parse(init.body);
					postBodies.push(body);
					return body.from
						? jsonResponse(404, { error: { code: "from_not_found", message: "no such session" } })
						: jsonResponse(201, { id: "sess-c34" });
				},
			},
		);
		if (peerRetry.ok !== true || peerRetry.sessionId !== "sess-c34" || peerRetry.lineage !== "dropped:from_not_found") {
			fail("peer from_not_found 掉 from 重试分支漂移");
		}
		if (peerRetryUrls[0] !== `${BASE}/v1/sessions` || peerRetryUrls[1] !== `${BASE}/v1/handoff`) {
			fail(`peer 主传输/回退 URL 漂移：${peerRetryUrls.join(",")}`);
		}
		if (postBodies.length !== 2 || postBodies[0].from !== "parent-abc" || "from" in postBodies[1]) {
			fail("peer 掉 from 重试请求体漂移");
		}
		const peerDenied = await peer.hubSpawn(
			{ url: BASE, token: "narrow", tokenSource: "PI_HUB_TOKEN" },
			{ cwd: "/p", brief: "x".repeat(60), source: "cli", fetchImpl: async () => jsonResponse(401, { error: { code: "unauthorized", message: "bad token" } }) },
		);
		if (peerDenied.ok !== false || peerDenied.reason !== "hub_unreachable" || peerDenied.retryable !== true) {
			fail("peer 401 词表漂移");
		}
		const peerGarbled = await peer.hubSpawn(
			{ url: BASE, token: "narrow", tokenSource: "PI_HUB_TOKEN" },
			{ cwd: "/p", brief: "x".repeat(60), source: "cli", fetchImpl: async () => textResponse(201, "<html>login</html>") },
		);
		if (peerGarbled.ok !== false || peerGarbled.reason !== "hub_unreachable" || peerGarbled.retryable !== true) {
			fail("peer 成功非 JSON 应 hub_unreachable 可重试");
		}

	} catch (error) {
		fail(`行为断言抛出: ${short(error)}`);
	}

	if (problems.length === 0) {
		ok(id, "hubFetchJson/hubErrorOf/HUB_PATHS + 当前 hub 窄令牌主路径（零 /v1/handoff）+ handoff（无超时/401/非 JSON）+ 旧 hub 回退（掉 from 重试/超时信号/401）全过");
	} else {
		bad(id, problems.slice(0, 4).join(" | "));
	}
}

/**
 * C35：lease 的 hub 端点解析纳入契约对拍 —— `pi-auto-lease/src/lease.ts#resolveLeaseEndpoint`。
 *
 * lease 的 env 口径：`PI_HUB=1` + `PI_HUB_URL` + `PI_HUB_TOKEN` 三件套齐全且 URL 是 http(s) 才成立；
 * URL 去首尾空白与尾斜杠、token 去首尾空白。与 C33 的两个 resolver 在「显式 PI_HUB_URL + PI_HUB_TOKEN」
 * 的 env 下对拍（同一 URL 归一 + 同一令牌），其余分支用阴性控制钉住（缺一 / 非 1 / 非 http(s) / 坏 URL）。
 */
async function checkLeaseEndpoint() {
	const id = "C35 lease hub 端点解析 env 口径（与 C33 resolver 对拍 + 阴性控制）";
	let lease;
	let handoffHub;
	let peerHub;
	try {
		[lease, handoffHub, peerHub] = await Promise.all([
			importTs("pi-auto-lease/src/lease.ts"),
			importTs("pi-agent-handoff/src/providers/hub.ts"),
			importTs("pi-peer-agent/src/transports/hub.mjs"),
		]);
	} catch (error) {
		bad(id, `import 失败: ${short(error)}`);
		return;
	}
	const problems = [];
	if (typeof lease?.resolveLeaseEndpoint !== "function") problems.push("pi-auto-lease/src/lease.ts 未导出 resolveLeaseEndpoint");
	if (typeof handoffHub?.resolveHubEndpoint !== "function") problems.push("handoff hub.ts 未导出 resolveHubEndpoint");
	if (typeof peerHub?.resolveHubEndpoint !== "function") problems.push("peer-agent hub.mjs 未导出 resolveHubEndpoint");
	if (problems.length > 0) {
		bad(id, problems.join(" | "));
		return;
	}

	const key = (value) =>
		value === undefined ? "undefined" : JSON.stringify({ url: value.url, token: value.token });
	const cases = [
		[
			"三件套齐全 ⇒ 端点",
			{ PI_HUB: "1", PI_HUB_URL: "http://127.0.0.1:6768", PI_HUB_TOKEN: "t" },
			{ url: "http://127.0.0.1:6768", token: "t" },
		],
		[
			"URL 尾斜杠/空白 + token 空白归一",
			{ PI_HUB: "1", PI_HUB_URL: "  http://127.0.0.1:6768///  ", PI_HUB_TOKEN: " tok " },
			{ url: "http://127.0.0.1:6768", token: "tok" },
		],
		[
			"https 放行",
			{ PI_HUB: "1", PI_HUB_URL: "https://hub.local/", PI_HUB_TOKEN: "t" },
			{ url: "https://hub.local", token: "t" },
		],
		["缺 PI_HUB", { PI_HUB_URL: "http://127.0.0.1:6768", PI_HUB_TOKEN: "t" }, undefined],
		["PI_HUB 非 1", { PI_HUB: "0", PI_HUB_URL: "http://127.0.0.1:6768", PI_HUB_TOKEN: "t" }, undefined],
		["缺 PI_HUB_URL", { PI_HUB: "1", PI_HUB_TOKEN: "t" }, undefined],
		["缺 PI_HUB_TOKEN", { PI_HUB: "1", PI_HUB_URL: "http://127.0.0.1:6768" }, undefined],
		["空白 token", { PI_HUB: "1", PI_HUB_URL: "http://127.0.0.1:6768", PI_HUB_TOKEN: "   " }, undefined],
		["非 http(s)", { PI_HUB: "1", PI_HUB_URL: "file:///tmp/x", PI_HUB_TOKEN: "t" }, undefined],
		["坏 URL", { PI_HUB: "1", PI_HUB_URL: "not a url", PI_HUB_TOKEN: "t" }, undefined],
	];
	for (const [label, env, want] of cases) {
		const got = lease.resolveLeaseEndpoint(env);
		if (key(got) !== key(want)) problems.push(`${label}: lease=${key(got)} want=${key(want)}`);
	}

	// 与 C33 resolver 对拍：只给「显式 http(s) URL + token」的 env（C33 无 PI_HUB 门，可回退 listen.json/回环），
	// 配置目录指向空临时目录，避免本机 listen.json/token 干扰。
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-lease-endpoint-"));
	try {
		for (const [label, url, token] of [
			["回环", "http://127.0.0.1:6768", "narrow-tok"],
			["尾斜杠 + 空白", "http://hub.example.test:8080///", " tok "],
			["https", "https://hub.local/", "t2"],
		]) {
			const env = { PI_HUB_CONFIG_DIR: dir, PI_HUB_URL: url, PI_HUB_TOKEN: token };
			const leaseGot = lease.resolveLeaseEndpoint({ PI_HUB: "1", ...env });
			const handoffGot = handoffHub.resolveHubEndpoint(env);
			const peerGot = peerHub.resolveHubEndpoint(env);
			if (!leaseGot) {
				problems.push(`${label}: lease 未解析出端点`);
				continue;
			}
			if (handoffGot?.url !== leaseGot.url) problems.push(`${label}: url lease=${leaseGot.url} handoff=${handoffGot?.url}`);
			if (peerGot?.url !== leaseGot.url) problems.push(`${label}: url lease=${leaseGot.url} peer=${peerGot?.url}`);
			if (handoffGot?.token !== leaseGot.token) problems.push(`${label}: token lease=${leaseGot.token} handoff=${handoffGot?.token}`);
			if (peerGot?.token !== leaseGot.token) problems.push(`${label}: token lease=${leaseGot.token} peer=${peerGot?.token}`);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}

	if (problems.length === 0) ok(id, `${cases.length} 组 env 口径 + 3 组与 handoff/peer-agent resolver 对拍一致`);
	else bad(id, problems.slice(0, 4).join(" | "));
}


/**
 * C38：hub 侧安装面只消费插件契约，不能因宿主 peer 自动装出整套 pi-coding-agent / LLM SDK。
 * 判据（C：契约包同包 peer optional + 契约入口纯 Node）：
 *   1) hub 依赖闭包内每个 workspace 包，凡声明宿主 peer（@earendil-works/* / @mariozechner/* / typebox）
 *      都必须 peerDependenciesMeta[pkg].optional === true；
 *   2) pi-mailbox/contract、pi-session-integrity/core 及它们的本地/仓内库
 *      传递 import 闭包，不得 import 任何宿主包（只允许 node:* 与闭包内 workspace 包）。
 */
async function checkHubPluginPeerOptional() {
	const id = "C38 hub 插件闭包 host peer 全 optional + 契约入口纯 Node";
	const CLOSURE = {
		"pi-mailbox": "pi-mailbox",
		"pi-session-integrity": "pi-session-integrity",
		"pi-auto-unattended": "pi-auto-unified/pi-auto",
		"pi-auto-boot": "pi-auto-unified/pi-auto-boot",
		"pi-auto-lease": "pi-auto-unified/pi-auto-lease",
		"pi-auto-core": "pi-auto-unified/pi-auto-core",
		"pi-session-registry": "pi-session-registry",
		"pi-presence-contract": "pi-presence-contract",
		"pi-session-jsonl": "pi-session-jsonl",
		"pi-session-inject": "pi-session-inject",
		"pi-plugin-kit": "pi-plugin-kit",
	};
	const problems = [];
	const hostLike = (name) =>
		name.startsWith("@earendil-works/") || name.startsWith("@mariozechner/") || name === "typebox";
	const manifests = new Map();
	for (const [name, dir] of Object.entries(CLOSURE)) {
		let manifest;
		try {
			manifest = JSON.parse(fs.readFileSync(path.join(ROOT, dir, "package.json"), "utf8"));
		} catch (error) {
			problems.push(`${name}: 读不到 package.json（${short(error)}）`);
			continue;
		}
		manifests.set(name, { dir: path.join(ROOT, dir), manifest });
		for (const peer of Object.keys(manifest.peerDependencies ?? {})) {
			if (!hostLike(peer)) continue;
			const optional = manifest.peerDependenciesMeta?.[peer]?.optional === true;
			if (!optional) problems.push(`${name}: 宿主 peer ${peer} 未标 optional（会触发 npm 自动安装 pi/LLM SDK）`);
		}
	}
	const contracts = [
		["pi-mailbox", "./contract"],
		["pi-session-integrity", "./core"],
	];
	for (const [name, subpath] of contracts) {
		const info = manifests.get(name);
		if (!info) continue;
		if (!info.manifest.exports?.[subpath]) {
			problems.push(`${name}: 缺纯 Node 契约出口 ${subpath}`);
			continue;
		}
	}
	const importRe = /(?:^|[\s;])(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gm;
	const seen = new Set();
	const visitFile = (file, from) => {
		const abs = path.resolve(file);
		if (seen.has(abs)) return;
		seen.add(abs);
		let source;
		try {
			source = fs.readFileSync(abs, "utf8");
		} catch (error) {
			problems.push(`${from}: import 目标不可读 ${path.relative(ROOT, abs)}（${short(error)}）`);
			return;
		}
		for (const match of source.matchAll(importRe)) {
			const spec = match[1];
			if (spec.startsWith("node:") || spec.startsWith("./") || spec.startsWith("../")) {
				if (spec.startsWith("node:")) continue;
				let target = path.resolve(path.dirname(abs), spec);
				const candidates = [target, `${target}.mjs`, `${target}.js`, path.join(target, "index.mjs")];
				target = candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
				if (!target) {
					problems.push(`${path.relative(ROOT, abs)}: 相对 import ${spec} 解析不到文件`);
					continue;
				}
				visitFile(target, path.relative(ROOT, abs));
				continue;
			}
			const [pkg, ...rest] = spec.split("/");
			const head = spec.startsWith("@") ? [pkg, rest.shift()].join("/") : pkg;
			if (hostLike(head)) {
				problems.push(`${path.relative(ROOT, abs)}: 契约入口传递 import 了宿主包 ${spec}`);
				continue;
			}
			const targetInfo = manifests.get(head);
			if (!targetInfo) {
				problems.push(`${path.relative(ROOT, abs)}: 契约入口传递 import 了闭包外包 ${spec}`);
				continue;
			}
			const sub = rest.length ? `./${rest.join("/")}` : ".";
			const exp = targetInfo.manifest.exports?.[sub];
			const rel = typeof exp === "string" ? exp : exp?.import ?? exp?.default;
			if (!rel) {
				problems.push(`${path.relative(ROOT, abs)}: ${spec} 在 ${head} 的 exports 里没有字符串入口`);
				continue;
			}
			visitFile(path.join(targetInfo.dir, rel), path.relative(ROOT, abs));
		}
	};
	for (const [name, subpath] of contracts) {
		const info = manifests.get(name);
		if (!info) continue;
		const rel = info.manifest.exports?.[subpath];
		if (typeof rel !== "string") continue;
		visitFile(path.join(info.dir, rel), `${name} ${subpath}`);
	}
	if (problems.length === 0) ok(id, `${Object.keys(CLOSURE).length} 个闭包包 host peer 全 optional；契约入口 ${contracts.length} 个、${seen.size} 个 .mjs 传递 import 零宿主依赖`);
	else bad(id, problems.slice(0, 4).join(" | "));
}

/**
 * C39：通知/投递出口必须经 `pi-notify-core` 单一面（消费包不手拼 mailbox-send 参数、不自己调 CLI）。
 * 判据：
 *   1) `pi-notify-core/package.json`：name=pi-notify-core，exports["."]="./index.mjs"；
 *   2) `pi-peer-agent` / `pi-taskboard` 的 dependencies 都声明 pi-notify-core；
 *   3) 三个出口文件（`pi-peer-agent/src/completion.mjs`、`pi-peer-agent/src/state.mjs` 复用投递、
 *      `pi-taskboard/src/mailbox.mjs`）剥离行注释（//）与块注释后：必须 import pi-notify-core 且以调用形
 *      调用 `dispatchCompletionNotification(`（复用投递为 `dispatchMailboxNotification(`），不得出现 spawnSync/execFileSync/execFile（允许 `spawn`：peer
 *      completion 需要 detached spawn watcher），不得出现任意 `--xxx` 选项字面量（覆盖全部 mailbox-send
 *      选项）。（允许保留 `mailbox-send` 作为默认 bin 名回退字面量；禁令锁的是手拼参数/直调 CLI，不是工具名。）
 *   4) 不再有复用投递豁免：`pi-peer-agent/src/state.mjs#deliverViaMailboxSend` 已改走
 *      `buildReuseDeliveryEvent` → `planReuseDelivery` → `dispatchMailboxNotification`（保留 --id 幂等、
 *      无 --queue-if-offline、失败词表 mailbox_missing/mailbox_failed/timeout），新增直接调用同样不合规。
 */
function checkNotifyCoreSingleExit() {
	const id = "C39 通知出口统一经 pi-notify-core（参数拼装与投递单一面）";
	const problems = [];
	const readManifest = (name) => {
		try {
			return JSON.parse(fs.readFileSync(path.join(ROOT, name, "package.json"), "utf8"));
		} catch (error) {
			problems.push(`${name}/package.json: 读不到（${short(error)}）`);
			return null;
		}
	};
	const core = readManifest("pi-notify-core");
	if (core) {
		if (core.name !== "pi-notify-core") problems.push(`pi-notify-core: package.json name=${core.name}`);
		if (core.exports?.["."] !== "./index.mjs") {
			problems.push(`pi-notify-core: exports["."]=${JSON.stringify(core.exports?.["."])}（应为 "./index.mjs"）`);
		}
	}
	for (const name of ["pi-peer-agent", "pi-taskboard"]) {
		const manifest = readManifest(name);
		if (manifest && !Object.hasOwn(manifest.dependencies ?? {}, "pi-notify-core")) {
			problems.push(`${name}: dependencies 缺 pi-notify-core`);
		}
	}
	// 边界：本剥离器不识别正则字面量态（`/.../` 里的 `//`/`/*` 可能被误当注释）；当前两个出口文件无此类正则，
	// 若将来引入含注释记号的正则需先扩展本函数。
	const stripComments = (source) => {
		let out = "";
		let i = 0;
		let quote = null;
		while (i < source.length) {
			const ch = source[i];
			const next = source[i + 1];
			if (quote) {
				out += ch;
				if (ch === "\\") {
					if (next !== undefined) out += next;
					i += 2;
					continue;
				}
				if (ch === quote) quote = null;
				i += 1;
				continue;
			}
			if (ch === '"' || ch === "'" || ch === "`") {
				quote = ch;
				out += ch;
				i += 1;
				continue;
			}
			if (ch === "/" && next === "/") {
				while (i < source.length && source[i] !== "\n") i += 1;
				continue;
			}
			if (ch === "/" && next === "*") {
				i += 2;
				while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
				i += 2;
				out += " ";
				continue;
			}
			out += ch;
			i += 1;
		}
		return out;
	};
	const exits = [
		"pi-peer-agent/src/completion.mjs",
		"pi-peer-agent/src/state.mjs",
		"pi-taskboard/src/mailbox.mjs",
	];
	const optionLiteralRe = /["'`]--[a-z0-9-]+["'`]/g;
	for (const rel of exits) {
		let source;
		try {
			source = fs.readFileSync(path.join(ROOT, rel), "utf8");
		} catch (error) {
			problems.push(`${rel}: 读不到（${short(error)}）`);
			continue;
		}
		const code = stripComments(source);
		if (!/\bfrom\s+["']pi-notify-core["']/.test(code)) problems.push(`${rel}: 未 import pi-notify-core`);
		const expected = rel === "pi-peer-agent/src/state.mjs" ? "dispatchMailboxNotification" : "dispatchCompletionNotification";
		if (!new RegExp(`\\b${expected}\\s*\\(`).test(code)) {
			problems.push(`${rel}: 未以调用形调用 ${expected}(`);
		}
		if (/\b(?:spawnSync|execFileSync|execFile)\b/.test(code)) {
			problems.push(`${rel}: 自己调 CLI（spawnSync/execFileSync/execFile）`);
		}
		const optionLiterals = [...new Set([...code.matchAll(optionLiteralRe)].map((m) => m[0]))];
		if (optionLiterals.length > 0) problems.push(`${rel}: 手拼 mailbox-send flag 字面量 ${optionLiterals.join(", ")}`);
	}
	if (problems.length === 0) {
		ok(id, `pi-notify-core 入口/依赖一致；${exits.length} 个通知/投递出口经统一完成回调或复用投递，无 CLI 直调/flag 字面量（复用投递豁免已移除）`);
	} else {
		bad(id, problems.slice(0, 4).join(" | "));
	}
}

/**
 * C40：会话 JSONL 只读解析层单点 —— 零 pi 依赖库 `pi-session-jsonl` + 仓内消费方迁移。
 * 判据：
 *   1) `pi-session-jsonl/package.json`：name=pi-session-jsonl，exports["."]="./index.mjs"，
 *      无 dependencies（零 runtime 依赖），不依赖 `pi-plugin-kit` / `@earendil-works/*`；
 *   2) `index.mjs` 只 import `node:*`（无相对/外部包 import）；
 *   3) 导出面齐全且 `SESSION_JSONL_API_VERSION === 1`；
 *   4) 只读：剥离注释后的 `index.mjs` 不出现写盘/压缩写/修复/owner/claim/锁/脱敏/汇报选择符号，
 *      导出名也不含这些业务词；
 *   5) 消费方：`pi-last-report` 与 `pi-session-integrity` 的 dependencies 声明并 import `pi-session-jsonl`；
 *      last-report 不再本地定义通用 JSONL 原语（转出库导出）；integrity 的 inspect.mjs/salvage.mjs/paths.mjs
 *      走库（`salvageLine` 只转出、不本地定义）。
 */
async function checkSessionJsonlSingle() {
	const id = "C40 会话 JSONL 只读解析层单点（pi-session-jsonl 零依赖/只读/消费方）";
	const problems = [];
	const pkgDir = "pi-session-jsonl";
	const manifest = json(`${pkgDir}/package.json`);
	const requiredExports = [
		"SESSION_JSONL_API_VERSION",
		"SESSION_FILE_RE",
		"MAX_SESSION_HEADER_SCAN_BYTES",
		"DEFAULT_TAIL_WINDOW_BYTES",
		"parseEntries",
		"salvageLine",
		"textOfContent",
		"extractMessageText",
		"truncateUtf8",
		"readRange",
		"lastNewlineOffset",
		"readSessionEntries",
		"discoverHeader",
		"scanTopLevelKeys",
		"rawJsonValueToString",
		"analyzeHeaderFileBasic",
		"scanTailLines",
		"inspectSessionFile",
		"readTailText",
		"activeBranchEntries",
		"compactionAfter",
		"sessionTailSignals",
		"reduceSessionSummary",
		"listSessionFiles",
		"sessionIdFromFile",
		"sessionBucketName",
		"sessionsRoot",
	];
	if (!manifest) {
		bad(id, `${pkgDir}/package.json 读不到`);
		return;
	}
	if (manifest.name !== "pi-session-jsonl") problems.push(`name=${manifest.name}`);
	if (manifest.exports?.["."] !== "./index.mjs") {
		problems.push(`exports["."]=${JSON.stringify(manifest.exports?.["."])}（应为 "./index.mjs"）`);
	}
	const deps = { ...(manifest.dependencies ?? {}), ...(manifest.peerDependencies ?? {}), ...(manifest.optionalDependencies ?? {}) };
	for (const dep of Object.keys(deps)) problems.push(`运行时/宿主依赖不得声明: ${dep}`);
	for (const file of ["index.mjs", "index.d.mts"]) {
		if (!Array.isArray(manifest.files) || !manifest.files.includes(file)) problems.push(`files 缺 ${file}`);
	}

	const source = read(`${pkgDir}/index.mjs`);
	if (source === undefined) {
		bad(id, `${pkgDir}/index.mjs 不存在`);
		return;
	}
	const stripComments = (text) => {
		let out = "";
		let i = 0;
		let quote = null;
		while (i < text.length) {
			const ch = text[i];
			const next = text[i + 1];
			if (quote) {
				out += ch;
				if (ch === "\\") {
					if (next !== undefined) out += next;
					i += 2;
					continue;
				}
				if (ch === quote) quote = null;
				i += 1;
				continue;
			}
			if (ch === '"' || ch === "'" || ch === "`") {
				quote = ch;
				out += ch;
				i += 1;
				continue;
			}
			if (ch === "/" && next === "/") {
				while (i < text.length && text[i] !== "\n") i += 1;
				continue;
			}
			if (ch === "/" && next === "*") {
				i += 2;
				while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
				i += 2;
				out += " ";
				continue;
			}
			out += ch;
			i += 1;
		}
		return out;
	};
	const importRe = /(?:^|[\s;])(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gm;
	for (const match of source.matchAll(importRe)) {
		if (!match[1].startsWith("node:")) problems.push(`index.mjs import 非 node: 模块: ${match[1]}`);
	}
	const code = stripComments(source);
	const forbiddenSymbols = [
		"writeFileSync",
		"writeFile",
		"appendFileSync",
		"appendFile",
		"truncateSync",
		"rmSync",
		"unlinkSync",
		"mkdirSync",
		"renameSync",
		"copyFileSync",
		"chmodSync",
		"gzipSync",
		"createWriteStream",
		"writeSync",
		"repairTail",
		"checkpointConflict",
		"listConflicts",
		"cleanConflicts",
		"rewriteHeaderLine",
		"hashRewrittenFile",
		"analyzeHeaderFileWithHashes",
		"tryClaimOwner",
		"writeClaim",
		"electOwner",
		"detectConflicts",
		"selectLastReport",
		"makeWarnings",
		"resolveSession",
		"isDeniedPath",
	];
	for (const symbol of forbiddenSymbols) {
		if (new RegExp(`\\b${symbol}\\b`).test(code)) problems.push(`index.mjs 含禁止符号 ${symbol}`);
	}

	let mod;
	try {
		mod = await importTs(`${pkgDir}/index.mjs`);
	} catch (error) {
		problems.push(`import index.mjs 失败: ${short(error)}`);
	}
	if (mod) {
		const missingExports = requiredExports.filter((name) => !(name in mod));
		if (missingExports.length > 0) problems.push(`导出缺: ${missingExports.join(",")}`);
		if (mod.SESSION_JSONL_API_VERSION !== 1) {
			problems.push(`SESSION_JSONL_API_VERSION=${mod.SESSION_JSONL_API_VERSION}（应为 1）`);
		}
		const forbiddenExportRe = /(repair|write|claim|owner|lock|redact|selectLastReport|resolveSession|guard|conflict)/i;
		const badExports = Object.keys(mod).filter((name) => forbiddenExportRe.test(name));
		if (badExports.length > 0) problems.push(`导出面含写/安全/业务策略词: ${badExports.join(",")}`);
	}

	const consumerDirs = ["pi-last-report", "pi-session-integrity"];
	for (const dir of consumerDirs) {
		const cmanifest = json(`${dir}/package.json`);
		if (!cmanifest || !Object.hasOwn(cmanifest.dependencies ?? {}, "pi-session-jsonl")) {
			problems.push(`${dir}: dependencies 缺 pi-session-jsonl`);
		}
	}
	const lastReportSrc = read("pi-last-report/src/last-report.mjs");
	if (lastReportSrc === undefined) problems.push("pi-last-report/src/last-report.mjs 不存在");
	else {
		const lcode = stripComments(lastReportSrc);
		if (!/\bfrom\s+["']pi-session-jsonl["']/.test(lcode)) problems.push("last-report 未 import pi-session-jsonl");
		const localRe = /\bfunction\s+(?:parseEntries|activeBranchEntries|sessionTailSignals|compactionAfter|truncateUtf8|readSessionEntries|sessionIdFromFile|sessionBucketName|listSessionFiles)\b/;
		if (localRe.test(lcode)) problems.push("last-report 仍本地定义通用 JSONL 原语");
	}
	const inspectSrc = read("pi-session-integrity/src/inspect.mjs");
	if (inspectSrc === undefined) problems.push("pi-session-integrity/src/inspect.mjs 不存在");
	else {
		const icode = stripComments(inspectSrc);
		if (!/\bfrom\s+["']pi-session-jsonl["']/.test(icode)) problems.push("integrity inspect.mjs 未 import pi-session-jsonl");
		if (!/\binspectSessionFile\s*\(/.test(icode)) problems.push("integrity inspect.mjs 未调用 inspectSessionFile(");
	}
	const salvageSrc = read("pi-session-integrity/src/salvage.mjs");
	if (salvageSrc === undefined) problems.push("pi-session-integrity/src/salvage.mjs 不存在");
	else {
		const scode = stripComments(salvageSrc);
		if (!/\bfrom\s+["']pi-session-jsonl["']/.test(scode)) problems.push("integrity salvage.mjs 未转出 pi-session-jsonl 的 salvageLine");
		if (/\bfunction\s+salvageLine\b/.test(scode)) problems.push("integrity salvage.mjs 仍本地定义 salvageLine");
	}
	const pathsSrc = read("pi-session-integrity/src/paths.mjs");
	if (pathsSrc === undefined) problems.push("pi-session-integrity/src/paths.mjs 不存在");
	else if (!/\bfrom\s+["']pi-session-jsonl["']/.test(stripComments(pathsSrc))) {
		problems.push("integrity paths.mjs 未转出 pi-session-jsonl 的读文件小工具");
	}

	if (problems.length === 0) {
		ok(
			id,
			`${requiredExports.length} 个导出齐全（API v1）；无 runtime/宿主依赖；index.mjs 仅 node:* 且无写/安全/策略符号；last-report 与 integrity 只读路径已消费`,
		);
	} else {
		bad(id, problems.slice(0, 4).join(" | "));
	}
}

/**
 * C41：会话认领任务只读契约（2026-12-30）。
 * 判据：
 *   1) 三个纯 Node 出口存在且清单导出到 .mjs：`pi-mailbox/tasks`、`pi-agent-handoff/contract`、
 *      `pi-taskboard/contract`；契约实现文件不静态 import 宿主包（`@earendil-works/*` / typebox）；
 *   2) 只有 taskboard 当前有效认领才是 claimedTask；到期、错归属、读取失败返回 null，
 *      不回退到独立展示的 handoffContext（交接历史）；
 *   3) --avoid-claimed 拒投已认领会话（exit 3 [all-claimed]），仅有历史或关闭任务读取时正常投递。
 */
async function checkClaimedTaskContracts() {
	const id = "C41 会话认领任务只读契约（taskboard 当前认领、handoff 历史上下文与 --avoid-claimed 路由）";
	const problems = [];
	const fail = (msg) => problems.push(msg);
	const manifests = {
		mailbox: json("pi-mailbox/package.json"),
		handoff: json("pi-agent-handoff/package.json"),
		taskboard: json("pi-taskboard/package.json"),
	};
	const exportChecks = [
		["mailbox", "./tasks", "./src/claimed-task.mjs"],
		["handoff", "./contract", "./src/contract.mjs"],
		["taskboard", "./contract", "./src/contract.mjs"],
	];
	for (const [name, sub, want] of exportChecks) {
		const got = manifests[name]?.exports?.[sub];
		if (got !== want) fail(`${name} exports[${sub}]=${JSON.stringify(got)}（应为 ${want}）`);
	}
	for (const rel of ["pi-mailbox/src/claimed-task.mjs", "pi-agent-handoff/src/contract.mjs", "pi-taskboard/src/contract.mjs"]) {
		const src = read(rel);
		if (src === undefined) {
			fail(`${rel} 不存在`);
			continue;
		}
		if (/@earendil-works\//.test(src) || /["']typebox["']/.test(src)) fail(`${rel} 静态引用宿主包（应为纯 Node 契约）`);
	}
	const optionalPeers = ["pi-agent-handoff", "pi-taskboard"];
	for (const name of optionalPeers) {
		if (!(name in (manifests.mailbox?.peerDependencies ?? {}))) fail(`pi-mailbox peerDependencies 未声明可选 ${name}`);
		if (manifests.mailbox?.peerDependenciesMeta?.[name]?.optional !== true) fail(`pi-mailbox peer ${name} 未标 optional`);
	}

	let tasksModule;
	let handoffContract;
	let taskboardContract;
	try {
		[tasksModule, handoffContract, taskboardContract] = await Promise.all([
			importTs("pi-mailbox/src/claimed-task.mjs"),
			importTs("pi-agent-handoff/src/contract.mjs"),
			importTs("pi-taskboard/src/contract.mjs"),
		]);
	} catch (error) {
		bad(id, `契约模块 import 失败: ${short(error)}`);
		return;
	}
	for (const [label, mod, key, version, functions] of [
		["pi-mailbox/tasks", tasksModule, "CLAIMED_TASK_API_VERSION", 2,
			["readClaimedTask", "readHandoffContext", "annotateClaimedTasks"]],
		["pi-agent-handoff/contract", handoffContract, "HANDOFF_CONTRACT_API_VERSION", 1,
			["readHandoffClaim", "readHandoffContext", "readHandoffContexts", "handoffStateRoot"]],
		["pi-taskboard/contract", taskboardContract, "TASKBOARD_CONTRACT_API_VERSION", 2,
			["readTaskboardClaim", "taskboardStateRoot"]],
	]) {
		if (mod[key] !== version) fail(`${key}=${JSON.stringify(mod[key])}（应为 ${version}）`);
		for (const name of functions) {
			if (typeof mod[name] !== "function") fail(`${label} 未导出函数 ${name}`);
		}
	}
	if (problems.length) {
		bad(id, problems.slice(0, 4).join(" | "));
		return;
	}

	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-claimed-task-"));
	try {
		const repo = path.join(tmp, "repo");
		const agent = path.join(tmp, "agent");
		const tbState = path.join(tmp, "tb");
		const mailboxRoot = path.join(tmp, "mailbox");
		for (const dir of [repo, agent, tbState, mailboxRoot]) fs.mkdirSync(dir, { recursive: true });
		const env = {
			...process.env,
			PI_CODING_AGENT_DIR: agent,
			PI_TASKBOARD_STATE: tbState,
			PI_MAILBOX_DIR: mailboxRoot,
			PI_TASKBOARD_MAX_PARALLEL: "10",
		};
		delete env.PI_SESSION_ID;
		delete env.PI_MAILBOX_CLAIMED_TASKS;

		// handoff 来源：审计 dispatch(toSessionId) + brief 文件
		const handoffState = path.join(agent, "state", "agent-handoff");
		const briefs = path.join(handoffState, "briefs");
		fs.mkdirSync(briefs, { recursive: true });
		const briefFile = path.join(briefs, "contract.md");
		fs.writeFileSync(briefFile, "交接简报标题\n细节\n");
		fs.appendFileSync(
			path.join(handoffState, "audit.log"),
			`${JSON.stringify({ ts: new Date().toISOString(), event: "dispatch", via: "tool", sessionId: "old", toSessionId: "sid-handoff", briefFile })}\n`,
		);

		// taskboard 来源：真 CLI create + claim
		const tbBin = path.join(ROOT, "pi-taskboard/bin/taskboard.mjs");
		const runTb = (args) => {
			const res = spawnSync(process.execPath, [tbBin, ...args], { env, encoding: "utf8" });
			if (res.status !== 0) throw new Error(`taskboard ${args[0]} 失败: ${res.stderr || res.stdout}`);
			const lines = res.stdout.trim().split("\n").filter(Boolean);
			return JSON.parse(lines[lines.length - 1]);
		};
		const created = runTb(["create", "契约任务标题", "--cwd", repo, "--acceptance", "ok", "--json"]);
		const taskId = created.task.id;
		runTb(["claim", taskId, "--cwd", repo, "--session-id", "sid-taskboard", "--json"]);

		const owner = { sessionId: "sid-taskboard", cwd: repo };
		const now = Date.now();
		const tbClaim = await tasksModule.readClaimedTask(owner, { env, now });
		const expiry = Date.parse(tbClaim?.expiresAt);
		if (
			tbClaim?.source !== "taskboard" || tbClaim.taskId !== taskId || tbClaim.title !== "契约任务标题" || tbClaim.state !== "doing" ||
			tbClaim.valid !== true || tbClaim.status !== "active" || tbClaim.matchedBy !== "sessionId" ||
			tbClaim.observedAt !== new Date(now).toISOString() || !(expiry > now)
		) {
			fail(`taskboard 有效认领漂移: ${JSON.stringify(tbClaim)}`);
		} else if (await tasksModule.readClaimedTask(owner, { env, now: expiry }) !== null) {
			fail("到达 expiresAt 的租约不应再算当前认领");
		}
		const history = { sessionId: "sid-handoff", cwd: repo };
		const context = await tasksModule.readHandoffContext(history, { env });
		if (
			context?.source !== "handoff" || context.title !== "交接简报标题" || context.kind !== "handoff-history" ||
			context.historical !== true || context.active !== false || context.activeClaim !== false || context.claimStatus !== "historical"
		) {
			fail(`handoff 历史上下文漂移: ${JSON.stringify(context)}`);
		}
		if (await tasksModule.readClaimedTask(history, { env }) !== null) fail("交接历史不得成为当前认领");
		const absent = await tasksModule.readClaimedTask({ sessionId: "sid-nobody", cwd: repo }, { env });
		if (absent !== null) fail(`无归属应 fail-open null，实际 ${JSON.stringify(absent)}`);
		const unavailable = () => { throw new Error("missing"); };
		const [historyOnly] = await tasksModule.annotateClaimedTasks([history], {
			env, loaders: { taskboard: unavailable, handoff: handoffContract.readHandoffContext },
		});
		if (historyOnly.claimedTask !== null || historyOnly.handoffContext?.title !== "交接简报标题") {
			fail("taskboard 读取失败应保留交接历史，但不得回退为认领");
		}
		const [allFailed] = await tasksModule.annotateClaimedTasks([history], {
			env, loaders: { taskboard: unavailable, handoff: unavailable },
		});
		if (allFailed.claimedTask !== null || allFailed.handoffContext !== null) fail("两来源读取失败应各自 fail-open null");

		// 仅切换隔离名册里的会话，同一活 pid（本进程）复用同一个临时 inbox。
		const presenceDir = path.join(mailboxRoot, "presence");
		fs.mkdirSync(presenceDir, { recursive: true });
		const writePresence = (entry) => fs.writeFileSync(
			path.join(presenceDir, `${process.pid}.json`),
			JSON.stringify({ ...entry, pid: process.pid, heartbeatAt: new Date().toISOString(), boot: false, busy: false, mode: "tui" }),
		);
		writePresence(owner);
		const mbBin = path.join(ROOT, "pi-mailbox/bin/mailbox-send");
		const send = (text, sendEnv = env) => spawnSync(process.execPath, [mbBin, "-C", repo, "--avoid-claimed", text], {
			env: sendEnv, encoding: "utf8",
		});
		const blocked = send("不应插入已认领会话");
		if (blocked.status !== 3 || !/\[all-claimed\]/.test(blocked.stderr)) {
			fail(`--avoid-claimed 正例应 exit 3 [all-claimed]，实际 ${blocked.status} ${blocked.stderr.slice(0, 100)}`);
		}
		const inboxDir = path.join(mailboxRoot, "inbox", String(process.pid));
		const inboxCount = () => (fs.existsSync(inboxDir) ? fs.readdirSync(inboxDir).filter((n) => n.endsWith(".json")).length : 0);
		if (inboxCount() !== 0) fail("--avoid-claimed 拒绝路径不得写 inbox");
		const fallbackMode = send("kill switch 回退旧模式", { ...env, PI_MAILBOX_CLAIMED_TASKS: "0" });
		if (fallbackMode.status !== 0 || inboxCount() !== 1) {
			fail(`PI_MAILBOX_CLAIMED_TASKS=0 应回退旧投递（exit 0 且 1 件），实际 ${fallbackMode.status} inbox=${inboxCount()} ${fallbackMode.stderr.slice(0, 100)}`);
		}
		writePresence(history);
		const delivered = send("仅有交接历史");
		if (delivered.status !== 0 || inboxCount() !== 2) {
			fail(`--avoid-claimed 不应排除仅有交接历史的会话，实际 ${delivered.status} inbox=${inboxCount()} ${delivered.stderr.slice(0, 100)}`);
		}
	} catch (error) {
		fail(`行为断言抛出: ${short(error)}`);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}

	if (problems.length === 0) {
		ok(id, "三出口纯 Node；租约到期、错归属、读失败均无认领；--avoid-claimed 拒投有效认领，交接历史或关闭读取时正常投递");
	} else {
		bad(id, problems.slice(0, 4).join(" | "));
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
	["C18", checkMcpProtocolVersions],
	["C19", checkSystemdUnitRendering],
	["C20", checkPresenceRequired],
	["C21", checkCoreExportSnapshot],
	["C22", checkMcpErrorCodes],
	["C23", checkAutoStateSchema],
	["C24", checkMergeBatchSingle],
	["C25", checkRegistryNpmVersions],
	["C26", checkCiMatrixWorkspaces],
	["C27", checkPresenceListSame],
	["C28", checkPresenceEntryUnique],
	["C29", checkNextMarkerShape],
	["C32", checkNoWildcardExports],
	["C33", checkHubEndpointResolvers],
	["C34", checkHubHttpTransport],
	["C35", checkLeaseEndpoint],
	["C38", checkHubPluginPeerOptional],
	["C39", checkNotifyCoreSingleExit],
	["C40", checkSessionJsonlSingle],
	["C41", checkClaimedTaskContracts],
];
for (const [id, check] of checks) {
	try {
		await check();
	} catch (error) {
		bad(`${id}-crashed`, short(error));
	}
}
console.log(`SUMMARY pass=${pass} fail=${fail} skip=${skipped}`);
if (fail > 0) process.exit(1);
if (skipped > 0) process.exit(77);
process.exit(0);
