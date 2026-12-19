#!/usr/bin/env node
/**
 * plugin-review —— 自研插件「用量 + 结构性体检」的定期巡检入口（只读，不修代码）。
 *
 * 为什么有它：插件用量散在会话 jsonl / 各插件账本里，结构体检（自包含性 / 耦合 / 职责 /
 * API 边界）此前每次都要人工翻 docs/ownership.md、registration.tsv、package.json 与源码；
 * 一次性报告（如 2026-12-18 的 guard-usage-stats 统计）不可复跑。
 * 这里把两条腿固化成一个可重跑脚本：
 *   A. 用量统计：扫 ~/.pi/agent/sessions 下全部会话 jsonl（工具调用 / CLI 命令文本 / 注入来源标签 /
 *      write-guard 拦截）+ 各插件自己落的账本（audit.log、mailbox logs、wechat gateway.log、
 *      taskboard board.db、session-integrity 状态），按近 7d / 30d 窗口汇总到每个包。
 *      会话扫描走增量缓存（~/.local/state/plugin-review/usage-cache.json，按文件 size+mtime 复用）。
 *   B. 结构评估：对每个 workspace 包给出 自包含性（复用 check-portability 机检 + README 主题覆盖 +
 *      随包 files）/ 耦合（workspace 依赖 ↔ 实际 import、入向消费者、重复实现候选、globalThis 符号）/
 *      职责分工（registration.tsv 注册面、ownership.md 事件/状态根覆盖、多 handler 重叠）/
 *      API 边界（exports 子路径 ↔ 消费者、零消费方出口、export * 泄漏、版本常量与文档登记）。
 * 输出：markdown 报告 + latest.json 到 --report-dir（默认 ~/.local/state/plugin-review/），
 *       终端只打一页摘要；退出码 0=报告生成 / 77=诚实 SKIP（无会话与仓数据）/ 1=自身异常。
 *
 * 用法：
 *   node scripts/plugin-review.mjs [--days 30] [--report-dir DIR] [--json] [--no-write]
 *   node scripts/plugin-review.mjs --selftest     # 夹具证明各判据真取到数（阴性控制）
 *   node scripts/plugin-review.mjs --help
 *
 * 口径（每个数字都能指回本脚本的取数段 / 报告里的口径说明）：
 *   tools      = 会话 assistant toolCall 里的 name 命中 registration.tsv 的 tool 名（+ wechat MCP 三工具）
 *   cli        = bash toolCall 的 command 文本命中该包 bin 名（**估计**：grep/echo 里的提及也会计入）
 *   tags       = 会话 user/custom 消息里 `【pi:<source>(:<kind>)?】` 出现（按源码 notifyTag/字面量反查归属）
 *   blocks     = toolResult 文本命中 write-guard 拦截（not_read / modified_since_read / bash_mutation:* / truncated_write）
 *   warns      = write-guard 模型可见警告（toolResult 里 `[write-guard warn: <code>]` 块；warn / warn_after_block 档）
 *   ledger     = 各插件自己账本窗口内事件数（JSONL 行按 ts；taskboard 查 sqlite tasks/events）
 *   无信号 ≠ 未使用：有些面（/undo、/context 等斜杠命令、无账本插件）落在 jsonl 之外，本脚本诚实标 no-signal。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);

const REPO_DEFAULT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = os.homedir();
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR?.trim()
	? path.resolve(process.env.PI_CODING_AGENT_DIR.trim().replace(/^~(?=$|\/)/, HOME))
	: path.join(HOME, ".pi", "agent");
const SESSIONS_DIR = process.env.PI_PLUGIN_REVIEW_SESSIONS || path.join(AGENT_DIR, "sessions");
const STATE_DIR_DEFAULT = path.join(HOME, ".local", "state", "plugin-review");
const DAY_MS = 86400_000;
const WINDOWS = [7, 30];
const CACHE_VERSION = 4;
const DAY_FMT = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });

// ───────────────────────────── 基础工具 ─────────────────────────────
const argVal = (name, dflt) => {
	const i = process.argv.indexOf(name);
	return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : dflt;
};
const hasFlag = (name) => process.argv.includes(name);
const readJson = (p) => {
	try {
		return JSON.parse(fs.readFileSync(p, "utf8"));
	} catch {
		return null;
	}
};
const readText = (p) => {
	try {
		return fs.readFileSync(p, "utf8");
	} catch {
		return "";
	}
};
const dayOf = (ts) => {
	if (!ts) return null;
	const d = new Date(ts);
	return Number.isNaN(d.getTime()) ? null : DAY_FMT.format(d);
};
const daysAgo = (n) => {
	const now = Date.now();
	return Array.from({ length: n }, (_, i) => DAY_FMT.format(new Date(now - i * DAY_MS)));
};
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const uniq = (a) => [...new Set(a)];
const bump = (o, k, n = 1) => {
	o[k] = (o[k] || 0) + n;
};
const sumObj = (o) => Object.values(o || {}).reduce((a, b) => a + b, 0);
const topKinds = (o, n = 4) =>
	Object.entries(o || {})
		.sort((a, b) => b[1] - a[1])
		.slice(0, n)
		.map(([k, v]) => `${k}×${v}`)
		.join(", ");

const CODE_EXT = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", "archive", ".pi", "test", "tests", "__tests__"]);
function walkFiles(dir, out = [], skipTests = true) {
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const e of entries) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) {
			if (skipTests && SKIP_DIRS.has(e.name)) continue;
			walkFiles(p, out, skipTests);
		} else if (e.isFile()) out.push(p);
	}
	return out;
}

// ───────────────────────────── 仓级事实 ─────────────────────────────
function loadRepo(repoRoot) {
	const rootPkg = readJson(path.join(repoRoot, "package.json")) || {};
	const workspaceDirs = (rootPkg.workspaces || []).filter((w) => fs.existsSync(path.join(repoRoot, w, "package.json")));
	const pkgs = new Map(); // dir -> info
	for (const dir of workspaceDirs) {
		const p = path.join(repoRoot, dir);
		const pkg = readJson(path.join(p, "package.json")) || {};
		pkgs.set(dir, {
			dir,
			abs: p,
			name: pkg.name || dir,
			version: pkg.version || "0.0.0",
			files: pkg.files || [],
			exports: pkg.exports || {},
			deps: pkg.dependencies || {},
			optionalDeps: pkg.optionalDependencies || {},
			devDeps: pkg.devDependencies || {},
			pi: pkg.pi || {},
			bin: pkg.bin || {},
			scripts: pkg.scripts || {},
			description: pkg.description || "",
		});
	}
	// registry.tsv：dir -> {project, origin, install}
	const registry = new Map();
	const regFile = path.join(repoRoot, "registry.tsv");
	for (const line of readText(regFile).split("\n")) {
		if (!line || line.startsWith("#")) continue;
		const cols = line.split("\t");
		if (cols.length < 9) continue;
		const project = cols[0];
		const d = path.basename(cols[2].replace(/^~\/pi-plugins\//, ""));
		registry.set(d, { project, origin: cols[8] || "", install: cols[5] || "", group: cols[1] || "" });
	}
	// registration.tsv：surface 清单
	const surfaces = new Map(); // dir -> {tool:Set, command:Set, cli:Set, event:Set, provider:Set, skill:Set, rows:[]}
	for (const d of pkgs.keys()) surfaces.set(d, { tool: new Set(), command: new Set(), cli: new Set(), event: new Set(), provider: new Set(), skill: new Set(), rows: [] });
	for (const line of readText(path.join(repoRoot, ".pi", "responsibility", "registration.tsv")).split("\n")) {
		if (!line || line.startsWith("#")) continue;
		const [pkg, entry, kind, name, loc, status] = line.split("\t");
		const s = surfaces.get(pkg);
		if (!s) continue;
		if (s[kind]) s[kind].add(name);
		s.rows.push({ entry, kind, name, loc, status });
	}
	// docs/ownership.md 解析（事件 / 状态根 / 注册名 / 契约面）
	const ownershipFile = path.join(repoRoot, "docs", "ownership.md");
	const ownership = parseOwnership(readText(ownershipFile), [...pkgs.keys()]);
	// MCP 额外工具（不进 registration.tsv 的仓外面）：wechat 三工具
	const extraTools = new Map([["pi-wechat-gateway", ["wechat_send", "wechat_pull", "wechat_status"]]]);
	for (const [d, names] of extraTools) {
		const s = surfaces.get(d);
		if (s) for (const n of names) s.tool.add(n);
	}
	return { repoRoot, pkgs, registry, surfaces, ownership, ownershipFile };
}

function parseOwnership(md, dirNames) {
	const out = { events: new Map(), eventOwners: new Map(), stateWriters: new Map(), registeredNames: new Set(), contractRows: [] };
	// §1 事件表
	const sec1 = (md.match(/## 1\.[\s\S]*?(?=\n## 2\.)/) || [""])[0];
	for (const line of sec1.split("\n")) {
		if (!line.startsWith("|")) continue;
		const cells = line.split("|").slice(1, -1).map((c) => c.trim());
		if (cells.length < 3) continue;
		const evs = [...cells[0].matchAll(/`([a-z_.]+)`/g)].map((m) => m[1]);
		if (!evs.length) continue;
		const pkgsInRow = dirNames.filter((d) => cells[1].includes(d));
		for (const ev of evs) {
			out.events.set(ev, (out.events.get(ev) || 0) + 1);
			const set = out.eventOwners.get(ev) || new Set();
			for (const d of pkgsInRow) set.add(d);
			out.eventOwners.set(ev, set);
		}
	}
	// §2 状态根表
	const sec2 = (md.match(/## 2\.[\s\S]*?(?=\n## 3\.)/) || [""])[0];
	for (const line of sec2.split("\n")) {
		if (!line.startsWith("|") || /^\|[\s:-]+\|$/.test(line)) continue;
		const cells = line.split("|").slice(1, -1).map((c) => c.trim());
		if (cells.length < 3) continue;
		const writer = dirNames.find((d) => cells[1].includes(d));
		if (writer) out.stateWriters.set(writer, (out.stateWriters.get(writer) || 0) + 1);
	}
	// §3 工具名/命令名表：收集第一列代码名
	const sec3 = (md.match(/## 3\.[\s\S]*?(?=\n## 4\.)/) || [""])[0];
	for (const line of sec3.split("\n")) {
		if (!line.startsWith("|")) continue;
		const first = line.split("|")[1] || "";
		for (const m of first.matchAll(/`([^`]+)`/g)) {
			for (const part of m[1].split(/\s*\/\s*/)) out.registeredNames.add(part.trim());
		}
	}
	// §4 契约面表
	const sec4 = (md.match(/## 4\.[\s\S]*?(?=\n## 5\.)/) || [""])[0];
	for (const line of sec4.split("\n")) {
		if (!line.startsWith("|") || /^\|[\s:-]+\|$/.test(line)) continue;
		const cells = line.split("|").slice(1, -1).map((c) => c.trim());
		if (cells.length < 4) continue;
		const first = cells[0];
		const exports = [...cells[1].matchAll(/`([a-z0-9-]+\/[^`\s]+)`/g)].map((m) => m[1]);
		const versions = [...cells[2].matchAll(/`([A-Z][A-Z0-9_]*_API_VERSION)`/g)].map((m) => m[1]);
		out.contractRows.push({ first, exports, versions, consumers: cells[3], raw: line });
	}
	return out;
}

// ───────────────────────────── A. 用量统计 ─────────────────────────────
/** 从包源码反查 `【pi:<source>】` 标签来源 → 包目录（notifyTag 字面量 + 字面量标签）。 */
function deriveTagSources(repo) {
	const map = new Map();
	const scan = (d, re) => {
		const s = repo.surfaces.get(d);
		if (!s) return;
		for (const f of walkFiles(repo.pkgs.get(d).abs, [], false)) {
			if (!CODE_EXT.test(f)) continue;
			const src = readText(f);
			for (const m of src.matchAll(re)) if (!map.has(m[1])) map.set(m[1], d);
		}
	};
	for (const d of repo.pkgs.keys()) scan(d, /notifyTag\(\s*["']([a-z0-9-]+)["']/g);
	for (const d of repo.pkgs.keys()) scan(d, /【pi:([a-z0-9-]+)(?::[a-z0-9-]+)?】/g);
	// kit 的 batch 标签是通用抬头（ownership 里归 kit 层）
	if (!map.has("batch")) map.set("batch", "pi-plugin-kit");
	return map;
}

function emptyDayRec() {
	return {};
}
function addDay(rec, day, bucket, key, n = 1) {
	if (!day) return;
	const d = rec[day] || (rec[day] = {});
	const b = d[bucket] || (d[bucket] = {});
	bump(b, key, n);
}

/** 解析单个会话 jsonl 文本 → 按天聚合的四类事件计数（纯函数，selftest 直接调）。 */
function parseSessionText(text, ctx) {
	const days = {};
	const { toolToPkg, cliRegexes, blockMarkers } = ctx;
	const lines = text.split("\n");
	for (const raw of lines) {
		if (!raw || raw.length < 20) continue;
		const hasToolCall = raw.includes('"type":"toolCall"');
		const hasBlock = raw.includes("write blocked by write-guard") || raw.includes("write-guard: this bash command");
		const hasWarn = raw.includes("[write-guard warn:");
		const hasTag = raw.includes("【pi:");
		if (!hasToolCall && !hasBlock && !hasWarn && !hasTag) continue;
		const tm = raw.match(/"timestamp":"([^"]+)"/);
		const day = tm ? dayOf(tm[1]) : null;
		if (!day) continue;
		if (hasToolCall) {
			const re = /"type":"toolCall"[^{]{0,120}?"name":"([^"]+)"/g;
			for (const m of raw.matchAll(re)) {
				const tool = m[1];
				const pkg = toolToPkg.get(tool);
				if (pkg) addDay(days, day, "t", tool);
				if (tool === "bash") {
					const cm = raw.match(/"arguments":\{"command":"((?:[^"\\]|\\.)*)"/);
					if (cm) {
						let cmd = cm[1];
						try {
							cmd = JSON.parse(`"${cm[1]}"`);
						} catch {}
						for (const [bin, pkgDir, re2] of cliRegexes) {
							if (re2.test(cmd)) addDay(days, day, "cli", `${pkgDir}:${bin}`);
						}
					}
				}
			}
		}
		if ((hasBlock || hasWarn) && raw.includes('"role":"toolResult"')) {
			// 只认 toolResult 正文以拦截文案**开头**的（避免把引用/模板/代码搜索结果算成拦截）
			let text = "";
			let toolName = "";
			let blocks = [];
			try {
				const o = JSON.parse(raw);
				const msg = o.message || o;
				if (msg.role === "toolResult") {
					toolName = msg.toolName || "";
					blocks = Array.isArray(msg.content)
						? msg.content
						: typeof msg.content === "string"
							? [{ type: "text", text: msg.content }]
							: [];
					text = blocks.map((b) => (typeof b === "string" ? b : b?.text || "")).join("");
				}
			} catch {}
			// 只认对应工具面的拦截：write 门只挂在 write/edit，bash 面只挂在 bash（避免 bash 输出/grep 结果被当拦截）
			const isWriteBlock = text.startsWith("write blocked by write-guard") && (toolName === "write" || toolName === "edit");
			const isBashBlock = text.startsWith("write-guard: this bash command") && toolName === "bash";
			if (isWriteBlock || isBashBlock) {
				const code = classifyGuardBlock(text);
				if (code) addDay(days, day, "b", code);
			}
			// warn 是**追加在工具输出尾部**的独立 text block（`[write-guard warn: <code>] ...`），
			// 所以按块首/行首匹配而不是 startsWith 整段正文；只在 write/edit/bash 三个面认。
			if (hasWarn && (toolName === "write" || toolName === "edit" || toolName === "bash")) {
				for (const b of blocks) {
					const t = typeof b === "string" ? b : b?.text || "";
					const m = t.match(/(?:^|\n)\[write-guard warn: ([a-z_]+(?::[a-z_]+)?)\]/);
					if (m) addDay(days, day, "w", m[1]);
				}
			}
		}
		if (hasTag && (raw.includes('"role":"user"') || raw.includes('"type":"custom_message"'))) {
			const seen = new Set();
			for (const m of raw.matchAll(/【pi:([a-z0-9-]+)(?::([a-z0-9-]+))?】/g)) {
				if (seen.has(m[1])) continue;
				seen.add(m[1]);
				const pkg = ctx.tagSources.get(m[1]);
				if (pkg) addDay(days, day, "tag", pkg);
			}
		}
	}
	return days;
}

function classifyGuardBlock(text) {
	// 老/新文案都认：was never read / has not been read；changed after you read / has changed since it was read
	if (/was never read in this session|has not been read in this session/.test(text)) return "not_read";
	if (/changed after you read it|has changed since it was read|changed since/.test(text)) return "modified_since_read";
	const m = text.match(/mutates a file outside the gated tools \(([a-z_]+):/);
	if (m) return `bash_mutation:${m[1]}`;
	if (/truncat/i.test(text)) return "truncated_write";
	if (text.startsWith("write blocked by write-guard")) return "write_other";
	if (text.startsWith("write-guard: this bash command")) return "bash_other";
	return null;
}

function makeSessionCtx(repo, tagSources) {
	const toolToPkg = new Map();
	for (const [d, s] of repo.surfaces) for (const t of s.tool) if (!toolToPkg.has(t)) toolToPkg.set(t, d);
	const cliRegexes = [];
	for (const [d, s] of repo.surfaces) {
		for (const bin of s.cli) {
			// 只认「命令位置」：行首/分隔符后，允许前面有 sudo/timeout <...>/env；不再匹配 grep/sed/回显里的提及
			const re = new RegExp(
				`(?:^|[;&|(]|\\n)\\s*(?:(?:sudo|timeout|env)\\s+(?:-\\S+\\s+|\\S+=\\S+\\s+|[0-9][0-9A-Za-z.]*\\s+)*)?(?:~\\/\\.pi\\/agent\\/bin\\/|\\.?\\/)?${escRe(bin)}(?=$|[\\s;&|)])`,
			);
			cliRegexes.push([bin, d, re]);
		}
	}
	// 也统计包名当 CLI 名（pi-plugins-ecosystem 的 pi-ecosystem 已在 cli；wechat 用 pi-wechat-gateway；taskboard 已在 cli）
	return { toolToPkg, cliRegexes, tagSources };
}

function emptyFileRec(file) {
	return { size: 0, mtimeMs: 0, days: emptyDayRec() };
}

/** 增量扫描会话库：按文件 size+mtime 复用缓存，只解析近 (days+2) 天内改过的文件。 */
function scanSessions(ctx, { days, cachePath, verbose }) {
	const now = Date.now();
	const cutoff = now - (days + 2) * DAY_MS;
	const cache = (readJson(cachePath) || { version: CACHE_VERSION, files: {} });
	if (cache.version !== CACHE_VERSION) cache.files = {};
	const files = [];
	for (const dir of SESSIONS_DIR ? [SESSIONS_DIR] : []) {
		const stack = [dir];
		while (stack.length) {
			const cur = stack.pop();
			let entries;
			try {
				entries = fs.readdirSync(cur, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const e of entries) {
				const p = path.join(cur, e.name);
				if (e.isDirectory()) {
					if (e.name === "subagent-artifacts") continue; // 子代理 run 归档 = 父会话重复导出
					stack.push(p);
				} else if (e.isFile() && (e.name.endsWith(".jsonl") || e.name.endsWith(".jsonl.gz"))) {
					if (e.name.endsWith(".gz")) continue; // 历史压缩件不在窗口内
					let st;
					try {
						st = fs.statSync(p);
					} catch {
						continue;
					}
					if (st.mtimeMs < cutoff) continue;
					files.push({ p, st });
				}
			}
		}
	}
	const nextFiles = {};
	let parsed = 0;
	let reused = 0;
	let bytes = 0;
	for (const { p, st } of files) {
		const old = cache.files[p];
		if (old && old.size === st.size && old.mtimeMs === st.mtimeMs) {
			nextFiles[p] = old;
			reused++;
			continue;
		}
		let text;
		try {
			text = fs.readFileSync(p, "utf8");
		} catch {
			continue;
		}
		bytes += text.length;
		nextFiles[p] = { size: st.size, mtimeMs: st.mtimeMs, days: parseSessionText(text, ctx) };
		parsed++;
		if (verbose && parsed % 500 === 0) console.error(`[plugin-review] parsed ${parsed} files...`);
	}
	const outCache = { version: CACHE_VERSION, updatedAt: new Date().toISOString(), files: nextFiles };
	if (cachePath && !hasFlag("--no-write")) {
		fs.mkdirSync(path.dirname(cachePath), { recursive: true });
		fs.writeFileSync(cachePath + ".tmp", JSON.stringify(outCache));
		fs.renameSync(cachePath + ".tmp", cachePath);
	}
	return { files: nextFiles, stats: { totalFiles: files.length, parsed, reused, parsedMB: +(bytes / 1e6).toFixed(1) } };
}

function projectOfSessionFile(p) {
	const parent = path.basename(path.dirname(p));
	let name = parent.replace(/^--+/, "").replace(/--+$/, "");
	name = name.replace(/-/g, "/").replace(/^home\/[^/]+\//, "~/");
	if (name === "" || !name.includes("/")) return name || "(unknown)";
	return name;
}

/** 读 JSONL 账本 → 按窗口统计总行数与 kind 分布（kindField 可指定）。 */
function ledgerJsonl(file, kindField = "kind") {
	const res = { byDay: {}, kinds: {}, unparsable: 0, exists: fs.existsSync(file) };
	if (!res.exists) return res;
	const text = readText(file);
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let o;
		try {
			o = JSON.parse(line);
		} catch {
			res.unparsable++;
			continue;
		}
		const day = dayOf(o.ts || o.timestamp || o.at);
		if (!day) {
			res.unparsable++;
			continue;
		}
		const kind = String(o[kindField] || o.event || o.type || "line");
		const d = res.byDay[day] || (res.byDay[day] = { n: 0, kinds: {} });
		d.n++;
		bump(d.kinds, kind);
		bump(res.kinds, kind);
	}
	return res;
}
function windowSum(byDay, daysSet) {
	let n = 0;
	const kinds = {};
	for (const [day, v] of Object.entries(byDay || {})) {
		if (daysSet.has(day)) {
			n += v.n;
			for (const [k, c] of Object.entries(v.kinds || {})) bump(kinds, k, c);
		}
	}
	return { n, kinds };
}

function collectLedgers(repo, daySets) {
	const ledgers = new Map(); // pkgDir -> [{source, w7, w30, kinds30, note}]
	const push = (pkg, entry) => {
		const list = ledgers.get(pkg) || [];
		list.push(entry);
		ledgers.set(pkg, list);
	};
	const stateRoot = path.join(AGENT_DIR, "state");
	const addJsonl = (pkg, label, file, kindField) => {
		const l = ledgerJsonl(file, kindField);
		if (!l.exists) return;
		const w7 = windowSum(l.byDay, daySets[7]);
		const w30 = windowSum(l.byDay, daySets[30]);
		push(pkg, { source: label, w7: w7.n, w30: w30.n, kinds30: w30.kinds, note: `${file.replace(HOME, "~")}（窗口外累计 ${sumObj(l.kinds)} 行${l.unparsable ? `；不可解析 ${l.unparsable}` : ""}）` });
	};
	// pi-auto：audit.log + 轮转件
	for (const f of [path.join(stateRoot, "auto", "audit.log"), ...listGlob(path.dirname(path.join(stateRoot, "auto")), /^audit\.log\./)]) {
		addJsonl("pi-auto", `auto/${path.basename(f)}`, f, "kind");
	}
	addJsonl("pi-agent-handoff", "handoff/audit.log", path.join(stateRoot, "agent-handoff", "audit.log"), "event");
	addJsonl("pi-peer-agent", "session-spawn/audit.log", path.join(stateRoot, "session-spawn", "audit.log"), "source");
	addJsonl("pi-reload-queue", "reload-queue/audit.log", path.join(stateRoot, "reload-queue", "audit.log"), "kind");

	// mailbox logs
	const mbLogs = path.join(AGENT_DIR, "mailbox", "logs");
	for (const [name, label] of [[ "delivered.log", "mailbox/delivered.log" ], [ "dropped.log", "mailbox/dropped.log" ], [ "requeued.log", "mailbox/requeued.log" ], [ "error.log", "mailbox/error.log" ]]) {
		const l = ledgerJsonl(path.join(mbLogs, name), "kind");
		if (!l.exists) continue;
		const w7 = countLinesInWindow(l.byDay, daySets[7]);
		const w30 = countLinesInWindow(l.byDay, daySets[30]);
		const alt = ledgerJsonlText(path.join(mbLogs, name));
		push("pi-mailbox", { source: label, w7: alt.w7, w30: alt.w30, kinds30: alt.kinds30, note: `${path.join(mbLogs, name).replace(HOME, "~")}（JSONL 解析出 ${w7}/${w30}）` });
	}
	// wechat gateway.log
	{
		const f = path.join(HOME, ".pi", "wechat", "gateway.log");
		const l = ledgerJsonl(f, "kind");
		if (l.exists) {
			const w7 = windowSum(l.byDay, daySets[7]);
			const w30 = windowSum(l.byDay, daySets[30]);
			push("pi-wechat-gateway", { source: "wechat/gateway.log", w7: w7.n, w30: w30.n, kinds30: w30.kinds, note: f.replace(HOME, "~") });
		}
	}
	// session-integrity 状态快照（无事件日志 → 只给存量）
	{
		const root = path.join(AGENT_DIR, "session-integrity");
		if (fs.existsSync(root)) {
			const cnt = (sub) => {
				try {
					return fs.readdirSync(path.join(root, sub)).length;
				} catch {
					return 0;
				}
			};
			const owners = cnt("owners"), claims = cnt("claims"), conflicts = cnt("conflicts");
			push("pi-session-integrity", { source: "state snapshot", w7: 0, w30: 0, kinds30: {}, note: `owners=${owners} claims=${claims} conflicts=${conflicts}（存量快照，非窗口事件；无事件日志）` });
		}
	}
	// taskboard board.db（node:sqlite，只读）
	{
		const db = path.join(stateRoot, "taskboard", "board.db");
		if (fs.existsSync(db)) {
			try {
				const { DatabaseSync } = require("node:sqlite");
				const con = new DatabaseSync(db, { readOnly: true });
				const cut30 = new Date(Date.now() - 30 * DAY_MS).toISOString();
				const cut7 = new Date(Date.now() - 7 * DAY_MS).toISOString();
				const q = (sql, ...args) => con.prepare(sql).get(...args)?.c ?? 0;
				const tasks30 = q("select count(*) c from tasks where created_at >= ?", cut30);
				const tasks7 = q("select count(*) c from tasks where created_at >= ?", cut7);
				const ev30 = q("select count(*) c from events where ts >= ?", cut30);
				const ev7 = q("select count(*) c from events where ts >= ?", cut7);
				con.close();
				push("pi-taskboard", { source: "taskboard/board.db", w7: ev7 + tasks7, w30: ev30 + tasks30, kinds30: { events30: ev30, tasksCreated30: tasks30 }, note: `${db.replace(HOME, "~")}（events + tasks.created_at）` });
			} catch (e) {
				push("pi-taskboard", { source: "taskboard/board.db", w7: 0, w30: 0, kinds30: {}, note: `读取失败：${e.message}` });
			}
		}
	}
	return ledgers;
}
function listGlob(dir, re) {
	try {
		return fs.readdirSync(dir).filter((f) => re.test(f)).map((f) => path.join(dir, f));
	} catch {
		return [];
	}
}
function countLinesInWindow(byDay, daysSet) {
	let n = 0;
	for (const [day, v] of Object.entries(byDay || {})) if (daysSet.has(day)) n += v.n;
	return n;
}
/** 非 JSON line 的文本日志（mailbox 某些日志是纯文本行带 ISO 时间）→ 逐行正则取日期。 */
function ledgerJsonlText(file) {
	const out = { w7: 0, w30: 0, kinds30: {} };
	if (!fs.existsSync(file)) return out;
	const days30 = new Set(daysAgo(30));
	const days7 = new Set(daysAgo(7));
	for (const line of readText(file).split("\n")) {
		if (!line.trim()) continue;
		const m = line.match(/"(?:ts|timestamp)":"([^"]+)"/) || line.match(/^(\d{4}-\d{2}-\d{2})/);
		const day = m ? (m[1].length === 10 ? m[1] : dayOf(m[1])) : null;
		if (!day) continue;
		if (days30.has(day)) {
			out.w30++;
			if (line.includes('"kind":"')) {
				const k = line.match(/"kind":"([^"]+)"/)?.[1] || "line";
				bump(out.kinds30, k);
			}
		}
		if (days7.has(day)) out.w7++;
	}
	return out;
}

function aggregateUsage(repo, ctx, { cachePath, days, verbose }) {
	const daySets = Object.fromEntries(WINDOWS.map((w) => [w, new Set(daysAgo(w))]));
	const scan = scanSessions(ctx, { days: Math.max(days, 30), cachePath, verbose });
	const ledgers = collectLedgers(repo, daySets);
	const perPkg = new Map();
	for (const d of repo.pkgs.keys()) {
		perPkg.set(d, {
			dir: d,
			display: repo.registry.get(d)?.project || repo.pkgs.get(d).name,
			tools: {}, tags: {}, cli: {}, blocks: {}, warns: {},
			w: Object.fromEntries(WINDOWS.map((w) => [w, 0])),
			sessions: Object.fromEntries(WINDOWS.map((w) => [w, new Set()])),
			projects: Object.fromEntries(WINDOWS.map((w) => [w, new Map()])),
			daysSeen: new Set(),
			ledger: ledgers.get(d) || [],
		});
	}
	for (const [file, rec] of Object.entries(scan.files)) {
		const project = projectOfSessionFile(file);
		for (const [day, buckets] of Object.entries(rec.days || {})) {
			const inW = {};
			for (const w of WINDOWS) inW[w] = daySets[w].has(day);
			if (!inW[30]) continue;
			const touch = (pkg, bucket, key, n = 1) => {
				const m = perPkg.get(pkg);
				if (!m) return;
				const all =
					bucket === "t" ? m.tools : bucket === "tag" ? m.tags : bucket === "cli" ? m.cli : bucket === "b" ? m.blocks : m.warns;
				bump(all, key, n);
				if (inW[30]) m.daysSeen.add(day);
				for (const w of WINDOWS) if (inW[w]) m.w[w] += n;
				if (inW[30]) m.sessions[30].add(file);
				if (inW[7]) m.sessions[7].add(file);
			};
			for (const [tool, n] of Object.entries(buckets.t || {})) touch(ctx.toolToPkg.get(tool), "t", tool, n);
			for (const [pkg, n] of Object.entries(buckets.tag || {})) touch(pkg, "tag", pkg, n);
			for (const [key, n] of Object.entries(buckets.cli || {})) {
				const pkg = key.split(":")[0];
				const bin = key.slice(pkg.length + 1);
				touch(pkg, "cli", bin, n);
			}
			for (const [code, n] of Object.entries(buckets.b || {})) touch("pi-file-write-guard", "b", code, n);
			for (const [code, n] of Object.entries(buckets.w || {})) touch("pi-file-write-guard", "w", code, n);
		}
	}
	// 项目分布（复用 per-file 事件是否存在，另起一遍轻量计算）
	for (const [file, rec] of Object.entries(scan.files)) {
		const project = projectOfSessionFile(file);
		for (const [day, buckets] of Object.entries(rec.days || {})) {
			if (!daySets[30].has(day)) continue;
			const pkgsToday = new Set();
			for (const tool of Object.keys(buckets.t || {})) {
				const p = ctx.toolToPkg.get(tool);
				if (p) pkgsToday.add(p);
			}
			for (const p of Object.keys(buckets.tag || {})) pkgsToday.add(p);
			for (const p of Object.keys(buckets.cli || {})) pkgsToday.add(p.split(":")[0]);
			if (Object.keys(buckets.b || {}).length || Object.keys(buckets.w || {}).length) pkgsToday.add("pi-file-write-guard");
			for (const p of pkgsToday) {
				const m = perPkg.get(p);
				if (!m) continue;
				const mp = m.projects[30];
				mp.set(project, (mp.get(project) || 0) + 1);
			}
		}
	}
	for (const m of perPkg.values()) {
		m.sessionCount = Object.fromEntries(WINDOWS.map((w) => [w, m.sessions[w].size]));
		m.projectCount = m.projects[30].size;
		m.topProjects = [...m.projects[30].entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([k, v]) => `${k}(${v})`);
		m.daysSeenCount = m.daysSeen.size;
		delete m.sessions;
	}
	return { perPkg, stats: { ...scan.stats, cachePath }, daySets };
}

// ───────────────────────────── B. 结构评估 ─────────────────────────────
function extractImports(src) {
	const out = [];
	// from "x" / import "x" / import("x") / require("x")
	const re = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["']([^"']+)["']/g;
	for (const m of src.matchAll(re)) out.push(m[1]);
	return out;
}
const HOST_PROVIDED = new Set([
	"@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui",
	"@mariozechner/pi-agent-core", "@mariozechner/pi-ai", "@mariozechner/pi-coding-agent", "@mariozechner/pi-tui",
	"@sinclair/typebox", "typebox",
]);
const NODE_BUILTINS = new Set(["assert","buffer","child_process","cluster","console","constants","crypto","dgram","diagnostics_channel","dns","domain","events","fs","http","http2","https","inspector","module","net","os","path","perf_hooks","process","punycode","querystring","readline","repl","stream","string_decoder","timers","tls","trace_events","tty","url","util","v8","vm","wasi","worker_threads","zlib","node:test","node:sqlite"]);

function portabilityErrorSummary(e) {
	const lines = (text) => String(text ?? "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
	const pickLine = (ls) => ls.find((l) => /^(?:Error|TypeError|SyntaxError|RangeError|ReferenceError):|Cannot find module|\b(?:ENOENT|EACCES|ETIMEDOUT)\b/.test(l)) || ls[0];
	const detail = pickLine(lines(e?.stderr)) || pickLine(lines(e?.message ?? e)) || "unknown error";
	const tag = e?.status != null ? `status=${e.status}` : e?.code ? `code=${e.code}` : "error";
	return `${tag}: ${detail}`.slice(0, 200);
}

function analyzeStructure(repo, { skipPortability = false, fixtureRoot = null, portabilityScript = null } = {}) {
	const repoRoot = repo.repoRoot;
	const dirNames = [...repo.pkgs.keys()];
	// 1) 全仓 import 扫描（包源码，排除 test）
	const importMap = new Map(); // dir -> Map(specifier -> count)
	const scanFiles = new Map(); // dir -> [rel files]
	for (const d of dirNames) {
		const ip = new Map();
		const files = [];
		for (const f of walkFiles(repo.pkgs.get(d).abs, [], true)) {
			if (!CODE_EXT.test(f)) continue;
			files.push(path.relative(repo.pkgs.get(d).abs, f));
			if (path.basename(f).startsWith("contract-check")) continue;
			for (const spec of extractImports(readText(f))) ip.set(spec, (ip.get(spec) || 0) + 1);
		}
		importMap.set(d, ip);
		scanFiles.set(d, files);
	}
	const nameToDir = new Map(dirNames.map((d) => [repo.pkgs.get(d).name, d]));
	const resolveWs = (spec) => {
		if (spec.startsWith(".")) return null;
		for (const [name, d] of nameToDir) {
			if (spec === name) return { d, sub: "." };
			if (spec.startsWith(name + "/")) return { d, sub: "./" + spec.slice(name.length + 1) };
		}
		return null;
	};
	// 消费者矩阵：pkg -> subpath -> Set(consumer dir)
	const consumers = new Map(dirNames.map((d) => [d, new Map()]));
	const inbound = new Map(dirNames.map((d) => [d, new Set()]));
	for (const [d, ip] of importMap) {
		for (const spec of ip.keys()) {
			const hit = resolveWs(spec);
			if (!hit || hit.d === d) continue;
			inbound.get(hit.d).add(d);
			const map = consumers.get(hit.d);
			const set = map.get(hit.sub) || new Set();
			set.add(d);
			map.set(hit.sub, set);
		}
	}
	// 仓内其他位置（scripts/tools/tests/其他包的 test）对 npm 包名的引用
	const allRepoFiles = walkFiles(repoRoot, [], false).filter((f) => /\.(?:ts|tsx|mjs|cjs|js|sh|json)$/.test(f) && !f.includes("/node_modules/") && !f.includes("/.git/"));
	const repoRefs = new Map(); // pkg -> subpath -> Set(rel path)
	for (const f of allRepoFiles) {
		const rel = path.relative(repoRoot, f);
		const src = readText(f);
		for (const [name, d] of nameToDir) {
			const re = new RegExp(`(?:["'\`]|^|\\s)${escRe(name)}(/[A-Za-z0-9_./-]+)?["'\`]`, "g");
			for (const m of src.matchAll(re)) {
				const sub = m[1] ? "./" + m[1].replace(/^\//, "") : m[1] === undefined ? "." : null;
				if (!sub) continue;
				// 只看 import/require/exec 附近，避免 summary 文字里的包名误算
				const around = src.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40);
				if (!/import|from\s|require\(|node\s|pi\s+-e|workspace|include|exclude/.test(around)) continue;
				const map = repoRefs.get(d) || new Map();
				const set = map.get(sub) || new Set();
				set.add(rel);
				map.set(sub, set);
				repoRefs.set(d, map);
			}
		}
	}
	// 2) 重复实现候选：kit 叶子函数 + 已登记的双实现 resolver
	const dupCandidates = [];
	const helperDef = /(?:export\s+)?function\s+(writeJsonAtomic|rotateLogUnique|rotateLog|workspaceExpand|expandHome|pidAlive|procStart|resolveHubEndpoint|mailboxRoot|resolveHubTarget)\s*\(/g;
	for (const d of dirNames) {
		for (const rel of scanFiles.get(d)) {
			if (rel.endsWith(".d.mts") || rel.endsWith(".d.ts")) continue; // 声明文件不是实现
			const f = path.join(repo.pkgs.get(d).abs, rel);
			const src = readText(f);
			// 薄包装（委托 kit）：函数体只有 `return <import>(…)` 一行 → 不是重复实现
			const thinWrapper = new Set();
			if (/from\s+["']pi-plugin-kit["']/.test(src)) {
				for (const mm of src.matchAll(/function\s+(\w+)\s*\([^)]*\)[^{]*\{[\s\n]*return\s+\w+\s*\(/g)) thinWrapper.add(mm[1]);
			}
			for (const m of src.matchAll(helperDef)) {
				const name = m[1];
				if (thinWrapper.has(name)) continue;
				// 允许的登记口径：kit 自己是真源；mailbox 的 contract.mjs / log.mjs（唯一名轮转不进 kit，零依赖契约出口）是白名单；
				// ownership §4/§5 记明的双实现（hub resolver、wechat mailboxRoot、taskboard expandHome/resolveHubEndpoint、peer-agent 只读名册）不报警
				const allowed =
					d === "pi-plugin-kit" ||
					(d === "pi-mailbox" && ["src/contract.mjs", "src/presence.mjs", "src/paths.mjs", "src/log.mjs"].includes(rel)) ||
					(d === "pi-wechat-gateway" && rel === "src/config.ts") ||
					(d === "pi-taskboard" && (rel === "src/boot.mjs" || rel === "src/paths.mjs" || rel === "src/pump.mjs")) ||
					(d === "pi-peer-agent" && rel === "src/state.mjs") ||
					(d === "pi-agent-handoff" && rel === "src/providers/hub.ts") ||
					(d === "pi-peer-agent" && rel === "src/transports/hub.mjs") ||
					(d === "pi-hub-status" && rel === "src/status.ts") ||
					// G5 `hub-endpoint` 唯一 owner：`resolveHubEndpoint` 只在 L1 库 `pi-hub-client`，不是重复实现候选
					(d === "pi-hub-client" && rel === "index.mjs");
				if (!allowed) dupCandidates.push(`${d}/${rel}:${name}`);
			}
		}
	}
	// 3) globalThis 符号：按 Symbol.for("...") 在源码里的出现归属
	const symbols = new Map(); // key -> Set(dir)
	for (const d of dirNames) {
		for (const rel of scanFiles.get(d)) {
			const src = readText(path.join(repo.pkgs.get(d).abs, rel));
			for (const m of src.matchAll(/Symbol\.for\(\s*["']([^"']+)["']\s*\)/g)) {
				const set = symbols.get(m[1]) || new Set();
				set.add(d);
				symbols.set(m[1], set);
			}
		}
	}
	// 4) portability 机检（复用既有判据，不重写）
	let portability = null;
	if (!skipPortability) {
		const script =
			portabilityScript ||
			process.env.PI_PLUGIN_REVIEW_PORTABILITY_SCRIPT?.trim() ||
			path.join(repoRoot, "scripts", "check-portability.mjs");
		try {
			portability = JSON.parse(
				execFileSync(process.execPath, [script, "--json"], {
					encoding: "utf8",
					timeout: 600_000,
					maxBuffer: 32 * 1024 * 1024,
					cwd: repoRoot,
					stdio: ["ignore", "pipe", "pipe"],
				}),
			);
		} catch (e) {
			portability = { error: portabilityErrorSummary(e), results: [] };
		}
	}
	const portByDir = new Map(((portability && portability.results) || []).map((r) => [r.dir, r]));

	// 5) 逐包评估
	const results = [];
	for (const d of dirNames) {
		const info = repo.pkgs.get(d);
		const s = repo.surfaces.get(d);
		const reg = repo.registry.get(d) || {};
		const ip = importMap.get(d);
		const wsDeps = Object.keys(info.deps).filter((n) => nameToDir.has(n));
		const wsDepVersions = wsDeps.map((n) => ({ name: n, spec: info.deps[n], actual: repo.pkgs.get(nameToDir.get(n)).version }));
		const importsWs = [];
		const bareUndeclared = [];
		const relEscape = [];
		for (const spec of ip.keys()) {
			const hit = resolveWs(spec);
			if (hit && hit.d !== d) importsWs.push(spec);
			else if (!spec.startsWith(".") && !spec.startsWith("node:") && !NODE_BUILTINS.has(spec) && !nameToDir.has(spec.split("/")[0])) {
				const rootName = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
				if (!HOST_PROVIDED.has(rootName) && !(rootName in info.deps) && !(rootName in info.optionalDeps)) bareUndeclared.push(spec);
			}
		}
		// 相对 import 逃出包根（静态）
		for (const rel of scanFiles.get(d)) {
			const f = path.join(info.abs, rel);
			const src = readText(f);
			for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["'](\.[^"']+)["']/g)) {
				const target = path.resolve(path.dirname(f), m[1]);
				if (!target.startsWith(info.abs + path.sep) && target !== info.abs) relEscape.push(`${rel} -> ${m[1]}`);
			}
		}
		// 文档覆盖（README 主题）
		const readme = readText(path.join(info.abs, "README.md"));
		const topics = {
			install: /安装|install/i.test(readme),
			usage: /用法|usage|命令|CLI|入口|what it|怎么用/i.test(readme),
			env: /环境变量|配置|configuration|env/i.test(readme),
			limits: /限制|边界|不做|非目标|limit|known limitation|what it blocks|escape/i.test(readme),
			troubleshoot: /排障|troubleshoot|失败看哪里|已知限制|limitation/i.test(readme),
		};
		const missingTopics = Object.entries(topics).filter(([, v]) => !v).map(([k]) => k);
		const hasReadme = fs.existsSync(path.join(info.abs, "README.md"));
		const hasChangelog = fs.existsSync(path.join(info.abs, "CHANGELOG.md"));
		const hasLicense = fs.existsSync(path.join(info.abs, "LICENSE"));
		const filesMissing = [];
		if (!info.files.includes("README.md")) filesMissing.push("README.md(未进 files)");
		if (!info.files.includes("CHANGELOG.md")) filesMissing.push("CHANGELOG.md(未进 files)");
		if (!info.files.includes("LICENSE")) filesMissing.push("LICENSE(未进 files)");
		// 文档 §4 登记过的出口 = 有意对外面（含仓外消费方），不算零消费候选
		const documentedSubpaths = (sub) =>
			repo.ownership.contractRows.some((row) => row.raw.includes(`${info.name}${sub.slice(1)}`) || row.raw.includes(sub));
		// API 边界：exports 子路径 ↔ 消费者
		const exportKeys = Object.keys(info.exports);
		const apiSurface = [];
		for (const key of exportKeys) {
			const pkgConsumers = consumers.get(d).get(key) || new Set();
			const refConsumers = repoRefs.get(d)?.get(key) || new Set();
			const remote = new Set([...pkgConsumers, ...refConsumers]);
			const isSynthetic = key === "./package.json";
			apiSurface.push({
				subpath: key,
				target: typeof info.exports[key] === "string" ? info.exports[key] : JSON.stringify(info.exports[key]),
				consumers: [...remote].sort(),
				consumerCount: remote.size,
				zeroConsumerCandidate: !isSynthetic && remote.size === 0 && key !== "." && !key.endsWith(".json") && !documentedSubpaths(key),
			});
		}
		// export *
		const exportStars = [];
		for (const rel of scanFiles.get(d)) {
			const src = readText(path.join(info.abs, rel));
			if (/^\s*export\s+\*\s+from/m.test(src)) exportStars.push(rel);
		}
		// 版本常量
		const versionConsts = [];
		for (const rel of scanFiles.get(d)) {
			const src = readText(path.join(info.abs, rel));
			for (const m of src.matchAll(/\b(?:export\s+)?const\s+([A-Z][A-Z0-9_]*_API_VERSION)\s*=/g)) if (!versionConsts.includes(m[1])) versionConsts.push(m[1]);
		}
		// 多 handler 事件重叠
		const eventOverlap = [];
		const pkgEvents = [...(s?.event || [])];
		// 从全仓 registration 反查每个事件被几个包监听
		const eventOwnerPkgs = new Map();
		for (const [dd, ss] of repo.surfaces) for (const ev of ss.event) {
			const set = eventOwnerPkgs.get(ev) || new Set();
			set.add(dd);
			eventOwnerPkgs.set(ev, set);
		}
		for (const ev of pkgEvents) {
			const owners = eventOwnerPkgs.get(ev);
			if (!owners || owners.size <= 1) continue;
			// 已在 docs/ownership.md §1 登记全部 handler 包 ⇒ 多 handler 是有意共管，不报；只报未登记的共管
			const documented = repo.ownership.eventOwners.get(ev) || new Set();
			if ([...owners].every((o) => documented.has(o))) continue;
			eventOverlap.push(`${ev}(${owners.size} 包共管未登记)`);
		}
		// ownership 注册名覆盖（ownership 表允许写前缀 + 后缀别名的简写，如 session-guard + -check）
		const regNames = [...(s?.tool || []), ...(s?.command || [])];
		const unownedNames = regNames.filter((n) => !repo.ownership.registeredNames.has(n) && ![...repo.ownership.registeredNames].some((b) => n.startsWith(b + "-")));
		const p = portByDir.get(d);
		results.push({
			dir: d,
			project: reg.project || info.name,
			origin: reg.origin || "",
			npm: info.name,
			version: info.version,
			surfaces: {
				tool: [...(s?.tool || [])],
				command: [...(s?.command || [])],
				event: [...(s?.event || [])],
				cli: [...(s?.cli || [])],
				provider: [...(s?.provider || [])],
				skill: [...(s?.skill || [])],
			},
			selfContained: {
				portability: p ? { files: p.files, codeFiles: p.codeFiles, problems: p.problems || [], caveats: p.caveats || [], tarballBytes: p.tarball?.bytes } : null,
				wasmDep: null,
				wsDeps: wsDepVersions.map((x) => `${x.name}@${x.spec}${x.spec.replace(/^\^/, "") === x.actual ? "" : `(实际 ${x.actual})`}`),
				badWsDepRanges: wsDepVersions.filter((x) => !/^\^\d+\.\d+\.\d+$/.test(x.spec)).map((x) => x.name),
				hasReadme,
				readmeChars: readme.length,
				missingTopics,
				hasChangelog,
				hasLicense,
				filesMissing,
				relEscape,
				bareUndeclared: uniq(bareUndeclared),
			},
			coupling: {
				wsDeps,
				importsWs: uniq(importsWs),
				wsDepUnused: wsDeps.filter((n) => !importsWs.some((sp) => sp === n || sp.startsWith(n + "/"))),
				wsImportedUndeclared: uniq(importsWs.filter((sp) => !wsDeps.some((n) => sp === n || sp.startsWith(n + "/")))),
				inbound: [...(inbound.get(d) || [])].sort(),
				dupCandidates: dupCandidates.filter((x) => x.startsWith(d + "/")),
				symbols: [...symbols.entries()].filter(([, set]) => set.has(d)).map(([k, set]) => `${k}（涉及 ${set.size} 包）`),
			},
			responsibility: {
				surfaceCounts: { tool: s?.tool.size || 0, command: s?.command.size || 0, event: s?.event.size || 0, provider: s?.provider.size || 0, cli: s?.cli.size || 0, skill: s?.skill.size || 0 },
				stateWriters: repo.ownership.stateWriters.get(d) || 0,
				eventOverlap: uniq(eventOverlap),
				unownedNames,
				noSurface: s?.rows.every((r) => r.status === "no-surface") || false,
			},
			apiBoundary: {
				exports: apiSurface,
				exportStars: uniq(exportStars),
				versionConsts: uniq(versionConsts),
				providerSymbols: [...(s?.provider || [])],
			},
		});
	}
	// 跨包 findings 汇总
	const findings = [];
	if (portability?.error) findings.push({ sev: "P2", pkg: "(repo)", dim: "自包含/portability 门", msg: `check-portability 执行失败（跳过本维度）：${portability.error}` });
	for (const r of results) {
		const sc = r.selfContained;
		if (sc.portability?.problems?.length) findings.push({ sev: "P1", pkg: r.dir, dim: "自包含", msg: `portability 机检问题 ${sc.portability.problems.length} 条：${sc.portability.problems.slice(0, 2).join("; ")}` });
		if (!sc.hasReadme) findings.push({ sev: "P1", pkg: r.dir, dim: "自包含/文档", msg: "缺 README.md" });
		else if (sc.missingTopics.length) findings.push({ sev: "P2", pkg: r.dir, dim: "自包含/文档", msg: `README 未覆盖主题：${sc.missingTopics.join(", ")}` });
		if (sc.filesMissing.length) findings.push({ sev: "P2", pkg: r.dir, dim: "自包含/发布面", msg: `package.json files 缺：${sc.filesMissing.join(", ")}` });
		if (sc.bareUndeclared.length) findings.push({ sev: "P1", pkg: r.dir, dim: "自包含/依赖", msg: `未声明的裸 import：${sc.bareUndeclared.slice(0, 3).join(", ")}` });
		if (sc.relEscape.length) findings.push({ sev: "P1", pkg: r.dir, dim: "自包含/边界", msg: `相对 import 逃出包根 ${sc.relEscape.length} 处` });
		if (sc.badWsDepRanges.length) findings.push({ sev: "P2", pkg: r.dir, dim: "耦合/版本", msg: `workspace 依赖未用 caret 范围（^x.y.z）：${sc.badWsDepRanges.join(", ")}` });
		if (r.coupling.wsImportedUndeclared.length) findings.push({ sev: "P1", pkg: r.dir, dim: "耦合", msg: `import 了未声明的 workspace 包：${r.coupling.wsImportedUndeclared.join(", ")}` });
		if (r.coupling.wsDepUnused.length) findings.push({ sev: "P2", pkg: r.dir, dim: "耦合", msg: `声明了但源码未 import 的 workspace 依赖：${r.coupling.wsDepUnused.join(", ")}` });
		if (r.coupling.dupCandidates.length) findings.push({ sev: "P1", pkg: r.dir, dim: "耦合/重复实现", msg: `未登记的重复实现候选：${r.coupling.dupCandidates.join(", ")}` });
		if (r.responsibility.unownedNames.length) findings.push({ sev: "P2", pkg: r.dir, dim: "职责/文档", msg: `注册名未进 docs/ownership.md §3：${r.responsibility.unownedNames.slice(0, 6).join(", ")}${r.responsibility.unownedNames.length > 6 ? "…" : ""}` });
		if (r.responsibility.eventOverlap.length) findings.push({ sev: "P2", pkg: r.dir, dim: "职责/事件重叠", msg: `多包共管事件：${uniq(r.responsibility.eventOverlap).join(", ")}` });
		for (const e of r.apiBoundary.exports) {
			if (e.zeroConsumerCandidate) findings.push({ sev: "P2", pkg: r.dir, dim: "API 边界", msg: `export 子路径零消费方（候选收窄/摘除）：${e.subpath}` });
		}
		if (r.apiBoundary.exportStars.length) findings.push({ sev: "P2", pkg: r.dir, dim: "API 边界", msg: `包内存在 export *：${r.apiBoundary.exportStars.join(", ")}` });
		// 契约出口有文档 §4 登记却缺版本常量（只对 *_API_VERSION 列明的行提示）
		if (r.apiBoundary.providerSymbols.length && !r.apiBoundary.versionConsts.length) {
			// provider symbol 的版本常量由实现文件声明；无版本常量则提示
			findings.push({ sev: "P2", pkg: r.dir, dim: "API 边界", msg: `有 provider 符号但未发现 *_API_VERSION 常量：${r.apiBoundary.providerSymbols.join(", ")}` });
		}
	}
	// §4 契约表 ↔ exports 对拍（文档登记出口 vs package.json exports）
	const documentedExports = new Set();
	for (const row of repo.ownership.contractRows) for (const e of row.exports) documentedExports.add(e);
	for (const r of results) {
		for (const e of r.apiBoundary.exports) {
			if (e.subpath === "." || e.subpath.endsWith(".json")) continue;
			const full = `${r.npm}${e.subpath.slice(1)}`;
			const short = `${r.dir}${e.subpath.slice(1)}`;
			if (!documentedExports.has(full) && !documentedExports.has(short)) {
				findings.push({ sev: "P2", pkg: r.dir, dim: "API 边界/文档", msg: `exports 子路径未在 ownership.md §4 登记：${e.subpath}` });
			}
		}
	}
	return { results, findings, symbols: [...symbols.entries()].map(([k, set]) => ({ symbol: k, pkgs: [...set].sort() })), portability };
}

// ───────────────────────────── 优化建议（启发式，逐条带证据） ─────────────────────────────
function buildUsageFindings(repo, usage) {
	const out = [];
	for (const [d, m] of usage.perPkg) {
		const total30 = m.w[30] || 0;
		const total7 = m.w[7] || 0;
		const ledger30 = m.ledger.reduce((a, l) => a + (l.w30 || 0), 0);
		const blocks = sumObj(m.blocks);
		const hasSurface = (m.tools && Object.keys(m.tools).length) || (m.cli && Object.keys(m.cli).length) || (m.tags && Object.keys(m.tags).length);
		const pkg = repo.pkgs.get(d);
		const isLib = ["pi-plugin-kit", "mcp-stdio-server"].includes(d);
		if (isLib) continue;
		if (total30 === 0 && ledger30 === 0) {
			// 只有斜杠命令/无账本且没有会话工具可达面 ⇒ 属于诚实盲区，不给「候选退役」结论
			const reachable = (m.tools && Object.keys(m.tools).length) || (m.cli && Object.keys(m.cli).length) || (m.tags && Object.keys(m.tags).length);
			if (!reachable && !(pkg && Object.keys(m.tools || {}).length) && m.ledger.length === 0) {
				const toolSurfaces = repo.surfaces.get(d)?.tool?.size || 0;
				if (toolSurfaces === 0) {
					out.push({ sev: "P3", pkg: d, kind: "不可测盲区", msg: "只有斜杠命令/快捷键且无账本：会话 jsonl 里无信号，无法从现有数据判断是否使用（要统计需加轮转事件日志）" });
					continue;
				}
			}
			out.push({ sev: "P2", pkg: d, kind: "零信号", msg: "近 30 天无会话/账本信号：候选退役，或补可观测遥测" });
			continue;
		}
		if (total30 > 0 && total7 === 0) out.push({ sev: "P2", pkg: d, kind: "近 7 天静默", msg: `30d 有 ${total30} 次但 7d 为 0：观察是否已被替代/退役候选` });
		// 失败/块比例
		const errish = blocks + (m.blocks ? sumObj(m.blocks) : 0);
		if (blocks >= 10) {
			const top = topKinds(m.blocks, 3);
			const ratio = total30 ? Math.round((blocks / total30) * 100) : 0;
			out.push({ sev: blocks / Math.max(1, total30) > 0.25 ? "P1" : "P2", pkg: "pi-file-write-guard", kind: "拦截热点", msg: `30d 拦截 ${blocks} 次（占该包信号 ${ratio}%）：${top}；优先查占比最高的 code 是否误报/可降 warn` });
		}
		// 单项目集中度
		if (m.projectCount === 1 && m.daysSeenCount >= 3 && total30 >= 20) {
			out.push({ sev: "P2", pkg: d, kind: "使用集中", msg: `全部信号集中在单项目 ${m.topProjects[0]}（30d ${total30} 次）：可考虑项目级配置/或确认通用性` });
		} else if (m.topProjects[0] && total30 >= 50) {
			const [name, n] = [m.topProjects[0].slice(0, m.topProjects[0].lastIndexOf("(")), Number((m.topProjects[0].match(/\((\d+)\)$/) || [])[1] || 0)];
			if (n / total30 >= 0.8) out.push({ sev: "P2", pkg: d, kind: "使用集中", msg: `≥80% 信号来自 ${name}（${n}/${total30}）：可考虑项目级配置` });
		}
		// 遥测断层：有工具调用但账本 0
		if ((m.tools && Object.keys(m.tools).length) && !isLib && ledger30 === 0 && m.ledger.length === 0 && !["context-meter", "pi-undo", "web-search", "pi-session-integrity"].includes(d)) {
			out.push({ sev: "P2", pkg: d, kind: "遥测缺口", msg: "有会话工具调用但无账本可统计（建议补轮转 JSONL 事件日志）" });
		}
		// tool 顶层单一：某工具占 90%+ 且总量高
		const toolEntries = Object.entries(m.tools || {}).sort((a, b) => b[1] - a[1]);
		if (toolEntries.length > 1 && total30 >= 30 && toolEntries[0][1] / total30 >= 0.9) {
			out.push({ sev: "P2", pkg: d, kind: "热点工具", msg: `${toolEntries[0][0]} 占该包信号 ${Math.round((toolEntries[0][1] / total30) * 100)}%（${toolEntries[0][1]}/${total30}）：优先优化该入口的成本/文案/超时默认值` });
		}
	}
	// 同一 pkg 的多条合并去重（pi-file-write-guard 可能被多次 push）
	const seen = new Set();
	return out.filter((f) => {
		const k = `${f.pkg}|${f.kind}`;
		if (seen.has(k)) return false;
		seen.add(k);
		return true;
	});
}

// ───────────────────────────── 报告 ─────────────────────────────
function renderReport(repo, usage, structure, usageFindings, meta) {
	const L = [];
	const today = dayOf(new Date().toISOString());
	L.push(`# 自研插件定期体检（用量 + 结构）— ${today}`);
	L.push("");
	L.push(`> 机制：\`node scripts/plugin-review.mjs\`（每周 timer 触发；只读）。窗口 7d/30d；会话扫描 ${usage.stats.totalFiles} 个文件（复用缓存 ${usage.stats.reused}，新解析 ${usage.stats.parsed}，${usage.stats.parsedMB} MB）。`);
	L.push(`> 报告目录：\`${meta.reportDir}\`（\`latest.md\` + \`latest.json\`）。本文件由脚本生成，改判据请改脚本并跑 \`--selftest\`。`);
	L.push("");
	// 结论
	const pkgs = [...usage.perPkg.keys()];
	const active30 = [...usage.perPkg.values()].filter((m) => m.w[30] > 0 || m.ledger.some((l) => l.w30 > 0)).map((m) => m.dir);
	const dormant = [...usage.perPkg.values()].filter((m) => m.w[30] === 0 && !m.ledger.some((l) => l.w30 > 0)).map((m) => m.dir);
	const p1 = [...usageFindings, ...structure.findings].filter((f) => f.sev === "P1");
	const p2 = [...usageFindings, ...structure.findings].filter((f) => f.sev === "P2");
	const p3 = [...usageFindings, ...structure.findings].filter((f) => f.sev === "P3");
	L.push("## 0. 一页结论");
	L.push(`- 包数：${pkgs.length}；近 30d 有信号：${active30.length}（${active30.join(", ") || "无"}）；零信号：${dormant.length}（${dormant.join(", ") || "无"}）。`);
	L.push(`- 待处理建议：P1 ${p1.length} 条 / P2 ${p2.length} 条 / P3(提示与盲区) ${p3.length} 条（详见 §2/§4）。`);
	L.push(`- 结构门（复用 check-portability）：${structure.portability?.error ? `执行失败已跳过本维度（${structure.portability.error}）` : `${structure.results.filter((r) => !r.selfContained.portability?.problems?.length).length}/${structure.results.length} 包 0 problem`}。`);
	L.push("");
	// 用量总表
	L.push("## 1. 用量统计（7d / 30d）");
	L.push("");
	L.push("| 插件(包) | 7d | 30d | 会话(7d/30d) | 项目(30d) | 主要面（30d） | 账本(7d/30d) | 最近活跃(30d内天数) |");
	L.push("|---|---:|---:|---:|---:|---|---:|---:|");
	for (const d of [...usage.perPkg.keys()].sort((a, b) => (usage.perPkg.get(b).w[30] || 0) - (usage.perPkg.get(a).w[30] || 0))) {
		const m = usage.perPkg.get(d);
		const l7 = m.ledger.reduce((a, l) => a + (l.w7 || 0), 0);
		const l30 = m.ledger.reduce((a, l) => a + (l.w30 || 0), 0);
		const surfaces = [];
		if (Object.keys(m.tools).length) surfaces.push(`tools ${topKinds(m.tools, 3)}`);
		if (Object.keys(m.cli).length) surfaces.push(`cli ${topKinds(m.cli, 2)}`);
		if (Object.keys(m.tags).length) surfaces.push(`tags ${topKinds(m.tags, 2)}`);
		if (Object.keys(m.blocks).length) surfaces.push(`blocks ${topKinds(m.blocks, 2)}`);
		if (Object.keys(m.warns).length) surfaces.push(`warns ${topKinds(m.warns, 2)}`);
		L.push(`| ${m.display}（${d}） | ${m.w[7]} | ${m.w[30]} | ${m.sessionCount[7]}/${m.sessionCount[30]} | ${m.projectCount} | ${surfaces.join("；") || "—"} | ${l7}/${l30} | ${m.daysSeenCount} |`);
	}
	L.push("");
	L.push("口径：tools=会话 toolCall 命中注册工具名；cli=bash 命令在**命令位置**命中该包 bin 名（**估计**：字符串/回显里以命令形态出现的仍会算）；tags=`【pi:<source>】` 注入消息；blocks=write-guard 拦截（只认 toolResult 正文以拦截文案开头，旧/新文案都归）；warns=write-guard 模型可见警告（toolResult 里以 `[write-guard warn: <code>]` 开头的追加块，只在 write/edit/bash 面认）；账本=各包自己落的 audit/log/board.db 窗口事件。斜杠命令（/undo /context 等）与无账本插件落在 jsonl 之外 ⇒ 标 no-signal 不等于未使用。");
	L.push("");
	if (usageFindings.length) {
		L.push("## 2. 用量侧优化建议");
		L.push("");
		for (const f of usageFindings) L.push(`- [${f.sev}] **${f.pkg}·${f.kind}**：${f.msg}`);
		L.push("");
	}
	// 结构总表
	L.push("## 3. 结构评估（自包含 / 耦合 / 职责分工 / API 边界）");
	L.push("");
	L.push("| 包 | 自包含性 | 耦合 | 职责分工 | API 边界 |");
	L.push("|---|---|---|---|---|");
	for (const r of structure.results) {
		const sc = r.selfContained;
		const self = [
			sc.portability ? `portability ${sc.portability.problems?.length ?? "?"} problem / ${sc.portability.files ?? "?"} files` : "portability n/a",
			`README ${sc.hasReadme ? `${sc.readmeChars}B` : "缺"}`,
			sc.missingTopics.length ? `缺主题[${sc.missingTopics.join(",")}]` : "主题齐",
			sc.wsDeps.length ? `ws依赖 ${sc.wsDeps.join(",")}` : "无 ws 依赖",
		].join(" · ");
		const cp = [
			sc.wsDeps.length ? `出向 ${r.coupling.importsWs.length} 包` : "出向 0",
			`入向 ${r.coupling.inbound.length} 包${r.coupling.inbound.length ? `(${r.coupling.inbound.join(",")})` : ""}`,
			r.coupling.dupCandidates.length ? `重复候选 ${r.coupling.dupCandidates.length}` : "无重复候选",
			r.coupling.symbols.length ? `符号 ${r.coupling.symbols.length}` : "无全局符号",
		].join(" · ");
		const rs = [
			`tool${r.responsibility.surfaceCounts.tool} cmd${r.responsibility.surfaceCounts.command} ev${r.responsibility.surfaceCounts.event} cli${r.responsibility.surfaceCounts.cli}`,
			`状态根 writer ${r.responsibility.stateWriters}`,
			r.responsibility.eventOverlap.length ? `事件重叠 ${r.responsibility.eventOverlap.length}` : "无事件重叠",
			r.responsibility.unownedNames.length ? `ownership 缺登 ${r.responsibility.unownedNames.length}` : "注册名已登",
		].join(" · ");
		const ex = r.apiBoundary.exports.filter((e) => e.subpath !== "./package.json");
		const zero = ex.filter((e) => e.zeroConsumerCandidate).map((e) => e.subpath);
		const api = [
			`exports ${ex.map((e) => `${e.subpath}(${e.consumerCount})`).join(" ") || "无"}`,
			zero.length ? `零消费 ${zero.join(",")}` : "无零消费出口",
			r.apiBoundary.versionConsts.length ? `版本常量 ${r.apiBoundary.versionConsts.join(",")}` : "无版本常量",
			r.apiBoundary.exportStars.length ? `export* ${r.apiBoundary.exportStars.length} 文件` : "无 export*",
		].join(" · ");
		L.push(`| ${r.project}（${r.dir}） | ${self} | ${cp} | ${rs} | ${api} |`);
	}
	L.push("");
	L.push("口径：自包含性=check-portability（tarball 清单/裸 import 声明/相对 import 不逃包根/bin 可启动）+ README 主题覆盖 + files 清单；耦合=workspace 声明/实际 import 双向差、入向消费者、kit 重复实现白名单外候选、globalThis 符号；职责分工=registration.tsv 注册面 + ownership.md 事件/状态根/注册名覆盖 + 多包共管事件；API 边界=exports 子路径 ↔ 全仓消费者（包间+scripts/tools）、零消费方出口、export * 泄漏、*_API_VERSION 常量、ownership.md §4 登记。");
	L.push("");
	if (structure.findings.length) {
		L.push("## 4. 结构侧发现与优化建议");
		L.push("");
		const order = { P1: 0, P2: 1 };
		for (const f of [...structure.findings].sort((a, b) => order[a.sev] - order[b.sev])) L.push(`- [${f.sev}] **${f.pkg}·${f.dim}**：${f.msg}`);
		L.push("");
	}
	L.push("## 5. 复跑与口径");
	L.push("");
	L.push("- 复跑：`node scripts/plugin-review.mjs`；只重跑结构：`--mode structure`；只重跑用量：`--mode usage`；机器可读：`--json`；自测（阴性控制）：`--selftest`。");
	L.push("- 定期：systemd user `plugin-review.timer`（每周一 10:00，日志 `~/.local/state/plugin-review/last.log`）。");
	L.push("- 盲区（诚实记）：斜杠命令与快捷键不进会话 jsonl；pi-file-write-guard / pi-session-integrity 默认无事件日志（前者从 toolResult 反推，后者只有状态快照）；CLI 文本命中是估计值；`check-portability` 是现有门，本脚本只消费结果。");
	L.push("");
	L.push(`> 生成时间：${new Date().toISOString()}；git HEAD：${meta.head}。`);
	return L.join("\n");
}

// ───────────────────────────── 自测（阴性控制） ─────────────────────────────
function selftest() {
	const fails = [];
	const ok = (cond, label) => {
		if (!cond) fails.push(label);
	};
	// 1) 会话抽取：工具 / 拦截 / 注入标签 / bash CLI
	const ctx = {
		toolToPkg: new Map([["auto_timer", "pi-auto"], ["taskboard", "pi-taskboard"], ["bash", null]]),
		cliRegexes: [["mailbox-send", "pi-mailbox", /(?:^|[\s;&|(])(?:~\/\.pi\/agent\/bin\/|\.?\/)?mailbox-send(?=$|[\s;&|)])/]],
		tagSources: new Map([["auto", "pi-auto"], ["mailbox", "pi-mailbox"]]),
	};
	const ts = "2026-12-18T02:00:00.000Z";
	const fixture = [
		JSON.stringify({ type: "message", timestamp: ts, message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "auto_timer", arguments: { after: "25m" } }] } }),
		JSON.stringify({ type: "message", timestamp: ts, message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "~/.pi/agent/bin/mailbox-send --pid 1 hi" } }] } }),
		JSON.stringify({ type: "message", timestamp: ts, message: { role: "toolResult", toolName: "write", content: [{ type: "text", text: "write blocked by write-guard: /a was never read in this session" }] } }),
		JSON.stringify({ type: "message", timestamp: ts, message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "write-guard: this bash command mutates a file outside the gated tools (sed_inplace: `sed -i`)." }] } }),
		JSON.stringify({ type: "message", timestamp: ts, message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "ok\n" }, { type: "text", text: "[write-guard warn: bash_mutation:redirect] echo x > out.txt — allowed this time" }] } }),
		JSON.stringify({ type: "message", timestamp: ts, message: { role: "user", content: [{ type: "text", text: "【pi:auto:idle】 idle 轻推" }] } }),
		"garbage line not json but no markers",
	].join("\n");
	const days = parseSessionText(fixture, ctx);
	const day = Object.keys(days)[0];
	ok(day === "2026-12-18", "selftest: 本地日期(Asia/Shanghai) 归一");
	ok(days[day]?.t?.auto_timer === 1 && days[day]?.t?.taskboard === undefined, "selftest: toolCall 只归插件工具");
	ok(days[day]?.cli?.["pi-mailbox:mailbox-send"] === 1, "selftest: bash CLI 命中");
	ok(days[day]?.b?.not_read === 1 && days[day]?.b?.["bash_mutation:sed_inplace"] === 1, "selftest: write-guard 拦截分类");
	ok(days[day]?.w?.["bash_mutation:redirect"] === 1, "selftest: write-guard 模型可见警告分类");
	// 阴性：bash toolResult 的正文长得像写门拦截文案（如 grep 输出）不算拦截
	const fakeBlock = parseSessionText(
		JSON.stringify({ type: "message", timestamp: ts, message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "write blocked by write-guard: quoted sample" }] } }),
		ctx,
	);
	ok(Object.keys(fakeBlock).length === 0, "selftest: bash 输出含写门文案不误计拦截");
	// 阴性：warn 文案不是独立块/行首（例如被工具输出原样打印）不算警告；非 write/edit/bash 面也不算
	const fakeWarn = parseSessionText(
		[
			JSON.stringify({ type: "message", timestamp: ts, message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "echoed: [write-guard warn: bash_mutation:redirect] tail" }] } }),
			JSON.stringify({ type: "message", timestamp: ts, message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "[write-guard warn: not_read] sample" }] } }),
		].join("\n"),
		ctx,
	);
	ok(Object.keys(fakeWarn).length === 0, "selftest: 仅独立 warn 块且 write/edit/bash 面才计警告");
	ok(days[day]?.tag?.["pi-auto"] === 1, "selftest: 注入标签归属");
	// 阴性：没有标记的行不产生任何桶
	const empty = parseSessionText(JSON.stringify({ type: "message", timestamp: ts, message: { role: "user", content: "hello" } }), ctx);
	ok(Object.keys(empty).length === 0, "selftest: 阴性对照（普通消息零事件）");
	// 2) 结构审计夹具（临时仓）
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-review-selftest-"));
	try {
		const mk = (rel, content) => {
			const p = path.join(tmp, rel);
			fs.mkdirSync(path.dirname(p), { recursive: true });
			fs.writeFileSync(p, content);
		};
		mk("package.json", JSON.stringify({ name: "fixture", private: true, workspaces: ["pkg-a", "pkg-b", "pkg-c"] }));
		mk("pkg-a/package.json", JSON.stringify({ name: "pkg-a", version: "1.0.0", files: ["README.md"], exports: { ".": "./index.mjs", "./unused": "./unused.mjs" }, dependencies: { "pkg-c": "1.0.0" } }));
		mk("pkg-a/README.md", "# pkg-a\n## 安装\n## 用法\n## 环境变量\n## 限制\n## 排障\n");
		mk("pkg-a/index.mjs", 'import { x } from "pkg-b";\nexport const a = x;\nexport * from "./unused.mjs";\n');
		mk("pkg-a/unused.mjs", "export const u = 1;\n");
		mk("pkg-a/dup.mjs", "export function writeJsonAtomic() {}\n");
		mk("pkg-b/package.json", JSON.stringify({ name: "pkg-b", version: "1.0.0", files: [], exports: { ".": "./index.mjs" }, dependencies: {} }));
		mk("pkg-b/README.md", "# pkg-b\n");
		mk("pkg-b/index.mjs", "export const x = 1;\n");
		mk("pkg-c/package.json", JSON.stringify({ name: "pkg-c", version: "1.0.0", files: [], exports: { ".": "./index.mjs" }, dependencies: {} }));
		mk("pkg-c/README.md", "# pkg-c\n## 安装\n## 用法\n## 环境变量\n## 限制\n## 排障\n");
		mk("pkg-c/index.mjs", "export const c = 1;\n");
		mk("registry.tsv", "pkg-a\t自研插件\t~/pi-plugins/pkg-a\t-\t-\tsettings.json: /x\t活跃\t-\tsun\n");
		mk(".pi/responsibility/registration.tsv", "");
		mk("docs/ownership.md", "## 1. 事件\n## 2. 状态\n## 3. 名\n## 4. 契约\n");
		const miniRepo = loadRepo(tmp);
		const st = analyzeStructure(miniRepo, { skipPortability: true });
		const fa = st.findings.filter((f) => f.pkg === "pkg-a");
		ok(fa.some((f) => /未声明的 workspace 包/.test(f.msg) && /pkg-b/.test(f.msg)), "selftest: 捕获未声明 workspace import");
		ok(fa.some((f) => /零消费方/.test(f.msg) && /\.\/unused/.test(f.msg)), "selftest: 捕获零消费导出");
		ok(fa.some((f) => /重复实现候选/.test(f.msg) && /writeJsonAtomic/.test(f.msg)), "selftest: 捕获未登记重复实现");
		ok(fa.some((f) => /export \*/.test(f.msg)), "selftest: 捕获 export * 泄漏");
		ok(fa.some((f) => /未用 caret 范围/.test(f.msg) && /pkg-c/.test(f.msg)), "selftest: 捕获未用 caret 范围的 workspace 依赖");
		ok(fa.some((f) => /README 未覆盖主题/.test(f.msg)) === false && st.findings.some((f) => f.pkg === "pkg-b" && /README 未覆盖主题/.test(f.msg)), "selftest: README 主题阴/阳性");
		// 干净样本：pkg-b 无未声明 import / 零消费 / 重复候选（阴性控制）
		ok(!st.findings.some((f) => f.pkg === "pkg-b" && /未声明|零消费|重复实现/.test(f.msg)), "selftest: 干净包无假阳");
		// 失败注入：portability 脚本必败时只产出一条全局 finding，且不给每包各刷一条
		mk("fail-portability.mjs", 'process.stderr.write("injected failure: boom\\n"); process.exit(2);\n');
		const stFail = analyzeStructure(miniRepo, { portabilityScript: path.join(tmp, "fail-portability.mjs") });
		const portFindings = stFail.findings.filter((f) => /portability/i.test(`${f.dim} ${f.msg}`));
		ok(portFindings.length === 1 && portFindings[0].pkg === "(repo)", "selftest: portability 失败恰好一条全局 finding");
		ok(/check-portability 执行失败（跳过本维度）/.test(portFindings[0]?.msg || "") && /status=2/.test(portFindings[0]?.msg || ""), "selftest: 全局 finding 含失败摘要与跳过提示");
		ok(stFail.portability?.error && !/\n/.test(stFail.portability.error) && stFail.portability.error.length <= 200 && !stFail.portability.results.length, "selftest: portability 失败摘要单行且结果为空");
		ok(stFail.results.every((r) => r.selfContained.portability === null), "selftest: 失败时每包 portability 为 null");
		ok(!stFail.findings.some((f) => /portability 机检失败/.test(f.msg)), "selftest: 无 per-pkg portability 失败 finding");
		// 成功样本：portability 返回合法空 results ⇒ 不产 portability finding、error 为空
		mk("ok-portability.mjs", 'console.log(JSON.stringify({ results: [], caveats: [] }))\n');
		const stOk = analyzeStructure(miniRepo, { portabilityScript: path.join(tmp, "ok-portability.mjs") });
		ok(!stOk.portability?.error, "selftest: portability 成功样本 error 为空");
		ok(!stOk.findings.some((f) => /portability/i.test(`${f.dim} ${f.msg}`)), "selftest: portability 成功样本不产 finding");
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
	if (fails.length) {
		console.error("SELFTEST FAIL:\n  - " + fails.join("\n  - "));
		process.exit(1);
	}
	console.log("plugin-review selftest: PASS（会话抽取 6 例 + 结构夹具 6 例 + portability 失败注入 5 断言 + 成功样本 2 断言，含阴性对照）");
}

// ───────────────────────────── main ─────────────────────────────
function main() {
	if (hasFlag("--help") || hasFlag("-h")) {
		console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0].replace(/^#!.*\n\/\*\*?/, ""));
		return;
	}
	if (hasFlag("--selftest")) {
		selftest();
		return;
	}
	const repoRoot = argVal("--repo", REPO_DEFAULT);
	const reportDir = path.resolve(argVal("--report-dir", STATE_DIR_DEFAULT));
	const days = Number(argVal("--days", "30")) || 30;
	const mode = argVal("--mode", "all"); // all | usage | structure
	const jsonOnly = hasFlag("--json");
	const noWrite = hasFlag("--no-write");
	const verbose = hasFlag("--verbose") || process.env.PI_PLUGIN_REVIEW_VERBOSE === "1";
	const repo = loadRepo(repoRoot);
	if (!repo.pkgs.size) {
		console.log("SKIP: 未发现 workspace 包（不是 monorepo 检出）");
		process.exit(77);
	}
	const tagSources = deriveTagSources(repo);
	const ctx = makeSessionCtx(repo, tagSources);
	const usage = mode === "structure" ? { perPkg: new Map([...repo.pkgs.keys()].map((d) => [d, { dir: d, display: repo.registry.get(d)?.project || repo.pkgs.get(d).name, tools: {}, tags: {}, cli: {}, blocks: {}, warns: {}, w: { 7: 0, 30: 0 }, sessionCount: { 7: 0, 30: 0 }, projectCount: 0, topProjects: [], daysSeenCount: 0, ledger: [] }])), stats: { totalFiles: 0, parsed: 0, reused: 0, parsedMB: 0 } } : aggregateUsage(repo, ctx, { cachePath: path.join(reportDir, "usage-cache.json"), days, verbose });
	const structure =
		mode === "usage"
			? { results: [], findings: [], symbols: [], portability: null }
			: analyzeStructure(repo, { skipPortability: false });
	const usageFindings = mode === "structure" ? [] : buildUsageFindings(repo, usage);
	let head = "";
	try {
		head = execFileSync("git", ["-C", repoRoot, "rev-parse", "--short", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
	} catch {}
	const meta = { reportDir, head, generatedAt: new Date().toISOString() };
	const report = renderReport(repo, usage, structure, usageFindings, meta);
	const json = {
		generatedAt: meta.generatedAt,
		head,
		windowDays: [7, 30],
		sessionScan: usage.stats,
		usage: [...usage.perPkg.values()].map((m) => ({ ...m, sessions: undefined })),
		usageFindings,
		structure: { results: structure.results, findings: structure.findings, symbols: structure.symbols, portability: structure.portability },
	};
	if (jsonOnly) {
		console.log(JSON.stringify(json, null, 2));
	} else {
		const allF = [...usageFindings, ...structure.findings];
		const p1 = allF.filter((f) => f.sev === "P1").length;
		const p2 = allF.filter((f) => f.sev === "P2").length;
		const p3 = allF.filter((f) => f.sev === "P3").length;
		const active30 = [...usage.perPkg.values()].filter((m) => m.w[30] > 0 || m.ledger.some((l) => l.w30 > 0)).map((m) => m.dir);
		console.log(`plugin-review：${usage.perPkg.size} 包，30d 有信号 ${active30.length}（${active30.join(",") || "无"}）；建议 P1=${p1} P2=${p2} P3=${p3}。`);
		console.log(`会话扫描：files=${usage.stats.totalFiles} reused=${usage.stats.reused} parsed=${usage.stats.parsed} (${usage.stats.parsedMB} MB)；报告：${path.join(reportDir, "latest.md")}`);
	}
	if (!noWrite) {
		fs.mkdirSync(reportDir, { recursive: true });
		const dated = path.join(reportDir, `${dayOf(new Date().toISOString())}.md`);
		fs.writeFileSync(dated, report);
		fs.writeFileSync(path.join(reportDir, "latest.md"), report);
		fs.writeFileSync(path.join(reportDir, "latest.json"), JSON.stringify(json, null, 2));
	}
}
main();
