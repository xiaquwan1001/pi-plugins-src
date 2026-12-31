/**
 * pi-project-rules engine —— 确定性核心（CLI 与扩展共用的唯一判据面）。
 *
 * 纯函数为主；只碰项目内 `.pi/rules/**` 与 `<agentDir>/state/project-rules/**`。
 * 失败口径：校验不确定一律算问题（fail-closed），不抛给宿主。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { maskQuoted } from "pi-bash-guard";
import {
	agentDir,
	appendAuditLine,
	canonPath,
	canonicalJson,
	globToRegExp,
	sha256Hex as sha256,
} from "pi-plugin-kit";

import { RULES_DIR, REGISTRY_REL, isRecord, projectRoot } from "./config.mjs";
import { ABSENT_STATE_HASH, validateRegistry } from "./snapshot.mjs";

export { canonicalJson, sha256 };

export {
	RULES_DIR,
	REGISTRY_REL,
	DEFAULT_CONFIRM_TIMEOUT_MS,
	isRecord,
	loadLocalConfig,
	projectRoot,
} from "./config.mjs";
export {
	RULES_SCHEMA,
	SNAPSHOT_SCHEMA,
	SNAPSHOT_REL,
	ACTIONS,
	MAX_DOC_BYTES,
	MAX_DOC_LINES,
	ABSENT_STATE_HASH,
	validateRegistry,
	diffSnapshots,
	snapshotFromLoaded,
	currentSnapshot,
	snapshotFile,
	writeSnapshot,
	readSnapshot,
} from "./snapshot.mjs";

export function stateRoot(stateDir) {
	return stateDir || path.join(agentDir(process.env), "state", "project-rules");
}

export function approvalLedgerFile(stateDir) {
	return path.join(stateRoot(stateDir), "approval-ledger.jsonl");
}

export function auditFile(stateDir) {
	return path.join(stateRoot(stateDir), "audit.jsonl");
}

export function readLedger(stateDir) {
	return collectJsonlRows(approvalLedgerFile(stateDir));
}

function collectJsonlRows(file) {
	let raw;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch {
		return [];
	}
	const rows = [];
	for (const line of raw.split("\n")) {
		const text = line.trim();
		if (!text) continue;
		try {
			const row = JSON.parse(text);
			if (isRecord(row)) rows.push(row);
		} catch {
			/* 坏行忽略：台账只作提示与审计，不作为唯一授权依据 */
		}
	}
	return rows;
}

export function hasApprovalForState(stateDir, stateHash, requiredRuleIds = []) {
	if (!stateHash) return false;
	const rows = readLedger(stateDir);
	for (let i = rows.length - 1; i >= 0; i -= 1) {
		const row = rows[i];
		if (row.stateHash !== stateHash) continue;
		if (row.approvedBy !== "ui-confirm") continue;
		const ids = Array.isArray(row.ruleIds) ? row.ruleIds : [];
		if (requiredRuleIds.every((id) => ids.includes(id))) return row;
	}
	return null;
}

export function appendApproval(stateDir, fields, now = Date.now()) {
	return appendAuditLine(approvalLedgerFile(stateDir), { kind: "rules-change-approved", ...fields }, { now });
}

export function appendAudit(stateDir, fields, now = Date.now()) {
	return appendAuditLine(auditFile(stateDir), fields, { now, maxBytes: Number.MAX_SAFE_INTEGER });
}


export function loadProjectRules(cwd, env = process.env) {
	const root = projectRoot(cwd, env);
	const registryFile = path.join(root, REGISTRY_REL);
	if (!fs.existsSync(registryFile)) {
		return { status: "absent", root, problems: [], rules: [], docs: {}, structuralError: false, stateHash: ABSENT_STATE_HASH, registrySha: "", raw: "", registry: null };
	}
	let raw;
	try {
		raw = fs.readFileSync(registryFile, "utf8");
	} catch (error) {
		return {
			status: "invalid",
			root,
			problems: [{ code: "registry-read", path: "$", message: `读取注册表失败：${error.message}` }],
			rules: [],
			docs: {},
			structuralError: true,
			stateHash: "",
			registrySha: "",
			raw: "",
			registry: null,
		};
	}
	const registrySha = sha256(raw);
	let registry;
	try {
		registry = JSON.parse(raw);
	} catch (error) {
		return {
			status: "invalid",
			root,
			problems: [{ code: "registry-json", path: "$", message: `注册表不是合法 JSON：${error.message}` }],
			rules: [],
			docs: {},
			structuralError: true,
			stateHash: sha256(canonicalJson({ registrySha, docs: [] })),
			registrySha,
			raw,
			registry: null,
		};
	}
	const result = validateRegistry(registry, { root, registryRaw: raw });
	return {
		status: result.ok ? "ok" : "invalid",
		root,
		problems: result.problems,
		rules: result.rules,
		docs: result.docs,
		structuralError: result.structuralError,
		stateHash: result.stateHash,
		registrySha: result.registrySha || registrySha,
		raw,
		registry,
	};
}

function hasDryRunOrHelp(command) {
	if (/[;&|\n]/.test(command)) return false;
	return /(^|\s)--(?:dry-run|help)(?:\s|=|$)/.test(command) || /(^|\s)-h(?:\s|$)/.test(command);
}

function argsMatch(expected, actual) {
	if (!isRecord(actual)) return false;
	for (const [key, value] of Object.entries(expected)) {
		if (canonicalJson(actual[key]) !== canonicalJson(value)) return false;
	}
	return true;
}

/** 单条规则是否命中一次工具调用（matcher 之间 OR，单 matcher 内条件 AND）。 */
export function matchRule(rule, call, { root, cwd } = {}) {
	if (!rule || !rule.enabled || !call || typeof call.toolName !== "string") return false;
	const rootPath = projectRoot(root || cwd || process.cwd());
	const cwdPath = cwd ? projectRoot(cwd) : rootPath;
	const input = isRecord(call.input) ? call.input : {};
	for (const matcher of rule.match ?? []) {
		if (matcher.tool !== "*" && matcher.tool !== call.toolName) continue;
		if (matcher.tool === "bash" || call.toolName === "bash") {
			if (call.toolName !== "bash" || !matcher.commandRegex) continue;
			const command = typeof input.command === "string" ? input.command : "";
			if (!command || hasDryRunOrHelp(command)) continue;
			let re;
			try {
				re = new RegExp(matcher.commandRegex);
			} catch {
				continue;
			}
			if (!re.test(command)) continue;
		}
		let pathOk = true;
		if (matcher.pathGlob !== undefined) {
			pathOk = false;
			if (typeof input.path === "string" && input.path) {
				const abs = canonPath(path.isAbsolute(input.path) ? input.path : path.resolve(cwdPath, input.path));
				const rel = path.relative(rootPath, abs).split(path.sep).join("/");
				if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
					const glob = globToRegExp(matcher.pathGlob);
					if (glob.test(rel)) pathOk = true;
				}
			}
			if (!pathOk) continue;
		}
		if (matcher.args !== undefined && !argsMatch(matcher.args, input)) continue;
		return true;
	}
	return false;
}

export function matchingRules(rules, call, opts = {}) {
	return (rules ?? []).filter((rule) => matchRule(rule, call, opts));
}

/** 规则面路径（.pi/rules/**）判定（接受相对 cwd 或绝对路径）。 */
export function isRulesSurfacePath(inputPath, { root, cwd } = {}) {
	if (typeof inputPath !== "string" || !inputPath) return false;
	const rootPath = projectRoot(root || cwd || process.cwd());
	const cwdPath = cwd ? projectRoot(cwd) : rootPath;
	const abs = canonPath(path.isAbsolute(inputPath) ? inputPath : path.resolve(cwdPath, inputPath));
	const rulesDir = path.join(rootPath, ...RULES_DIR.split("/"));
	const dirs = [rulesDir];
	const realRulesDir = canonPath(rulesDir);
	if (realRulesDir && realRulesDir !== rulesDir) dirs.push(realRulesDir);
	for (const dir of dirs) {
		const rel = path.relative(dir, abs);
		if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return true;
	}
	return false;
}

/**
 * 在 sed/perl 自己的 option 段里找 in-place 开关（对齐 pi-bash-guard `inPlaceFlag` 口径）：
 * 只看同一个 simple-command 段，遇第一个非 `-` 参数（sed 脚本 / perl 脚本名）即停；
 * `-i` 只认 `-i`、`--in-place`（含 `--in-place=SUFFIX`）、`-i.bak`、`-iE`/`-ni`/`-pi` 短簇，不认 `-iname`/`-interaction` 长选项。
 */
function sedPerlInPlaceFlag(toks, toolIdx) {
	for (let i = toolIdx + 1; i < toks.length; i += 1) {
		const t = toks[i];
		if (!t.startsWith("-") || t === "-" || t.startsWith("--")) {
			if (t === "--in-place" || /^--in-place=/.test(t)) return t;
			if (!t.startsWith("-") || t === "-") break; // script / 文件名：option 段结束
			continue;
		}
		if (t === "-i") return t;
		if (/^-i\.[^\s]+$/.test(t)) return t; // -i.bak
		if (/^-i[A-Za-z0-9]{1,2}$/.test(t)) return t; // -iE / -ibk
		if (/^-[A-Za-z]{1,4}$/.test(t) && t.includes("i")) return t; // -ni / -pi / -Ei
		if (t === "-e" || t === "-f" || t === "--expression" || t === "--file") i += 1;
	}
	return undefined;
}

function sedPerlInPlace(command) {
	for (const segment of command.split(/[;|&\n]+/)) {
		const toks = segment.split(/\s+/).filter((t) => t.length > 0);
		for (let i = 0; i < toks.length; i += 1) {
			const base = toks[i].split("/").pop();
			if (base !== "sed" && base !== "perl") continue;
			if (sedPerlInPlaceFlag(toks, i)) return true;
			break; // 同一个 sed/perl 只判一次
		}
	}
	return false;
}

export function isRulesSurfaceBash(command) {
	if (typeof command !== "string" || !command) return false;
	// 路径提及仍看原文（引号里的 `.pi/rules` 参数是真实目标），变异判据看遮蔽后的命令。
	const rulesMention = /(?:^|[\s"'`=:])(?:\.\/)?\.pi\/rules(?:\/|\b)/.test(command) || /\.pi\/rules\//.test(command);
	const cdToRules = /\bcd\s+(?:[^\s;&|]*\/)?\.pi\/rules(?:\b|\/)/.test(command);
	if (!rulesMention && !cdToRules) return false;
	// 嵌套壳（bash -c / sh -c / eval）的脚本在引号里：遮蔽后看不到，回退去引号后用更宽判据扫（宁可多拦）。
	const nestedShell = /(?:^|[;&|]\s*)(?:sh|bash|zsh|dash|ksh)\s+-[a-z]*c\b|\beval\b/.test(command);
	const masked = nestedShell ? command.replace(/["']/g, " ") : maskQuoted(command);
	const hasRedirect = /(?:^|[^>])>>?(?!&)/.test(masked);
	const destructive = (nestedShell ? /\b(rm|mv|cp|install|tee|truncate|dd|touch|ln|chmod|chown)\b/ : /(^|[;&|]\s*)(rm|mv|cp|install|tee|truncate|dd|touch|ln|chmod|chown)\b/).test(masked);
	const inPlaceEditor = sedPerlInPlace(masked);
	const gitRestore = /\bgit\b[^\n]*\s(?:checkout|restore|reset|rm|apply|clean|stash)\b/.test(masked);
	const inlineCode = /\b(?:node|perl|python3?|ruby|php)\b[^\n]*\s-(?:e|c)\b/.test(masked);
	return hasRedirect || destructive || inPlaceEditor || gitRestore || inlineCode;
}
export function isRulesSurfaceCall(call, opts = {}) {
	if (!call || typeof call.toolName !== "string") return false;
	const input = isRecord(call.input) ? call.input : {};
	if (call.toolName === "write" || call.toolName === "edit") return isRulesSurfacePath(input.path, opts);
	if (call.toolName === "bash") return isRulesSurfaceBash(input.command);
	return false;
}

export function actionFingerprint({ ruleId, docSha, toolName, args, sessionId, nonce }) {
	return sha256(
		canonicalJson({
			ruleId,
			docSha: docSha || "",
			toolName: toolName || "",
			args: args === undefined ? null : args,
			sessionId: sessionId || "",
			nonce: nonce || "",
		}),
	);
}

export function makeNonce() {
	return crypto.randomBytes(12).toString("hex");
}

function contentText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => isRecord(block) && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("");
}

/**
 * 从活跃上下文条目里找「完整读过 doc」的证据：
 * - 只认活跃分支（调用方传 buildContextEntries / getBranch 的结果）；
 * - 路径 realpath 相等；read 不得带 offset/limit（截断不算）；
 * - 结果文本必须包含当前文档全文（文档改 1 字节 ⇒ 旧证据失效）。
 */
export function hasFullReadEvidence(entries, { docAbs, docContent, cwd, env = process.env }) {
	if (!Array.isArray(entries)) return false;
	const docCanon = canonPath(docAbs, env);
	if (!docCanon) return false;
	const cwdPath = projectRoot(cwd || process.cwd(), env);
	const calls = new Map();
	for (const entry of entries) {
		const message = isRecord(entry) && isRecord(entry.message) ? entry.message : isRecord(entry) ? entry : null;
		if (!message) continue;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (!isRecord(block) || block.type !== "toolCall") continue;
				if (typeof block.id !== "string" || block.name !== "read") continue;
				const args = isRecord(block.arguments) ? block.arguments : {};
				calls.set(block.id, args);
			}
		}
	}
	for (const entry of entries) {
		const message = isRecord(entry) && isRecord(entry.message) ? entry.message : isRecord(entry) ? entry : null;
		if (!message) continue;
		if (message.role !== "toolResult") continue;
		if (message.isError === true) continue;
		const callId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
		const call = callId ? calls.get(callId) : undefined;
		if (!call || typeof call.path !== "string") continue;
		if (call.offset !== undefined || call.limit !== undefined) continue;
		const abs = canonPath(path.isAbsolute(call.path) ? call.path : path.resolve(cwdPath, call.path), env);
		if (abs !== docCanon) continue;
		if (isRecord(message.details) && isRecord(message.details.truncation) && message.details.truncation.truncated === true) continue;
		let text = contentText(message.content);
		text = text
			.replace(/\n\n\[Showing lines [^\]]*Use offset=\d+ to continue\.\]$/, "")
			.replace(/\n\n\[\d+ more lines in file\. Use offset=\d+ to continue\.\]$/, "");
		if (typeof docContent !== "string") continue;
		// 必须是全文精确一致（去掉读工具已知的续读提示后）；子串包含会让「删减文档」沿用旧读取证据。
		if (text === docContent) return true;
	}
	return false;
}

export function snapshotReadEvidence(branch) {
	return Array.isArray(branch) ? branch : [];
}

export function stateHashOf(root, env = process.env) {
	const loaded = loadProjectRules(root, env);
	return loaded.stateHash || "";
}

export function ledgerSummary(stateDir) {
	const rows = readLedger(stateDir);
	return { count: rows.length, latest: rows.at(-1) ?? null };
}
