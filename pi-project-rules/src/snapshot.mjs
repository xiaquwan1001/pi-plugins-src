/**
 * pi-project-rules snapshot —— 快照/diff 与注册表 schema 校验（纯函数）。
 */
import fs from "node:fs";
import path from "node:path";
import { canonicalJson, readJson, sha256Hex as sha256, writeJsonAtomic } from "pi-plugin-kit";

import { isRecord, projectRoot } from "./config.mjs";

export const RULES_SCHEMA = "pi-project-rules/1";
export const SNAPSHOT_SCHEMA = "pi-project-rules/snapshot/1";
export const SNAPSHOT_REL = ".pi/rules/snapshot.json";
export const ACTIONS = ["read_doc", "confirm", "read_doc_then_confirm", "block"];
export const MAX_DOC_BYTES = 48 * 1024;
export const MAX_DOC_LINES = 1900;
export const DEFAULT_CONFIRM_TIMEOUT_MS = 120_000;
export const ABSENT_STATE_HASH = sha256(JSON.stringify({ absent: true }));
const ID_RE = /^[a-z][a-z0-9-]{1,63}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const TOOL_RE = /^(\*|[A-Za-z][A-Za-z0-9_.-]{0,63})$/;

function resolveInside(root, rel) {
	if (typeof rel !== "string" || !rel.trim()) return null;
	if (path.isAbsolute(rel)) return null;
	const resolved = path.resolve(root, rel);
	const relative = path.relative(root, resolved);
	if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
	return resolved;
}

function canonicalInside(root, abs) {
	try {
		const real = fs.realpathSync(abs);
		const realRoot = fs.realpathSync(root);
		const relative = path.relative(realRoot, real);
		if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
		return real;
	} catch {
		return null;
	}
}

function checkRegexSafety(source) {
	if (typeof source !== "string" || source.length === 0) return "commandRegex 必须是非空字符串";
	if (source.length > 500) return `commandRegex 过长（${source.length} > 500）`;
	// 粗判回溯灾难：嵌套量词 / 相邻量词。宁可误拒（fail-closed），不留给运行时。
	if (/\([^)]*[+*][^)]*\)\s*[+*{]/.test(source)) return "commandRegex 含嵌套量词（可能回溯灾难）";
	if (/(\[[^\]]*\]|\.[+*])\s*[+*{]/.test(source)) return "commandRegex 含量词叠加（可能回溯灾难）";
	try {
		new RegExp(source);
	} catch (error) {
		return `commandRegex 非法：${error.message}`;
	}
	return null;
}

function normalizeMatcher(matcher, index, problems, at) {
	if (!isRecord(matcher)) {
		problems.push({ code: "matcher-shape", path: `${at}.match[${index}]`, message: "matcher 必须是对象" });
		return null;
	}
	const tool = matcher.tool;
	if (typeof tool !== "string" || !TOOL_RE.test(tool)) {
		problems.push({ code: "matcher-tool", path: `${at}.match[${index}].tool`, message: "tool 非法（* 或工具名）" });
		return null;
	}
	const out = { tool };
	let conditions = 0;
	if (matcher.commandRegex !== undefined) {
		const regexProblem = checkRegexSafety(matcher.commandRegex);
		if (regexProblem) problems.push({ code: "matcher-regex", path: `${at}.match[${index}].commandRegex`, message: regexProblem });
		else {
			out.commandRegex = matcher.commandRegex;
			conditions += 1;
		}
	}
	if (matcher.pathGlob !== undefined) {
		if (typeof matcher.pathGlob !== "string" || !matcher.pathGlob || matcher.pathGlob.length > 500) {
			problems.push({ code: "matcher-glob", path: `${at}.match[${index}].pathGlob`, message: "pathGlob 必须是非空字符串且 ≤500 字符" });
		} else {
			out.pathGlob = matcher.pathGlob.replace(/^\.\//, "");
			conditions += 1;
		}
	}
	if (matcher.args !== undefined) {
		if (!isRecord(matcher.args)) {
			problems.push({ code: "matcher-args", path: `${at}.match[${index}].args`, message: "args 必须是对象" });
		} else {
			out.args = matcher.args;
			conditions += 1;
		}
	}
	if (tool === "bash" && !out.commandRegex) {
		problems.push({ code: "matcher-bash", path: `${at}.match[${index}]`, message: "bash matcher 必须带 commandRegex" });
	}
	if ((tool === "write" || tool === "edit" || tool === "read") && !out.pathGlob) {
		problems.push({ code: "matcher-path", path: `${at}.match[${index}]`, message: `${tool} matcher 必须带 pathGlob` });
	}
	if (conditions === 0 && tool !== "bash") {
		// 只按 tool 匹配（任意参数）是合法的显式写法；保留但要求至少有一个条件或精确工具名。
		if (tool === "*") {
			problems.push({ code: "matcher-empty", path: `${at}.match[${index}]`, message: "* matcher 必须带条件" });
		}
	}
	return out;
}

export function validateRegistry(registry, { root, registryRaw } = {}) {
	const problems = [];
	if (!registry || !isRecord(registry)) {
		problems.push({ code: "registry-shape", path: "$", message: "注册表必须是 JSON 对象" });
		return { ok: false, problems, rules: [], docs: {}, structuralError: true };
	}
	if (registry.schema !== RULES_SCHEMA) {
		problems.push({ code: "schema", path: "$.schema", message: `schema 必须是 ${RULES_SCHEMA}` });
	}
	if (!Number.isInteger(registry.version) || registry.version < 1) {
		problems.push({ code: "version", path: "$.version", message: "version 必须是正整数" });
	}
	if (!isRecord(registry.revocation) || registry.revocation.policy !== "human-required") {
		problems.push({ code: "revocation", path: "$.revocation.policy", message: "revocation.policy 必须是 human-required" });
	}
	if (!Array.isArray(registry.rules)) {
		problems.push({ code: "rules-shape", path: "$.rules", message: "rules 必须是数组" });
		return { ok: false, problems, rules: [], docs: {}, structuralError: true };
	}
	const seen = new Set();
	const rules = [];
	const docs = {};
	let structuralError = false;
	const rootPath = projectRoot(root || process.cwd());
	for (let i = 0; i < registry.rules.length; i += 1) {
		const rule = registry.rules[i];
		const at = `$.rules[${i}]`;
		const before = problems.length;
		if (!isRecord(rule)) {
			problems.push({ code: "rule-shape", path: at, message: "rule 必须是对象" });
			continue;
		}
		if (typeof rule.id !== "string" || !ID_RE.test(rule.id)) {
			problems.push({ code: "rule-id", path: `${at}.id`, message: "id 必须匹配 ^[a-z][a-z0-9-]{1,63}$" });
		} else if (seen.has(rule.id)) {
			problems.push({ code: "rule-duplicate", path: `${at}.id`, message: `id 重复：${rule.id}` });
		} else {
			seen.add(rule.id);
		}
		if (typeof rule.title !== "string" || !rule.title.trim()) problems.push({ code: "rule-title", path: `${at}.title`, message: "title 必须非空" });
		if (typeof rule.enabled !== "boolean") problems.push({ code: "rule-enabled", path: `${at}.enabled`, message: "enabled 必须是布尔" });
		if (!ACTIONS.includes(rule.action)) problems.push({ code: "rule-action", path: `${at}.action`, message: `action 必须是 ${ACTIONS.join("/")}` });
		if (typeof rule.reason !== "string" || !rule.reason.trim()) problems.push({ code: "rule-reason", path: `${at}.reason`, message: "reason 必须非空" });
		if (rule.approval !== undefined) {
			if (!isRecord(rule.approval)) problems.push({ code: "approval-shape", path: `${at}.approval`, message: "approval 必须是对象" });
			else {
				if (rule.approval.timeoutMs !== undefined && (!Number.isInteger(rule.approval.timeoutMs) || rule.approval.timeoutMs < 1 || rule.approval.timeoutMs > 600_000)) {
					problems.push({ code: "approval-timeout", path: `${at}.approval.timeoutMs`, message: "timeoutMs 必须是 1..600000 的整数" });
				}
				if (rule.approval.failClosed !== undefined && rule.approval.failClosed !== true) {
					problems.push({ code: "approval-fail-closed", path: `${at}.approval.failClosed`, message: "failClosed 只允许 true" });
				}
			}
		}
		let docRel = null;
		let docAbs = null;
		let docShaActual = null;
		let docContent = null;
		if (!isRecord(rule.doc)) {
			problems.push({ code: "doc-shape", path: `${at}.doc`, message: "doc 必须是对象" });
		} else {
			docRel = typeof rule.doc.path === "string" ? rule.doc.path.replace(/^\.\//, "") : "";
			if (typeof rule.doc.sha256 !== "string" || !SHA_RE.test(rule.doc.sha256)) {
				problems.push({ code: "doc-sha", path: `${at}.doc.sha256`, message: "doc.sha256 必须是 64 位小写 hex" });
			}
			const candidate = resolveInside(rootPath, docRel);
			const real = candidate ? canonicalInside(rootPath, candidate) : null;
			if (!candidate || !real) {
				problems.push({ code: "doc-path", path: `${at}.doc.path`, message: "doc.path 必须是仓库内的仓内相对路径" });
			} else {
				let stat;
				try {
					stat = fs.statSync(real);
				} catch {
					problems.push({ code: "doc-missing", path: `${at}.doc.path`, message: `准则文档不存在：${docRel}` });
				}
				if (stat) {
					if (!stat.isFile()) problems.push({ code: "doc-not-file", path: `${at}.doc.path`, message: "准则文档必须是普通文件" });
					else if (stat.size > MAX_DOC_BYTES) problems.push({ code: "doc-too-large", path: `${at}.doc.path`, message: `准则文档超过 ${MAX_DOC_BYTES} 字节` });
					else {
						try {
							const buf = fs.readFileSync(real);
							docShaActual = sha256(buf);
							docContent = buf.toString("utf8");
							docAbs = real;
							const lineCount = docContent.length === 0 ? 0 : docContent.split("\n").length;
							if (lineCount > MAX_DOC_LINES) {
								problems.push({
									code: "doc-too-many-lines",
									path: `${at}.doc.path`,
									message: `准则文档 ${lineCount} 行 > ${MAX_DOC_LINES}（单次 read 会截断，永远读不全）；请拆分`,
								});
							}
							if (typeof rule.doc.sha256 === "string" && docShaActual !== rule.doc.sha256) {
								problems.push({
									code: "doc-sha-mismatch",
									path: `${at}.doc.sha256`,
									message: `准则文档哈希不一致（声明 ${rule.doc.sha256.slice(0, 12)}… 实测 ${docShaActual.slice(0, 12)}…）：改文档需重新批准并更新 sha256`,
								});
							}
							docs[docRel] = { path: docRel, abs: docAbs, sha256: docShaActual, content: docContent };
						} catch (error) {
							problems.push({ code: "doc-read", path: `${at}.doc.path`, message: `读取失败：${error.message}` });
						}
					}
				}
			}
		}
		const match = [];
		if (!Array.isArray(rule.match) || rule.match.length === 0) {
			problems.push({ code: "rule-match", path: `${at}.match`, message: "match 必须是非空数组" });
		} else {
			for (let j = 0; j < rule.match.length; j += 1) {
				const normalized = normalizeMatcher(rule.match[j], j, problems, at);
				if (normalized) match.push(normalized);
			}
		}
		const addedCodes = problems.slice(before).map((p) => p.code);
		if (addedCodes.some((code) => code !== "doc-sha-mismatch")) structuralError = true;
		rules.push({
			id: typeof rule.id === "string" ? rule.id : `rule-${i}`,
			title: typeof rule.title === "string" ? rule.title : "",
			enabled: rule.enabled === true,
			doc: { path: docRel || "", sha256: docShaActual || "", declaredSha256: isRecord(rule.doc) ? rule.doc.sha256 : "" },
			match,
			action: rule.action,
			approval: isRecord(rule.approval) ? { ...rule.approval } : {},
			reason: typeof rule.reason === "string" ? rule.reason : "",
			docAbs,
			docContent,
		});
	}
	const ok = problems.length === 0;
	structuralError = problems.some((p) => p.code !== "doc-sha-mismatch");
	const docsForHash = Object.values(docs)
		.map((d) => ({ path: d.path, sha256: d.sha256 }))
		.sort((a, b) => a.path.localeCompare(b.path));
	const registrySha = typeof registryRaw === "string" ? sha256(registryRaw) : "";
	const stateHash = registrySha
		? sha256(canonicalJson({ registrySha, docs: docsForHash }))
		: "";
	return { ok, problems, rules, docs, structuralError, registrySha, stateHash };
}

/** 读取并校验项目规则；返回 stateHash 以便篡改检测（即使校验失败也尽量给出）。 */
function canonicalMatchers(match) {
	return match.map((m) => canonicalJson(m)).sort();
}

function actionFlags(action) {
	return {
		block: action === "block",
		read: action === "read_doc" || action === "read_doc_then_confirm",
		confirm: action === "confirm" || action === "read_doc_then_confirm",
	};
}

function compareAction(baseAction, curAction) {
	const base = actionFlags(baseAction);
	const cur = actionFlags(curAction);
	if (base.block !== cur.block) return cur.block ? "strengthen" : "weaken";
	const added = ["read", "confirm"].filter((k) => cur[k] && !base[k]);
	const removed = ["read", "confirm"].filter((k) => base[k] && !cur[k]);
	if (added.length && !removed.length) return "strengthen";
	if (removed.length && !added.length) return "weaken";
	if (added.length && removed.length) return "change";
	return "none";
}

function compareMatchers(baseMatch, curMatch) {
	const base = new Set(canonicalMatchers(baseMatch));
	const cur = new Set(canonicalMatchers(curMatch));
	const removed = [...base].filter((m) => !cur.has(m));
	const added = [...cur].filter((m) => !base.has(m));
	if (removed.length === 0 && added.length === 0) return "none";
	if (removed.length === 0 && added.length > 0) return "strengthen";
	if (added.length === 0 && removed.length > 0) return "weaken";
	return "change";
}

/** 比对基线与当前快照，逐条分类；remove/disable/weaken/doc 变更/不确定变更必须人工批准。 */
export function diffSnapshots(base, current) {
	const changes = [];
	const baseRules = new Map((base?.rules ?? []).map((r) => [r.id, r]));
	const curRules = new Map((current?.rules ?? []).map((r) => [r.id, r]));
	for (const [id, cur] of curRules) {
		const prev = baseRules.get(id);
		if (!prev) {
			changes.push({ id, kind: "add", approvalRequired: false, detail: "新增规则（自动生效）" });
			continue;
		}
		const entries = [];
		if (prev.enabled && !cur.enabled) entries.push({ id, kind: "disable", approvalRequired: true, detail: "规则被禁用" });
		if (!prev.enabled && cur.enabled) entries.push({ id, kind: "strengthen", approvalRequired: false, detail: "规则重新启用（收紧）" });
		const prevAction = compareAction(prev.action, cur.action);
		if (prevAction === "strengthen") entries.push({ id, kind: "strengthen", approvalRequired: false, detail: `action ${prev.action} → ${cur.action}` });
		else if (prevAction !== "none") entries.push({ id, kind: prevAction, approvalRequired: true, detail: `action ${prev.action} → ${cur.action}` });
		const prevMatch = compareMatchers(prev.match, cur.match);
		if (prevMatch === "strengthen") entries.push({ id, kind: "strengthen", approvalRequired: false, detail: "matcher 扩大（收紧）" });
		else if (prevMatch !== "none") entries.push({ id, kind: prevMatch, approvalRequired: true, detail: "matcher 缩小/改写（可能放宽）" });
		const prevDoc = prev.doc ?? {};
		const curDoc = cur.doc ?? {};
		if (prevDoc.path !== curDoc.path || prevDoc.sha256 !== curDoc.sha256) {
			entries.push({
				id,
				kind: "doc-change",
				approvalRequired: true,
				detail: `准则文档变更 ${prevDoc.path ?? "?"}(${String(prevDoc.sha256 ?? "").slice(0, 8)}) → ${curDoc.path ?? "?"}(${String(curDoc.sha256 ?? "").slice(0, 8)})`,
			});
		}
		changes.push(...entries);
	}
	for (const [id, prev] of baseRules) {
		if (!curRules.has(id)) changes.push({ id, kind: "remove", approvalRequired: true, detail: "规则被删除" });
	}
	const requiredIds = [...new Set(changes.filter((c) => c.approvalRequired).map((c) => c.id))].sort();
	return { changes, approvalRequired: requiredIds.length > 0, requiredIds };
}

export function snapshotFromLoaded(loaded, now = new Date()) {
	if (!loaded || loaded.status !== "ok") return null;
	return {
		schema: SNAPSHOT_SCHEMA,
		createdAt: now.toISOString(),
		registrySha: loaded.registrySha,
		stateHash: loaded.stateHash,
		docs: Object.values(loaded.docs)
			.map((d) => ({ path: d.path, sha256: d.sha256 }))
			.sort((a, b) => a.path.localeCompare(b.path)),
		rules: loaded.rules
			.map((r) => ({
				id: r.id,
				title: r.title,
				enabled: r.enabled,
				doc: { path: r.doc.path, sha256: r.doc.sha256 },
				match: r.match,
				action: r.action,
				approval: r.approval,
				reason: r.reason,
			}))
			.sort((a, b) => a.id.localeCompare(b.id)),
	};
}

export function currentSnapshot(loaded, now = new Date()) {
	if (!loaded) return null;
	if (loaded.status === "absent") {
		return { schema: SNAPSHOT_SCHEMA, createdAt: now.toISOString(), registrySha: "", stateHash: loaded.stateHash || ABSENT_STATE_HASH, docs: [], rules: [] };
	}
	return {
		schema: SNAPSHOT_SCHEMA,
		createdAt: now.toISOString(),
		registrySha: loaded.registrySha,
		stateHash: loaded.stateHash,
		docs: Object.values(loaded.docs)
			.map((d) => ({ path: d.path, sha256: d.sha256 }))
			.sort((a, b) => a.path.localeCompare(b.path)),
		rules: loaded.rules
			.map((r) => ({
				id: r.id,
				title: r.title,
				enabled: r.enabled,
				doc: { path: r.doc.path, sha256: r.doc.sha256 },
				match: r.match,
				action: r.action,
				approval: r.approval,
				reason: r.reason,
			}))
			.sort((a, b) => a.id.localeCompare(b.id)),
	};
}

export function snapshotFile(root) {
	return path.join(root, SNAPSHOT_REL);
}

export function writeSnapshot(root, loaded, now = new Date()) {
	const snap = snapshotFromLoaded(loaded, now);
	if (!snap) return false;
	return writeJsonAtomic(snapshotFile(root), snap);
}

export function readSnapshot(root) {
	const snap = readJson(snapshotFile(root));
	if (!isRecord(snap)) return null;
	if (snap.schema !== SNAPSHOT_SCHEMA || !Array.isArray(snap.rules)) return null;
	return snap;
}

