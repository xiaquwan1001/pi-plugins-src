#!/usr/bin/env node
/**
 * 边界不变量机检（G1/G2/G3/G4/G5）—— `tools/verify.sh` 唯一入口调用的五条腿。
 *
 * 为什么单独一个脚本而不是写进 verify.sh：verify.sh 只做顺序/超时/三态收口（见它自己的头注释），
 * 判据要能被单跑（阴性控制、临时目录对拍），所以判据放这里，入口仍只有 verify.sh。
 *
 *   node tools/boundary-gates.mjs g1 [--root <dir>]   # 工具名唯一（registerTool 的 name: 不得重名）
 *   node tools/boundary-gates.mjs g2                  # 状态根唯一写方（白名单 + grep）
 *   node tools/boundary-gates.mjs g3 [--from-log <f>] # skip 上限 ↔ 实测（棘轮，容忍环境相关用例）
 *   node tools/boundary-gates.mjs g4 [--root <dir>]   # settle 派发者 ↔ docs/ownership.md 的表（双向差集）
 *   node tools/boundary-gates.mjs g5 [--root <dir>]   # 能力单一实现棘轮（CAPABILITIES 白名单外第二份实现即红）
 *
 * 退出码与 scripts/gate-lib.sh 同口径：0 全过 / 1 有 FAIL / 77 只有诚实 SKIP。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CODE_EXT = /\.(ts|mts|cts|tsx|mjs|cjs|js)$/;
// 只看「会被加载的代码」：node_modules 不是本仓源码；test 里的桩不算注册面；.pi/archive 是计划与历史。
const SKIP_DIRS = new Set(["node_modules", ".git", ".pi", "archive", "dist", "coverage", "test", "tests"]);

function walk(dir, out = []) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (SKIP_DIRS.has(entry.name)) continue;
			walk(p, out);
		} else if (CODE_EXT.test(entry.name)) out.push(p);
	}
	return out;
}

/**
 * 去掉块注释并把整行注释行清空：
 * 判据只认代码，注释里举例写的 `registerTool({ name: "X" })`（scripts/check-registration-matrix.mjs）
 * 或说明里的路径字面量不算注册/不算写方。行内 `//` 残留可能吃掉后半行（只会漏报，不会误报）。
 */
function stripComments(src) {
	return src
		.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
		.split("\n")
		.map((line) => (/^\s*(\/\/|\*|\/\*)/.test(line) ? "" : line))
		.join("\n");
}

const lineOf = (src, index) => src.slice(0, index).split("\n").length;
const rel = (root, file) => path.relative(root, file);
const lastLine = (s) => s.trimEnd().split("\n").at(-1) ?? "";

// ───────────────────────────── G1 工具名唯一 ─────────────────────────────
/**
 * 全仓 `registerTool({ ... name: "x" ... })` 的字面量名字必须两两不同。
 *
 * 已知重名源只在仓外：当前 mcp.json 未挂 web-search（`<agent dir>/mcp.json` 只启用 `wechat`，3 个工具）；
 * `web-search/mcp-server.mjs` 与 web-search 扩展共用 3 个同名工具（`web_search` / `web_fetch` / `web_providers`），
 * 重挂 web-search MCP 才会双面注入。MCP 配置不在仓内 ⇒ 本门在仓内只判代码注册面（应已绿）。
 * 若以后真有双面，正确修法是删一侧注册，不是往白名单里加名字。
 */
function g1(root) {
	const files = walk(root);
	const names = new Map();
	for (const file of files) {
		const src = stripComments(fs.readFileSync(file, "utf8"));
		const re = /registerTool\s*\(\s*\{[\s\S]{0,800}?\bname\s*:\s*["']([^"']+)["']/g;
		for (const m of src.matchAll(re)) {
			const hit = `${rel(root, file)}:${lineOf(src, m.index)}`;
			if (!names.has(m[1])) names.set(m[1], []);
			names.get(m[1]).push(hit);
		}
	}
	const dups = [...names].filter(([, hits]) => hits.length > 1);
	for (const [name, hits] of dups) console.log(`FAIL G1:tool:${name} 重名 ${hits.length} 处：${hits.join(", ")}`);
	console.log(`G1 names=${names.size} dup=${dups.length} root=${root}`);
	return dups.length === 0 ? 0 : 1;
}

// ───────────────────────────── G2 状态根唯一写方 ─────────────────────────────
/**
 * 每个状态根只允许一个写方包；白名单每项都写了「为什么它可以碰这个根」。
 *
 * 判据是 grep 形状：markers 命中「构造/解析该根路径」的代码行，命中行所在包必须在该根的
 * writers/readers 里。行号不作判据（只用来定位）。改代码把根挪走 ⇒ 这里与 docs/ownership.md 一起改。
 *
 * 扫描只覆盖 package.json 的 workspaces 目录（scripts/、tools/、.pi/ 不是运行时代码），
 * 并显式跳过 `tests/contracts/contract-check.mjs`：跨仓契约验证器**有意**在临时目录里模拟别包的根，
 * 它不写真实状态根（C6 就是拿 temp dir 验 pi-auto 的 state/auto 口径）。
 *
 * 怎么弄红：在非 owner 包的一行代码里构造该根路径即可，例如往 `pi-undo/extensions/undo.ts` 加一行
 * `const dir = path.join(agentDir(), "state", "reload-queue");` ⇒ 命中 `state/reload-queue` 的 marker
 * 而 pi-undo 既不是写方也不是读者 ⇒ `FAIL G2:root:state/reload-queue 出现白名单外的包：pi-undo/...`，exit 1。
 * 同一手法对第 7 根（session-integrity）也成立：往 `pi-undo/extensions/undo.ts` 加一行
 * `const owners = path.join(agentDir(), "owners");`（或 `"claims"`）⇒ `FAIL G2:root:session-integrity 根 ...`，exit 1。
 * 反向（让门变绿）只有三条路：把写方并入 owner 包、把真实读者登记进 readers 并写理由、或删掉该写入点。
 */
const STATE_ROOTS = [
	{
		id: "state/auto",
		markers: [/PI_AUTO_AGENT_STATE/, /["']state["']\s*,\s*["']auto["']/, /state\/auto/],
		// 四个写方按子目录分工（2026-12-19 lane B 拆 pi-auto；2026-12-19 再拆 boot-brief → pi-auto-boot）：
		//   pi-auto       → session-<pid>.json / next/ / boot-done/ / audit.log
		//   pi-auto-timer → timers/<pid>.json（含 .bad）
		//   pi-auto-bg    → bg/<pid>.json + bg/<id>/（out.log / rc）
		//   pi-auto-boot  → boot-consumed/**（认领归档；审计经 pi-auto-core#audit() 落同一 audit.log）
		// 根解析口径与状态 helpers 唯一 owner = pi-auto-core（共享运行时库，不是写方；源文件出现根字面量不算越权）。
		// 只读：pi-auto-lease 读 `session-<pid>.json` 的 keepAlive/sessionId（等待件心跳，不写盘）。
		// 只读：pi-peer-agent 读 `takeover/allow.json`（无值守来源的白名单唯一真源，PLAN §3-2），不写。
		// pi-source-gate 读同一份 `takeover/allow.json`（L1 共享库，默认路径构造在 resolveAllowFile），不写。
		writers: ["pi-auto", "pi-auto-timer", "pi-auto-bg", "pi-auto-boot"],
		allowMultipleWriters: true,
		readers: ["pi-auto-core", "pi-auto-lease", "pi-peer-agent", "pi-taskboard", "pi-source-gate"],
	},
	{
		id: "state/agent-handoff",
		markers: [/["']state["']\s*,\s*["']agent-handoff["']/, /state\/agent-handoff/, /["']agent-handoff["']/],
		writers: ["pi-agent-handoff"], // 唯一写方：handoff-api / audit-log / last-handoff
		// pi-auto 只经 `globalThis[Symbol.for("pi.handoff.provider")]` 问能力，不碰这个目录（REPORT §2.1）
		readers: [],
	},
	{
		id: "state/reload-queue",
		markers: [/["']state["']\s*,\s*["']reload-queue["']/, /state\/reload-queue/, /["']reload-queue["']/],
		writers: ["pi-reload-queue"], // 唯一写方：extensions/pi-reload-queue.ts 的 appendAudit()
		readers: [],
	},
	{
		id: "mailbox 根",
		markers: [
			/PI_MAILBOX_DIR|PI_AUTO_MAILBOX_DIR|PI_WECHAT_MAILBOX/,
			/mailboxRoot\s*\(/,
			/\.pi["']?\s*,\s*["']agent["']\s*,\s*["']mailbox/,
		],
		// 两个写方按子目录/文件分工（同根不同文件，2026-12-18 名册独立）：
		//   pi-mailbox           → 写 inbox/<pid>/ 与 logs/delivered.log
		//   pi-session-registry  → 写 presence/<pid>.json 与 logs/*.log（名册写方/writer 扩展与库）
		// 根解析口径仍只有一份（registryRoot = mailboxRoot 优先级）；allowMultipleWriters 显式标注这种子目录分工，
		// 其余状态根仍要求恰好一个写方。
		writers: ["pi-mailbox", "pi-session-registry"],
		allowMultipleWriters: true,
		// 只读：wechat 用 presence 名册展示 status / 解析 `wechat_send pid=`（src/config.ts 自带一份
		// mailboxRoot resolver —— REPORT §2「存活判据三套」记的债，本门只保证不出现第二个无登记写方）。
		// 只读：pi-peer-agent 读 presence 找同 cwd 活会话（复用闸），投递一律经 `mailbox-send` CLI。
		readers: ["pi-wechat-gateway", "pi-peer-agent"],
	},
	{
		id: "state/session-spawn",
		markers: [/["']state["']\s*,\s*["']session-spawn["']/, /state\/session-spawn/],
		writers: ["pi-peer-agent"], // 唯一写方：src/state.mjs 的 ledger/audit（成功才写）
		// 只读：pi-taskboard 现算每小时 spawn 配额（budget 同式），不写。
		readers: ["pi-taskboard"],
	},
	{
		id: "state/taskboard",
		markers: [/["']state["']\s*,\s*["']taskboard["']/, /state\/taskboard/],
		writers: ["pi-taskboard"], // 唯一写方：src/paths.mjs 的 stateRoot()
		readers: [],
	},
	{
		id: "wechat inbox-queue",
		markers: [/PI_WECHAT_STATE/, /inbox-queue/],
		writers: ["pi-wechat-gateway"], // 唯一写方：src/deliver.ts（2026-12-07 起入站只有这一条路）
		readers: [], // wechat_pull 也在这个包内（src/mcp.ts），跨包没有读者
	},
	{
		id: "state/project-rules",
		markers: [/["']state["']\s*,\s*["']project-rules["']/, /state\/project-rules/],
		writers: ["pi-project-rules"], // 唯一写方：src/engine.mjs / src/gate.mjs 的审批台账与审计
		// 另：pi-project-rules 只读 <agentDir>/project-rules/config.json（src/engine.mjs:102），不在本状态根写面。
		readers: [],
	},
	{
		id: "session-integrity 根",
		markers: [/["']owners["']/, /["']claims["']/, /session-integrity/],
		// 唯一写方：src/owner.mjs（owners/，O_EXCL 抢指针）+ src/claim.mjs（claims/ 心跳）
		// + src/core-loader.mjs（runtime/ 内容寻址副本，/reload 穿透 jiti 缓存用）
		writers: ["pi-session-integrity"],
		// readers 空：hub 在**仓外**经 `pi-session-integrity/core.mjs` 只读 claim/owner 视图，不是本仓读方。
		// 本仓跨包读者一旦出现（import core.mjs 读真实状态根）必须登记到这里并写理由，不能靠 readers 空混过去。
		readers: [],
	},
];

const G2_EXCLUDE_FILES = new Set(["tests/contracts/contract-check.mjs"]); // 见上：跨仓验证器，只写 temp dir

function g2() {
	const pkgs = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")).workspaces ?? [];
	let violations = 0;
	let roots = 0;
	for (const root of STATE_ROOTS) {
		if (root.writers.length === 0 || (!root.allowMultipleWriters && root.writers.length !== 1)) {
			console.log(
				`FAIL G2:config:${root.id} writers 必须恰好一个（或显式 allowMultipleWriters 的子目录分工），现在是 ${root.writers.length}`,
			);
			violations++;
			continue;
		}
		roots++;
		const allowed = new Set([...root.writers, ...root.readers]);
		const offenders = [];
		for (const pkg of pkgs) {
			const dir = path.join(REPO, pkg);
			if (!fs.existsSync(dir)) continue;
			for (const file of walk(dir)) {
				const relPath = rel(REPO, file);
				if (G2_EXCLUDE_FILES.has(relPath)) continue;
				const lines = stripComments(fs.readFileSync(file, "utf8")).split("\n");
				lines.forEach((line, i) => {
					if (root.markers.some((re) => re.test(line)) && !allowed.has(pkg)) {
						offenders.push(`${relPath}:${i + 1}`);
					}
				});
			}
		}
		if (offenders.length > 0) {
			console.log(
				`FAIL G2:root:${root.id} 出现白名单外的包：${offenders.join(", ")}（写方=${root.writers.join(",")} 读者=${root.readers.join(",") || "-"}）`,
			);
			violations++;
		}
	}
	console.log(`G2 roots=${roots} violations=${violations}`);
	return violations === 0 ? 0 : 1;
}

// ───────────────────────────── G3 skip 上限 ↔ 实测 ─────────────────────────────
/**
 * registry 声明的「（+M skip）」是**上限**，`check-release-face --tests` 只保证 `实测 ≤ M`；
 * 门在这里收紧：上限既不许放大到把永久 skip 洗成常态，也不许与实际差出环境方差。
 *
 * 每包两个数（棘轮：只许降，降完把本表同步降下来）：
 *   ceiling — registry 当前允许声明的上限
 *   slack   — 「capability - measured」允许的环境方差条数（有网/有 pi-subagents 安装时实测会变 0）
 *
 * 怎么弄红：
 *   - registry.tsv 第 8 列把某包 `+M skip` 改大（例如 pi-undo 加 `（+1 skip）`）⇒ 未登记棘轮 / 放宽上限 ⇒ 红；
 *   - 删掉一组用例让 `ℹ tests` 变少、或让某条按环境 skip 的用例恒 skip 而 registry 不降 ⇒ measured > declared ⇒ 红；
 *   - 把本表 ceiling/slack 调小到低于实测 ⇒ 红。反向（让门变绿）只能靠改 registry 且同步改本表。
 */
const SKIP_RATCHET = {
	// 123 用例里 6 条按环境 skip：PI_HUB_LIVE 未开 / 本机无 pi-subagents 安装（switch-regression）。
	// 有全套环境时实测可为 0 ⇒ slack 6 是环境方差容量，不是许可永久 skip。
	"pi-agent-handoff": { ceiling: 6, slack: 6 },
	// 1 条真网络 live 用例（web-search/test/mcp-server.test.mjs:189）：有网 pass、断网 skip。
	"web-search": { ceiling: 1, slack: 1 },
	// W2 已删 pi-auto 跨包对拍用例，registry 声明上限同步收到 +1（仅 live 联调一条）；棘轮只许降。
	"pi-wechat-gateway": { ceiling: 1, slack: 1 },
};

function declaredSkips() {
	const file = path.join(REPO, "registry.tsv");
	if (!fs.existsSync(file)) return null;
	const map = new Map();
	for (const line of fs.readFileSync(file, "utf8").split("\n")) {
		if (!line.trim() || line.startsWith("#")) continue;
		const cols = line.split("\t");
		const dir = (cols[2] ?? "").split("/").filter(Boolean).at(-1);
		const summary = cols[7] ?? "";
		const m = /\+(\d+)\s*[^）)]*skip/.exec(summary);
		if (dir) map.set(dir, m ? Number(m[1]) : 0);
	}
	return map;
}

function measuredSkips(logText) {
	const map = new Map();
	for (const line of logText.split("\n")) {
		const m = /^(?:PASS|FAIL|SKIP) S:test:(\S+)\s+用例 (\d+)(?:（\+(\d+) skip)?/.exec(line.trim());
		if (m) map.set(m[1], m[3] ? Number(m[3]) : 0);
	}
	return map;
}

function g3(fromLog) {
	const declared = declaredSkips();
	if (!declared) {
		console.log("SKIP G3 缺 registry.tsv（公开快照/非开发仓形态）⇒ 无对账基准");
		return 77;
	}
	let logText;
	if (fromLog) {
		if (!fs.existsSync(fromLog)) {
			console.log(`FAIL G3 --from-log 不存在：${fromLog}`);
			return 1;
		}
		logText = fs.readFileSync(fromLog, "utf8");
	} else {
		const run = spawnSync("bash", ["scripts/check-release-face.sh", "--tests"], {
			cwd: REPO,
			encoding: "utf8",
			timeout: 1_800_000,
		});
		logText = `${run.stdout ?? ""}${run.stderr ?? ""}`;
		if (run.status === 77) {
			console.log("SKIP G3 check-release-face --tests 全腿诚实 SKIP（无网/无 systemd 之类前置不成立）");
			return 77;
		}
		if (run.status !== 0) {
			console.log(`FAIL G3 check-release-face --tests 自身红：${lastLine(logText)}`);
			return 1;
		}
	}
	const measured = measuredSkips(logText);
	let violations = 0;
	let checked = 0;
	for (const [pkg, cap] of declared) {
		if (!measured.has(pkg)) continue; // 该包不在本次 --tests 的 PKGS 里（workspaces 差集归别的腿判）
		checked++;
		const got = measured.get(pkg);
		if (got > cap) {
			console.log(`FAIL G3:${pkg} 实测 skip=${got} > registry 声明上限 +${cap}`);
			violations++;
			continue;
		}
		if (cap === 0) continue;
		const ratchet = SKIP_RATCHET[pkg];
		if (!ratchet) {
			console.log(`FAIL G3:${pkg} 声明 +${cap} skip 但没在 SKIP_RATCHET 登记（新 skip 必须审过并写下理由）`);
			violations++;
		} else if (cap > ratchet.ceiling) {
			console.log(`FAIL G3:${pkg} 声明上限被放宽到 +${cap}（棘轮登记 ${ratchet.ceiling}）`);
			violations++;
		} else if (cap - got > ratchet.slack) {
			console.log(
				`FAIL G3:${pkg} 声明上限 +${cap} 比实测 skip=${got} 多出 ${cap - got} 条，超过环境方差容量 ${ratchet.slack}`,
			);
			violations++;
		} else if (cap < ratchet.ceiling) {
			console.log(`NOTE G3:${pkg} 已收紧到 +${cap}（棘轮登记 ${ratchet.ceiling}）⇒ 请把 SKIP_RATCHET 同步改小`);
		}
	}
	console.log(`G3 checked=${checked} declared=${[...declared.values()].reduce((a, b) => a + b, 0)} violations=${violations}`);
	return violations === 0 ? 0 : 1;
}

// ───────────────────────────── G4 settle 派发者 ↔ 表 ─────────────────────────────
/**
 * `agent_settled` 上「会主动派发命令」的 handler 必须**全部**登记在 `docs/ownership.md` 的 settle 派发表里，
 * 反向也要成立（表里有的文件必须在代码里真派发）。表里的每个派发者必须用 kit 的 `claimSettleDispatch()`
 * 拿仲裁 —— 同一个 settle 周期只许一个派发者（判据就是 @earendil-works/pi-plugin-kit 那条契约）。
 *
 * 为什么判「文件集合」而不是「handler 集合」：一个文件里可能有多个 handler（write-guard 就有
 * `session_tree` + `agent_settled`），按文件判既能指出该改哪个文件，又不会被分隔符/嵌套括号的雨林正则骗到。
 *
 * 怎么弄红：
 *   - 新写一个 `pi.on("agent_settled", …)` 并在里调 `pi.sendUserMessage(…)` / `injectCommand(…)` / `injectUserMessage(…)`，不往 ownership.md 的表里加行 ⇒
 *     `FAIL G4:unlisted <path>`（新增派发者必须先改表）；
 *   - 表里删掉一行、代码还在派发 ⇒ 同上；表里留着行、代码已不派发 ⇒ `FAIL G4:stale <path>`；
 *   - 派发者忘了调 `claimSettleDispatch(` ⇒ `FAIL G4:no-claim <path>`。
 * 反向（让门变绿）：要么把派发点改成不派发（并入别人的队列），要么登记进表 + 用 claim 拿仲裁。
 * 已知局限：只看字面量 `sendUserMessage(` / `injectCommand(` / `injectUserMessage(` 三形态（别名/间接调用靠 registration-matrix 与用例兜底）。
 */
const SETTLE_TABLE_BEGIN = "<!-- settle-dispatch:begin -->";
const SETTLE_TABLE_END = "<!-- settle-dispatch:end -->";

function g4(root) {
	const pkgFile = path.join(root, "package.json");
	if (!fs.existsSync(pkgFile)) {
		console.log(`SKIP G4 根目录没有 package.json：${root}`);
		return 77;
	}
	const pkgs = JSON.parse(fs.readFileSync(pkgFile, "utf8")).workspaces ?? [];
	const code = new Map(); // relPath -> {claimed, dispatched}
	for (const pkg of pkgs) {
		const dir = path.join(root, pkg);
		if (!fs.existsSync(dir)) continue;
		for (const file of walk(dir)) {
			const src = stripComments(fs.readFileSync(file, "utf8"));
			const settled = src.indexOf("agent_settled");
			if (settled < 0) continue;
			// 注入出口三形态：宿主直调 sendUserMessage(，或经 L1 pi-session-inject 的 injectCommand(/injectUserMessage(。
			const dispatchAt = ["sendUserMessage(", "injectCommand(", "injectUserMessage("]
				.map((t) => src.indexOf(t, settled))
				.find((i) => i >= 0);
			if (dispatchAt === undefined) continue;
			code.set(rel(root, file), { claimed: /claimSettleDispatch\s*\(/.test(src) });
		}
	}
	const docFile = path.join(root, "docs", "ownership.md");
	if (!fs.existsSync(docFile)) {
		console.log(`FAIL G4:doc 缺 docs/ownership.md（表是真源，不能没有）`);
		return 1;
	}
	const doc = fs.readFileSync(docFile, "utf8");
	const begin = doc.indexOf(SETTLE_TABLE_BEGIN);
	const end = doc.indexOf(SETTLE_TABLE_END);
	if (begin < 0 || end < begin) {
		console.log(`FAIL G4:doc ownership.md 缺 settle 派发表标记（${SETTLE_TABLE_BEGIN} … ${SETTLE_TABLE_END}）`);
		return 1;
	}
	const listed = new Set();
	for (const line of doc.slice(begin + SETTLE_TABLE_BEGIN.length, end).split("\n")) {
		const m = /^\|\s*`?([^`|]+?)`?\s*\|/.exec(line.trim());
		if (!m) continue;
		const cand = m[1].trim();
		if (!/\.[cm]?[jt]s$/.test(cand)) continue; // 跳过表头/分隔行
		listed.add(cand);
	}
	let violations = 0;
	for (const [file, info] of code) {
		if (!listed.has(file)) {
			console.log(`FAIL G4:unlisted ${file} 在 agent_settled 里派发（sendUserMessage/injectCommand/injectUserMessage），但 docs/ownership.md 的 settle 派发表没有它`);
			violations++;
			continue;
		}
		if (!info.claimed) {
			console.log(`FAIL G4:no-claim ${file} 派发前没调 claimSettleDispatch()（同周期只许一个派发者）`);
			violations++;
		}
	}
	for (const file of listed) {
		if (!code.has(file)) {
			console.log(`FAIL G4:stale ${file} 登记在 settle 派发表里，但代码不再在 agent_settled 里派发（sendUserMessage/injectCommand/injectUserMessage）`);
			violations++;
		}
	}
	console.log(`G4 dispatchers=${code.size} listed=${listed.size} violations=${violations} root=${root}`);
	return violations === 0 ? 0 : 1;
}

// ───────────────────────────── G5 能力单一实现棘轮 ─────────────────────────────
/**
 * 每个能力（行为）在仓内只允许有一份实现文件（owners）+ 已登记的存量待迁文件（legacy）。
 * 能力口径与现状清单见 `docs/capabilities.md`（两处同改）。
 *
 * 扫描只覆盖 package.json 的 workspaces 目录，沿用 G4 的 walk()/stripComments()/SKIP_DIRS 口径：
 *   - `test/`、`node_modules/`、`.pi/`、`archive/` 不是运行时代码（walk 已跳过）；
 *   - `*.d.ts` / `*.d.mts` / `*.d.cts` 是类型声明，不是实现（G5 显式跳过）；
 *   - `tests/contracts/contract-check.mjs` 是跨仓契约验证器，命中来自它源码里的字符串/断言，不是第二份实现，
 *     所以放进 G5_EXCLUDE_FILES（与 G2 的同名排除同一理由：它只操作临时目录、只做对拍）。
 *
 * 怎么弄红：在 owners∪legacy 之外的文件里写出同一个实现体即可。例如往 `pi-auto/x.ts` 写
 * `export function x(){ pi.sendUserMessage("hi"); }` ⇒ `FAIL G5:message-inject pi-auto/x.ts ...`，exit 1
 * （`node tools/boundary-gates.mjs g5 --root <临时 root>` 的阴性控制见 legs/a2-g5-negative.sh）。
 * 反过来把同一内容放进 owner 文件（如 `pi-plugin-kit/src/dispatch.mjs` 里的 `claimSettleDispatch`）⇒ 合法（exit 0）。
 *
 * 棘轮语义：legacy 只许缩不许涨；新批次迁移完成（实现改为薄包装/委托）后，对应文件不再命中实现体模式，
 * 就应该从 legacy 删掉；新增第二份实现必须先改本表与 docs/capabilities.md，否则直接红。
 * 说明：patterns 按「实现体」而非「函数名/调用点」写（如 `appendFileSync` 同在函数体内、`setInterval` 在
 * `every()` 内），这样 B 批次把旧文件改薄成 `export { ... } from "pi-plugin-kit"` 后不会继续命中。
 * `message-inject` 的 L1 owner = `pi-session-inject/src/inject.mjs`；2026-12-18 lane B 迁完 5 个消费点后
 * legacy 已清空，其它任何文件（甚至 kit）再写 `sendUserMessage` 都会红。
 */
const G5_EXCLUDE_FILES = new Set(["tests/contracts/contract-check.mjs"]);
const G5_DECL_RE = /\.d\.[cm]?ts$/;

const CAPABILITIES = [
	{
		id: "message-inject",
		// 向会话注入消息的唯一实现面：直接调用宿主 pi.sendUserMessage 的地方。
		patterns: [/\bsendUserMessage\s*\(/],
		// L1 owner：pi-session-inject 库（2026-12-18 lane B 迁完 5 个消费点，legacy 已清空）。
		owners: ["pi-session-inject/src/inject.mjs"],
		legacy: [],
	},
	{
		id: "audit-log",
		// 审计落盘（建目录 + 轮转 + 追加 JSONL + ts）：按实现体判（函数体内有 appendFileSync）。
		// 末条是通用形状：任何文件里 `appendFileSync(... JSON.stringify({ ts: ...` 都算同形实现（含箭头函数/变量名无关）。
		patterns: [
			/function\s+audit\s*\([^)]*\)[^{]*\{[\s\S]{0,700}?appendFileSync\s*\(/,
			/function\s+appendAudit\s*\([^)]*\)[^{]*\{[\s\S]{0,700}?appendFileSync\s*\(/,
			/function\s+appendAuditLine\s*\([^)]*\)[^{]*\{[\s\S]{0,700}?appendFileSync\s*\(/,
			/function\s+appendHandoffAudit\s*\([^)]*\)[^{]*\{[\s\S]{0,700}?appendFileSync\s*\(/,
			/fs\.appendFileSync\s*\([^;]{0,260}?JSON\.stringify\s*\(\s*\{\s*ts\s*:/,
		],
		// 本轮 B 批次已把 4 个审计包装改走 kit 的 appendAuditLine（对外签名/JSONL 字段不变）；
		// 2026-12-18 lane A 又把 wechat realDeps.log 改走 appendAuditLine（maxBytes=MAX_SAFE_INTEGER 保持不轮转）。
		// 2026-12-18 capability-converge2 lane B1 把 pi-mailbox/src/log.mjs#logLine 也改走 kit appendAuditLine，legacy 清空。
		owners: ["pi-plugin-kit/src/log.mjs"],
		legacy: [], // 已收口
	},
	{
		id: "log-rotate",
		// 日志轮转（单代 rotateLog / 多进程唯一名 rotateLogUnique）。
		// 按实现体判（函数体内有 statSync/renameSync）；薄包装（mailbox log.mjs 调 kit rotateLogUnique）不命中。
		patterns: [/function\s+rotateLog(?:Unique)?\s*\([^)]*\)[^{]*\{[\s\S]{0,400}?(?:statSync\s*\(|renameSync\s*\()/],
		owners: ["pi-plugin-kit/src/log.mjs"],
		// 2026-12-18 capability-converge2 lane B1：mailbox log.mjs#rotateLog 改为委托 kit rotateLogUnique，legacy 清空。
		legacy: [], // 已收口
	},
	{
		id: "pid-alive",
		// pid/proc 判活（含 /proc starttime 与无 /proc 回退）。
		patterns: [/function\s+pidAlive\s*\(/],
		owners: ["pi-plugin-kit/src/proc.mjs"],
		// 2026-12-18 lane A 收紧：mailbox presence 已纯转出 registry，不再含实现体，已从 legacy 移出。
		// 2026-12-18 capability-converge2 lane B1：registry.mjs 的 pidAlive/readProcStart 改为薄包装 kit，legacy 清空。
		legacy: [], // 已收口
	},
	{
		id: "duration-parse",
		// 相对时长解析（parseAfter 宽松口径；parseDurationMs 严格窄口径），两份都归 kit。
		patterns: [
			/function\s+parseAfter\s*\([^)]*\)[^{]*\{[\s\S]{0,300}?(?:毫秒|秒钟|分钟|钟头)/,
			/function\s+parseDurationMs\s*\(/,
		],
		// 本轮 B 批次已把 parseAfter 收进 kit，pi-auto/src/kit/duration.ts 只剩转出。
		// 2026-12-18 lane D 把 taskboard boot.mjs 的 parseDurationMs 也收进 kit（boot.mjs 只剩转出）。
		owners: ["pi-plugin-kit/src/time.mjs"],
		legacy: [], // 已收口
	},
	{
		id: "schedule-handles",
		// 定时句柄（every/cancel/unref/guard），按实现体判，薄转出不命中。
		patterns: [
			/function\s+every\s*\([^)]*\)[^{]*\{[\s\S]{0,200}?setInterval\s*\(/,
			/function\s+cancel\s*\([^)]*\)[^{]*\{[\s\S]{0,120}?clearTimeout\s*\(/,
			/function\s+unref\s*\([^)]*\)[^{]*\{[\s\S]{0,120}?\.unref\?\./,
			/function\s+guard\s*\([^)]*\)[^{]*\{[\s\S]{0,80}?try\s*\{/,
		],
		// 本轮 B 批次已收进 kit；pi-auto/src/kit/schedule.ts 只剩转出 + guard 注入审计回调。
		owners: ["pi-plugin-kit/src/time.mjs"],
		legacy: [], // 已收口
	},
	{
		id: "atomic-rename",
		// 原子写（tmp + rename）的唯一实现。
		patterns: [
			/function\s+writeJsonAtomic\s*\([^)]*\)[^{]*\{[\s\S]{0,500}?renameSync\s*\(/,
			/function\s+atomicWriteJson\s*\([^)]*\)[^{]*\{[\s\S]{0,500}?renameSync\s*\(/,
			/function\s+writeAtomic\s*\([^)]*\)[^{]*\{[\s\S]{0,400}?renameSync\s*\(/,
			/function\s+writeJson\s*\([^)]*\)[^{]*\{[\s\S]{0,500}?renameSync\s*\(/,
		],
		owners: ["pi-plugin-kit/src/atomic.mjs"],
		// 2026-12-18 lane D：taskboard pointer 的 writeAtomic 已迁 kit writeFileAtomic（文本写 + 显式
		// 0644/0700 由 pointer 传），不再列 legacy。
		// 2026-12-18 capability-converge2 lane B1：mailbox contract.mjs#atomicWriteJson 委托 kit writeJsonAtomic（compact/mode/fsyncDir），legacy 清空。
		legacy: [], // 已收口
	},
	{
		id: "path-json-io",
		// 路径/家目录/JSON 读取基元（expandHome / agentDir / homeDir / readJson / 名册根）的唯一实现。
		// 按实现体判：函数体内出现对应动作才算；薄转出/薄包装（如 mailbox paths.mjs、auto contract.mjs、
		// session-integrity paths.mjs 的委托）不命中。
		patterns: [
			// expandHome / expandHomeTilde：函数体内做 `~` / `~/` 展开
			/function\s+expandHome\w*\s*\([^)]*\)[^{]*\{[\s\S]{0,400}?(?:startsWith\(\s*["']~\/["']\s*\)|===\s*["']~["'])/,
			// agentDir / agentDirOf：函数体内读 PI_CODING_AGENT_DIR
			/function\s+agentDir(?:Of)?\s*\([^)]*\)[^{]*\{[\s\S]{0,400}?PI_CODING_AGENT_DIR/,
			// homeDir：函数体内读 HOME 或 os.homedir()
			/function\s+homeDir\s*\([^)]*\)[^{]*\{[\s\S]{0,300}?(?:HOME|os\.homedir\s*\()/,
			// readJson：函数体内 JSON.parse(fs.readFileSync(...))
			/function\s+readJson\s*\([^)]*\)[^{]*\{[\s\S]{0,300}?JSON\.parse\s*\(/,
			// 同上箭头函数写法（const readJson = (file) => { ... JSON.parse ... }）；薄包装委托 kit 不命中。
			/(?:const|let|var)\s+readJson\s*=\s*\([^)]*\)[^=]*=>[\s\S]{0,200}?JSON\.parse\s*\(/,
			// 名册根旧实现：函数体内自己拼 <agent dir>/mailbox（薄包装只转出 registryRoot，不命中）
			/function\s+(?:mailboxRoot|registryRoot)\s*\([^)]*\)[^{]*\{[\s\S]{0,700}?os\.homedir\s*\(/,
			// 内联 agentDir（2026-12-18 lane I 补）：非 agentDir 命名函数/箭头自己读 PI_CODING_AGENT_DIR 并回退 HOME/.pi/agent；
			// 薄调用 `agentDir(env)` / `expandHome(..., env)` 以及只透传 env 的调用点不命中。
			/(?:function\s+(?!agentDir(?:Of)?\b)[A-Za-z_$][\w$]*\s*\([^)]*\)[^{]*\{|(?:const|let|var)\s+(?!agentDir(?:Of)?\b)[A-Za-z_$][\w$]*\s*=\s*\([^)]*\)[^=]*=>)[\s\S]{0,700}?PI_CODING_AGENT_DIR[\s\S]{0,240}?(?:HOME|homedir|["']\.pi["']|["']agent["'])/,
			// 顶层/表达式内联 agentDir：PI_CODING_AGENT_DIR 直接 || 回退 HOME / os.homedir / `.pi`
			/PI_CODING_AGENT_DIR[\s\S]{0,120}?(?:\|\||\?\?)[\s\S]{0,80}?(?:process\.env\.HOME|env\.HOME|\bHOME\b|os\.homedir|["']\.pi["'])/,
			// 内联 homeDir（2026-12-18 lane I 补）：env 变量 trim 后直接 || os.homedir()（attachments/hub-status 旧形）；
			// 走 kit expandHome/agentDir 的薄包装不命中。
			/\b[A-Z][A-Z0-9_]*\?\.trim\(\)\s*\|\|\s*(?:path\.join\(\s*)?(?:os\.)?homedir\s*\(/,
			// 内联 `~` 展开（2026-12-18 lane I 补）：非 expandHome 命名的函数体里 `.startsWith("~")`（不含 `~/`）直接拼家目录；
			// kit expandHome 只认裸 `~` 与 `~/…`，`~user` 原样返回，所以只匹配单字符 `~` 字面量。
			/\.startsWith\(\s*["']~["']\s*\)[\s\S]{0,160}?(?:os\.homedir|homedir\s*\(|path\.join\s*\(|HOME)/,
			// 内联 readJson*（2026-12-18 lane I 补）：readJsonFile 等函数/箭头体内自己 JSON.parse；
			// 委托 kit readJson 的薄包装体内没有 JSON.parse。
			/function\s+readJson\w*\s*\([^)]*\)[^{]*\{[\s\S]{0,400}?JSON\.parse\s*\(/,
			/(?:const|let|var)\s+readJson\w*\s*=\s*\([^)]*\)[^=]*=>[\s\S]{0,300}?JSON\.parse\s*\(/,
			// 内联 canonPath/canonCwd（2026-12-18 mailbox 评估）：自拼 realpathSync + expandHome；薄委托 kit canonPath 不命中。
			/function\s+(?:canonPath|canonCwd)\s*\([^)]*\)[^{]*\{[\s\S]{0,500}?fs\.realpathSync\s*\([\s\S]{0,160}?expandHome\s*\(/,
		],
		// L0 owner：pi-plugin-kit/src/paths.mjs（agentDir / homeDir / expandHome / readJson）。
		// 注：D2 名册根 owner registry.mjs#registryRoot 必须用 kit expandHome 拼默认根，不要自己拼 os.homedir 字面量（否则命中本 pattern）。
		// 2026-12-18 capability-converge2 lane A/B1/B2 已把 taskboard/wechat/ecosystem/registry/mailbox/hub-client/source-gate/auto 的本地副本去清。
		// 2026-12-18 capability-converge3 lane I 把 5 处内联存量收口：pointer/attachments/settings/web-search 迁 kit 或薄包装，
		// pattern 扩到内联 agentDir/homeDir/`~` 展开/readJson* 写法；pi-hub-status configDir 后改走 pi-hub-client#hubConfigDir（legacy 清空）；
		// 2026-12-18 mailbox 评估后 canonPath/canonCwd 下沉 kit 并纳入 pattern（薄委托不命中）。
		owners: ["pi-plugin-kit/src/paths.mjs"],
		legacy: [], // 已收口（hub-status configDir 已改走 pi-hub-client#hubConfigDir）
	},
	{
		id: "hub-endpoint",
		// hub 端点解析 + HTTP 客户端（PI_HUB_URL > listen.json > 回环；token 窄令牌 > 文件）。
		// 注：pi-hub-status/src/status.ts 的 resolveHubTarget 口径不同（PI_HUB_HOST/PORT 监听面只读展示，
		// 见 docs/ownership.md §5），有意不合并、不算第二份实现，故不列入 pattern。
		patterns: [
			/function\s+resolveHubEndpoint\s*\(/,
			/function\s+resolveLeaseEndpoint\s*\(/,
		],
		// L1 库 pi-hub-client（2026-12-18 lane B 已建：只搬 resolver 家族，HTTP 层留原包）。
		owners: ["pi-hub-client/index.mjs"],
		legacy: [
			// pi-auto-lease 的严格门槛（PI_HUB=1 + URL + TOKEN + http(s)，不读 listen.json/不回退 token 文件）
			// 是安全阀，从 pi-auto 拆出后留在新包（唯一 legacy；本阶段保留，不并入 pi-hub-client，后续大版本再移除）；
			// handoff/peer/taskboard 已改薄委托 pi-hub-client。
			"pi-auto-lease/src/lease.ts",
		],
	},
	{
		id: "hub-http",
		// hub HTTP 机械搬运（URL 拼接/鉴权头/fetch/超时信号/文本→JSON/错误信封解包）的唯一实现。
		// 按实现体判：只命中三消费方旧的「裸 fetch + authHeaders/authorization 搭配 text→JSON.parse」写法；
		// 改走 pi-hub-client#hubFetchJson 的薄调用不含这些动作；path-json-io 等无 hub 上下文的通用文本解析不命中。
		patterns: [
			/fetchImpl\s*\(\s*`[^`]*\/v1\/handoff`[\s\S]{0,260}?authHeaders\s*\(/,
			/\.\.\.authHeaders\s*\([\s\S]{0,1200}?fetchImpl\s*\(/,
			/headers\.authorization\s*=[\s\S]{0,1200}?fetchImpl\s*\(/,
			/(?:authHeaders|authorization|fetchImpl)[\s\S]{0,1500}?res\.text\s*\(\)[\s\S]{0,300}?JSON\.parse\s*\(\s*text\s*\)/,
		],
		// L1 owner：pi-hub-client 的可选 HTTP 传输面（2026-12-18 lane H 三消费方已改走 hubFetchJson）。
		owners: ["pi-hub-client/index.mjs"],
		legacy: [],
	},
	{
		id: "presence-scan",
		// 在线名册扫描（谁在线）：按实现体判（函数体内有 readdirSync），薄包装/转出不命中。
		patterns: [
			/function\s+listPresence\s*\([^)]*\)[^{]*\{[\s\S]{0,500}?readdirSync\s*\(/,
			/function\s+listLivePresence\s*\([^)]*\)[^{]*\{[\s\S]{0,900}?readdirSync\s*\(/,
		],
		// 已收敛到 L1 pi-session-registry 的零依赖库（2026-12-18：A 建包，B 迁三消费方）。
		owners: ["pi-session-registry/src/registry.mjs"],
		legacy: [], // 已收口：mailbox/peer/wechat 均只转出/薄包装，不再含实现体
	},
	{
		id: "source-gate",
		// `takeover/allow.json` 判据（无值守来源白名单）。按实现体判（problem 码 / 白名单判断 /
		// hasOwnProperty 条目匹配），peer 的转出与 taskboard pump 的薄适配（剥 problem / realpath）不命中。
		patterns: [
			/function\s+parseAllowDocument\s*\([^)]*\)[^{]*\{[\s\S]{0,400}?allow-version/,
			// 兜底：另一种写法的 parseAllowDocument 实现体（逐条校验并写 workspaces[路径] = enabled）；
			// 薄转出/薄适配（pump 剥 problem、policy re-export）体内没有这个写表循环，不误伤。
			/function\s+parseAllowDocument\s*\([^)]*\)[^{]*\{[\s\S]{0,600}?workspaces\s*\[[^\]]+\]\s*=\s*enabled/,
			/function\s+sourceAllowed\s*\([^)]*\)[^{]*\{[\s\S]{0,300}?UNATTENDED_SOURCES\.includes\s*\(/,
			/function\s+allowWorkspace\s*\([^)]*\)[^{]*\{[\s\S]{0,300}?hasOwnProperty\.call\s*\(/,
			/function\s+workspaceAllowed\s*\([^)]*\)[^{]*\{[\s\S]{0,400}?hasOwnProperty\.call\s*\(/,
		],
		// L1 库 pi-source-gate（2026-12-18 lane C 已建：allow 判据唯一实现）。
		owners: ["pi-source-gate/index.mjs"],
		legacy: [], // 已收口：peer policy 只转出；taskboard pump 只留薄适配（剥 problem / realpath / env 优先级）
	},
	{
		id: "settle-dispatch",
		// settle 派发仲裁（同周期只许一个派发者）。
		patterns: [/function\s+claimSettleDispatch\s*\(/],
		owners: ["pi-plugin-kit/src/dispatch.mjs"],
		legacy: [], // 已收口：调用方（handoff / reload-queue）经 G4 表登记，不是实现
	},
	{
		id: "glob-match",
		// glob→RegExp 唯一实现（`**/` 展开成 `(?:[^/]+/)*` 或 `(?:.*/)?` 的旧两份都算）。
		// 按实现体判：薄转出/薄包装（`import`/`export ... from "pi-plugin-kit"`）体内没有展开串，不命中。
		patterns: [
			/function\s+globToRegExp\s*\([^)]*\)[^{]*\{[\s\S]{0,600}?(?:\(\?:\[\^\x2f\]\+\x2f\)\*|\(\?:\.\*\x2f\)\?)/,
		],
		owners: ["pi-plugin-kit/src/helpers.mjs"],
		legacy: [], // 已收口：file-write-guard glob.ts 与 project-rules engine.mjs 均改 import kit
	},
	{
		id: "hash-canonical-json",
		// sha256 摘要 + 规范化 JSON（键排序）的唯一实现。
		// 按实现体判：sha256/sha256Hex 与 cwdTag 函数体内自己 createHash("sha256")、canonicalJson 函数体内
		// 自建 WeakSet 去环；改走 kit import 的薄包装不含这些动作（别的领域哈希函数不叫这些名字，不误伤）。
		// 2026-12-19 lane C 扩面：间接内联（任意函数/箭头/顶层直接 createHash("sha256")，不要求函数名叫 sha256*）
		// 也算第二份实现 —— lane A 已把 7 处内联改走 kit sha256Hex，今后回归必红；owner 与 G5 排除项不受影响。
		patterns: [
			/function\s+sha256(?:Hex)?\s*\([^)]*\)[^{]*\{[\s\S]{0,260}?createHash\s*\(\s*["']sha256["']\s*\)/,
			/function\s+cwdTag\s*\([^)]*\)[^{]*\{[\s\S]{0,200}?createHash\s*\(\s*["']sha256["']\s*\)/,
			/function\s+canonicalJson\s*\([^)]*\)[^{]*\{[\s\S]{0,500}?new WeakSet\s*\(/,
			// 间接内联：任何文件（非 owner/legacy）里直接 createHash("sha256")，不限定函数名。
			/\bcreateHash\s*\(\s*["'`]sha256["'`]\s*\)/,
		],
		owners: ["pi-plugin-kit/src/helpers.mjs"],
		legacy: [], // 已收口：taskboard core / project-rules engine / auto paths 均改 import kit；2026-12-19 lane C 扩内联 createHash("sha256") pattern
	},
	{
		id: "session-id",
		// 从 ctx 读会话 id 的唯一实现（try/catch，不可用返回 ""）。
		// 按实现体判：function sessionIdOf 体内自己碰 sessionManager/getSessionId；薄转出/调用点兜底不命中。
		patterns: [/function\s+sessionIdOf\s*\([^)]*\)[^{]*\{[\s\S]{0,400}?getSessionId/],
		owners: ["pi-plugin-kit/src/helpers.mjs"],
		legacy: [], // 已收口：project-rules gate / pi-auto bg、timer 均改 import kit
	},
	{
		id: "spawn-count",
		// 每小时 spawn 计数判据（跳过 reused===true，at ∈ [now-1h, now]）的唯一实现。
		// 按实现体判：函数体内自己过滤 reused/at 窗口；taskboard pump 只读目录并委托 kit，不命中。
		patterns: [
			/function\s+countSpawnsThisHour\s*\([^)]*\)[^{]*\{[\s\S]{0,1600}?reused\s*===\s*true[\s\S]{0,400}?at\s*>=\s*from[\s\S]{0,120}?at\s*<=\s*now/,
		],
		owners: ["pi-plugin-kit/src/helpers.mjs"],
		legacy: [], // 已收口：peer-agent state 转出 kit；taskboard pump 保留读目录、计数委托 kit
	},
	{
		id: "reusable-peer",
		// 可复用会话判据（空闲/排除 self·boot·子代理·已用/excludeSessionIds/必须有 sessionId/cwd realpath）
		// 的唯一实现。按实现体判：函数体内自己判 `busy !== false`；改薄转出/委托 registry 的包装不命中。
		patterns: [
			/function\s+pickReusablePeer\s*\([^)]*\)[^{]*\{[\s\S]{0,900}?busy\s*!==\s*false/,
			/function\s+reusableSessionFor\s*\([^)]*\)[^{]*\{[\s\S]{0,900}?busy\s*!==\s*false/,
		],
		// L1 owner：pi-session-registry 库（2026-12-19 两消费方判据合并到这一份）。
		owners: ["pi-session-registry/src/registry.mjs"],
		legacy: [], // 已收口：peer-agent state 只转出；taskboard mailbox 只保留 cwd 归一化后调 registry
	},
	{
		id: "cli-tokenize",
		// 命令行参数分词（quote-aware 正则 `"([^"]*)"|'([^']*)'|(\S+)`）的唯一实现。
		// 按实现体判：函数体内自己 `m[1] ?? m[2] ?? m[3]`；改走 kit import 的薄包装不含这个吐 token 体。
		patterns: [
			/function\s+(?:parseCommandArgs|tokenizeCommandArgs)\s*\([^)]*\)[^{]*\{[\s\S]{0,400}?\w+\[1\]\s*\?\?\s*\w+\[2\]\s*\?\?\s*\w+\[3\]/,
		],
		owners: ["pi-plugin-kit/src/helpers.mjs"],
		legacy: [], // 已收口：taskboard/peer-agent extensions 只 import kit，flag 解析留原处
	},
	{
		id: "clamp-goal",
		// goal 截断口径（trim 后非空截到 ≤max，否则 undefined）的唯一实现。
		// 按实现体判：函数体内自己 `.slice(0, max)`；薄委托 kit `clampText` 的导出不命中。
		patterns: [
			/function\s+clampGoal\s*\([^)]*\)[^{]*\{[\s\S]{0,300}?\.slice\(\s*0\s*,\s*(?:max|AUDIT_GOAL_MAX_CHARS)/,
		],
		owners: ["pi-plugin-kit/src/helpers.mjs"],
		legacy: [], // 已收口：handoff audit-log / peer-agent env 均改委托 kit clampText
	},
	{
		id: "env-positive-ms",
		// 正毫秒 env 解析（trim 后非空、Number 有限且 >0 才用，否则 fallback）的唯一实现。
		// 按实现体判：函数体内自己 `Number.isFinite(...) &&`；薄委托 kit 的导出不命中。
		patterns: [
			/function\s+waitTimeoutMs\s*\([^)]*\)[^{]*\{[\s\S]{0,400}?Number\.isFinite\s*\([^)]*\)\s*&&/,
		],
		owners: ["pi-plugin-kit/src/helpers.mjs"],
		legacy: [], // 已收口：handoff wait / session-integrity commands 均改调 kit parseEnvPositiveMs
	},
	{
		id: "file-mtime",
		// 文件/目录 mtime（stat 失败按 fallback / 当前时刻）的唯一实现。
		// 按实现体判：`mtimeOf` / `fileMtimeMs` 函数体内直接 `statSync(...).mtimeMs`；调 kit 的薄包装不命中。
		patterns: [
			/function\s+(?:mtimeOf|fileMtimeMs)\s*\([^)]*\)[^{]*\{[\s\S]{0,220}?statSync\s*\([^)]*\)\.mtimeMs/,
		],
		// L0 owner：pi-plugin-kit/src/paths.mjs（2026-12-20 lane u 把 registry/mailbox 两份本地 mtimeOf 收进来）。
		owners: ["pi-plugin-kit/src/paths.mjs"],
		legacy: [],
	},
	{
		id: "audit-once",
		// 老件退休审计按批指纹（pid+kind+排序 ids）只记一次的唯一实现。
		// 按实现体判：函数体内自己 `[...ids].sort()` 拼 key 并调 audit；调 core 的薄包装不命中。
		patterns: [
			/function\s+auditLegacyOnce\s*\([^)]*\)[^{]*\{[\s\S]{0,320}?\[\.\.\.ids\]\.sort\(\)[\s\S]{0,220}?audit\s*\(/,
			/(?:const|let)\s+legacyAudited\s*=\s*new\s+Set/,
		],
		// L1 owner：pi-auto-core（2026-12-20 lane u 把 timer/bg 两份本地副本收进 core）。
		owners: ["pi-auto-core/src/paths.mjs"],
		legacy: [],
	},
	{
		id: "waiting-owner",
		// 等待件条目归属判据（自己的 sessionId 或 origin:"shared"）的唯一实现。
		// 按实现体判：函数体内自己判 `origin === "shared"`；薄委托 `isOwnWaitingEntry(...)` 不命中。
		patterns: [
			/function\s+isOwn(?:Timer|Job|Bg|WaitingEntry)\s*\([^)]*\)[^{]*\{[\s\S]{0,200}?origin\s*===\s*["']shared["']/,
			/(?:const|let)\s+isOwn(?:Timer|Job|Bg|WaitingEntry)\s*=\s*\([^)]*\)[^=]*=>[\s\S]{0,200}?origin\s*===\s*["']shared["']/,
		],
		// L1 owner：pi-auto-core/src/waiting.mjs（2026-12-20 lane u 收口 contract 与 timer/bg store 的三份判据）。
		owners: ["pi-auto-core/src/waiting.mjs"],
		legacy: [],
	},
	{
		id: "auto-root",
		// auto 状态根 opts-aware 解析（PI_AUTO_AGENT_STATE > agentDir/state/auto）的唯一实现。
		// 按实现体判：`autoRoot`/`waitingRoot` 函数体内自己拼 env+state/auto；薄委托 paths.mjs 的不命中。
		patterns: [
			/function\s+(?:autoRoot|waitingRoot)\s*\([^)]*\)[^{]*\{[\s\S]{0,520}?PI_AUTO_AGENT_STATE[\s\S]{0,220}?["']state["']\s*,\s*["']auto["']/,
		],
		// L1 owner：pi-auto-core/src/paths.mjs（2026-12-20 lane u 收口 contract/waiting 两份 opts 副本）。
		owners: ["pi-auto-core/src/paths.mjs"],
		legacy: [],
	},
	{
		id: "session-scope",
		// 等待件扩展的会话 scope/receiving 判据（读 session-<pid>.json，缺省 fallback/fail-open）的唯一实现。
		// 按实现体判：`selfScope` 函数体内自己 `readState(process.pid)`；扩展里解构 createSessionScope 不命中。
		patterns: [
			/(?:const|let)\s+selfScope\s*=\s*\([^)]*\)[^=]*=>[\s\S]{0,420}?readState\s*\(\s*process\.pid\s*\)/,
			/function\s+selfScope\s*\([^)]*\)[^{]*\{[\s\S]{0,420}?readState\s*\(\s*process\.pid\s*\)/,
		],
		// L1 owner：pi-auto-core/src/state.mjs（2026-12-20 lane u 把 timer/bg 扩展内联副本收进 core#createSessionScope）。
		owners: ["pi-auto-core/src/state.mjs"],
		legacy: [],
	},
	{
		id: "shared-wake",
		// 共享 waker 的 wake lambda（优先共享槽、回落自己）的唯一实现。
		// 按实现体判：`const wake = (...) => { ... (getSharedWaker() ?? ownWaker).wake(...) }`；调 createSharedWake 的不命中。
		patterns: [
			/(?:const|let)\s+wake\s*=\s*\([^)]*\)[^;]{0,140}?getSharedWaker\s*\(\s*\)\s*\?\?\s*ownWaker[\s\S]{0,80}?\.wake\s*\(/,
		],
		// L1 owner：pi-auto-core/src/ports.mjs（2026-12-20 lane u 把 boot/timer/bg 三个扩展的相同 lambda 收进 core#createSharedWake）。
		owners: ["pi-auto-core/src/ports.mjs"],
		legacy: [],
	},
];

function g5(root) {
	const pkgFile = path.join(root, "package.json");
	if (!fs.existsSync(pkgFile)) {
		console.log(`SKIP G5 根目录没有 package.json：${root}`);
		return 77;
	}
	const pkgs = JSON.parse(fs.readFileSync(pkgFile, "utf8")).workspaces ?? [];
	const files = [];
	for (const pkg of pkgs) {
		const dir = path.join(root, pkg);
		if (!fs.existsSync(dir)) continue;
		files.push(...walk(dir));
	}
	let violations = 0;
	for (const cap of CAPABILITIES) {
		const allowed = new Set([...cap.owners, ...cap.legacy]);
		for (const file of files) {
			const relPath = rel(root, file);
			if (G5_EXCLUDE_FILES.has(relPath) || G5_DECL_RE.test(path.basename(file))) continue;
			const src = stripComments(fs.readFileSync(file, "utf8"));
			if (!cap.patterns.some((re) => re.test(src))) continue;
			if (allowed.has(relPath)) continue;
			console.log(
				`FAIL G5:${cap.id} ${relPath} 命中该能力实现但不在 owners/legacy（owner=${cap.owners.join(",") || "-"} legacy=${cap.legacy.length}）`,
			);
			violations++;
		}
	}
	console.log(`G5 capabilities=${CAPABILITIES.length} violations=${violations} root=${root}`);
	return violations === 0 ? 0 : 1;
}

// ───────────────────────────── 入口 ─────────────────────────────
// 只在被直接执行时跑 CLI；被 `import()` 进来时无副作用（legs/a3-doc.sh 用 import 探测后 grep id 表）。
const isDirectRun = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
	const [cmd, ...rest] = process.argv.slice(2);
	if (cmd === "-h" || cmd === "--help" || !cmd) {
		console.log(
			"usage: boundary-gates.mjs g1 [--root <dir>] | g2 | g3 [--from-log <file>] | g4 [--root <dir>] | g5 [--root <dir>]",
		);
		process.exit(cmd ? 0 : 2);
	}
	let root = REPO;
	let fromLog = "";
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if (arg === "--root" && rest[i + 1]) root = path.resolve(rest[++i]);
		else if (arg === "--from-log" && rest[i + 1]) fromLog = path.resolve(rest[++i]);
		else {
			console.log(`unknown arg: ${arg}（--root <dir> | --from-log <file>）`);
			process.exit(2);
		}
	}
	const code =
		cmd === "g1"
			? g1(root)
			: cmd === "g2"
				? g2()
				: cmd === "g3"
					? g3(fromLog)
					: cmd === "g4"
						? g4(root)
						: cmd === "g5"
							? g5(root)
							: (console.log(`unknown gate: ${cmd}`), 2);
	process.exit(code);
}
