#!/usr/bin/env node
/**
 * project-rules CLI —— 确定性门禁（0 PASS / 1 FAIL / 77 诚实 SKIP / 2 用法或环境错）。
 *
 * 子命令：
 *   validate [--cwd D]   校验注册表 schema + 准则文档哈希
 *   snapshot [--cwd D]   把当前规则/文档哈希写成 .pi/rules/snapshot.json 基线
 *   diff     [--cwd D]   当前注册表相对快照的漂移；remove/disable/weaken/doc 变更需人类批准（台账匹配则通过）
 *   audit    [--cwd D]   校验 + 漂移 + 审批台账读数
 *   selftest             内置阴性控制（临时夹具，不碰真实仓）
 *
 * 注意：CLI 与扩展共用 src/engine.mjs；CLI 是读数与门禁，不是同 uid 下的授权边界。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	appendApproval,
	canonicalJson,
	currentSnapshot,
	diffSnapshots,
	hasApprovalForState,
	hasFullReadEvidence,
	isRulesSurfaceBash,
	ledgerSummary,
	loadProjectRules,
	matchingRules,
	makeNonce,
	projectRoot,
	readSnapshot,
	sha256,
	snapshotFromLoaded,
	stateRoot,
	validateRegistry,
	actionFingerprint,
	writeSnapshot,
} from "../src/engine.mjs";

const SELF = fileURLToPath(import.meta.url);

function parseArgs(argv) {
	const opts = { cmd: "", cwd: process.cwd(), base: null, json: false };
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--cwd" || a === "--base") {
			const v = argv[++i];
			if (!v) return { error: `${a} 需要参数` };
			if (a === "--cwd") opts.cwd = v;
			else opts.base = v;
		} else if (a === "--json") opts.json = true;
		else if (a === "-h" || a === "--help") opts.help = true;
		else if (!a.startsWith("-") && !opts.cmd) opts.cmd = a;
		else return { error: `未知参数：${a}` };
	}
	return opts;
}

function usage() {
	return [
		"用法: project-rules <validate|snapshot|diff|audit|selftest> [--cwd <dir>] [--base <snapshot.json>] [--json]",
		"退出码: 0 PASS / 1 FAIL / 77 诚实 SKIP（无注册表/空规则/无快照） / 2 用法或环境错",
	].join("\n");
}

function emit(io, text) {
	io.out.push(text);
}

function reportProblems(io, problems) {
	for (const p of problems) emit(io, `  FAIL [${p.code}] ${p.path}: ${p.message}`);
}

function cmdValidate(io, opts) {
	const loaded = loadProjectRules(opts.cwd);
	if (loaded.status === "absent") {
		const snap = readSnapshot(loaded.root);
		if (snap && Array.isArray(snap.rules) && snap.rules.length > 0) {
			emit(io, `FAIL validate 注册表缺失但存在基线快照（基线有 ${snap.rules.length} 条规则；疑似未批准删规则）`);
			return 1;
		}
		emit(io, "SKIP 项目没有 .pi/rules/registry.json（无规则可校验，空夹具不判绿）");
		return 77;
	}
	if (loaded.problems.length > 0) {
		emit(io, `FAIL validate ${loaded.problems.length} 个问题`);
		reportProblems(io, loaded.problems);
		return 1;
	}
	if (loaded.rules.length === 0) {
		emit(io, "SKIP 注册表 rules 为空（空夹具不判绿）");
		return 77;
	}
	emit(io, `PASS validate rules=${loaded.rules.length} stateHash=${loaded.stateHash.slice(0, 12)} root=${loaded.root}`);
	return 0;
}

function cmdSnapshot(io, opts) {
	const loaded = loadProjectRules(opts.cwd);
	if (loaded.status === "absent") {
		emit(io, "SKIP 项目没有 .pi/rules/registry.json");
		return 77;
	}
	if (loaded.problems.length > 0) {
		emit(io, `FAIL snapshot 注册表未通过校验（不写快照）`);
		reportProblems(io, loaded.problems);
		return 1;
	}
	if (loaded.rules.length === 0) {
		emit(io, "SKIP 注册表 rules 为空（空夹具不写快照）");
		return 77;
	}
	if (!writeSnapshot(loaded.root, loaded)) {
		emit(io, "FAIL snapshot 写入 .pi/rules/snapshot.json 失败");
		return 1;
	}
	emit(io, `PASS snapshot rules=${loaded.rules.length} stateHash=${loaded.stateHash.slice(0, 12)}`);
	return 0;
}

function baseSnapshot(loaded, opts) {
	if (opts.base) {
		const file = path.resolve(projectRoot(opts.cwd), opts.base);
		try {
			const raw = JSON.parse(fs.readFileSync(file, "utf8"));
			return raw && Array.isArray(raw.rules) ? raw : null;
		} catch {
			return null;
		}
	}
	return readSnapshot(loaded.root);
}

function cmdDiff(io, opts, { audit = false } = {}) {
	const loaded = loadProjectRules(opts.cwd);
	const label = audit ? "audit" : "diff";
	if (loaded.structuralError) {
		emit(io, `FAIL ${label} 注册表结构校验失败`);
		reportProblems(io, loaded.problems);
		return 1;
	}
	const base = baseSnapshot(loaded, opts);
	if (!base) {
		if (loaded.problems.length > 0) {
			emit(io, `FAIL ${label} 注册表/准则校验存在问题（${loaded.problems.length} 项；修：project-rules validate）`);
			reportProblems(io, loaded.problems);
			return 1;
		}
		emit(io, `SKIP ${label} 缺少基线快照 .pi/rules/snapshot.json（先 snapshot）`);
		return 77;
	}
	if (loaded.rules.length === 0 && !(Array.isArray(base.rules) && base.rules.length > 0)) {
		emit(io, `SKIP ${label} 注册表 rules 为空且基线条目也为空（空夹具不判绿）`);
		return 77;
	}
	const current = currentSnapshot(loaded);
	const diff = diffSnapshots(base, current);
	const stateDir = stateRoot();
	for (const change of diff.changes) {
		emit(io, `  ${change.approvalRequired ? "NEEDS-APPROVAL" : "AUTO"} ${change.kind} ${change.id}: ${change.detail}`);
	}
	if (audit) {
		const ledger = ledgerSummary(stateDir);
		emit(io, `  ledger approvals=${ledger.count} latest=${ledger.latest ? `${ledger.latest.stateHash?.slice(0, 12)} ${new Date(ledger.latest.ts).toISOString?.() ?? ""}` : "-"}`);
	}
	if (loaded.problems.length > 0) {
		emit(io, `  problems=${loaded.problems.length}`);
		reportProblems(io, loaded.problems);
	}
	if (loaded.problems.length > 0 && loaded.status !== "ok") {
		emit(io, `FAIL ${label} 注册表/准则校验存在问题（${loaded.problems.length} 项；修：project-rules validate）`);
		return 1;
	}
	if (!diff.approvalRequired) {
		emit(io, `PASS ${label} 无未批准漂移（changes=${diff.changes.length}）`);
		return 0;
	}
	const approval = hasApprovalForState(stateDir, loaded.stateHash, diff.requiredIds);
	if (approval) {
		emit(io, `PASS ${label} 变更已有人类确认台账（stateHash=${loaded.stateHash.slice(0, 12)} ruleIds=${diff.requiredIds.join(",")}）`);
		return 0;
	}
	emit(io, `FAIL ${label} 未批准规则变更（需人类确认）：${diff.requiredIds.join(",")}（stateHash=${loaded.stateHash.slice(0, 12)}）`);
	return 1;
}

function cmdSelftest(io) {
	const checks = [];
	const check = (name, cond, detail = "") => checks.push({ name, ok: Boolean(cond), detail });
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "project-rules-selftest-"));
	try {
		const root = path.join(tmp, "repo");
		fs.mkdirSync(path.join(root, ".pi", "rules", "docs"), { recursive: true });
		const doc = "# Runbook\n\nstep 1\nstep 2\n";
		fs.writeFileSync(path.join(root, ".pi", "rules", "docs", "publish.md"), doc);
		const registry = {
			schema: "pi-project-rules/1",
			version: 1,
			revocation: { policy: "human-required" },
			rules: [
				{
					id: "npm-publish",
					title: "npm publish",
					enabled: true,
					doc: { path: ".pi/rules/docs/publish.md", sha256: sha256(doc) },
					match: [{ tool: "bash", commandRegex: "(^|[;&|]\\s*)npm\\s+publish\\b" }],
					action: "read_doc_then_confirm",
					approval: { timeoutMs: 120000, failClosed: true },
					reason: "先读 runbook",
				},
			],
		};
		fs.writeFileSync(path.join(root, ".pi", "rules", "registry.json"), JSON.stringify(registry, null, 2));
		const loaded = loadProjectRules(root);
		check("valid-registry", loaded.status === "ok", JSON.stringify(loaded.problems));

		// 空夹具必须 SKIP（不能判 PASS）
		const emptyRoot = path.join(tmp, "empty");
		fs.mkdirSync(emptyRoot, { recursive: true });
		check("empty-fixture-is-skip-not-pass", loadProjectRules(emptyRoot).status === "absent");

		// 阴控：坏 schema 必红
		const bad = validateRegistry({ ...registry, schema: "wrong" }, { root, registryRaw: JSON.stringify(registry) });
		check("neg-bad-schema", bad.ok === false && bad.structuralError === true);

		// 阴控：改 doc 1 字节 ⇒ 校验必红（doc-sha-mismatch，且不是结构性错）
		fs.writeFileSync(path.join(root, ".pi", "rules", "docs", "publish.md"), `${doc}!`);
		const mismatch = loadProjectRules(root);
		check("neg-doc-one-byte", mismatch.status === "invalid" && mismatch.problems.some((p) => p.code === "doc-sha-mismatch"));
		fs.writeFileSync(path.join(root, ".pi", "rules", "docs", "publish.md"), doc);
		check("doc-restored-ok", loadProjectRules(root).status === "ok");

		// matcher 阳/阴控制 + dry-run 放行
		const rule = loadProjectRules(root).rules[0];
		check("match-bash-positive", matchingRules([rule], { toolName: "bash", input: { command: "npm publish --access public" } }, { root }).length === 1);
		check("match-bash-negative", matchingRules([rule], { toolName: "bash", input: { command: "npm test" } }, { root }).length === 0);
		check("match-bash-dry-run", matchingRules([rule], { toolName: "bash", input: { command: "npm publish --dry-run" } }, { root }).length === 0);

		// 阴控：未批准删规则 diff 必红
		const base = snapshotFromLoaded(loadProjectRules(root));
		const removed = { ...registry, rules: [] };
		const candSnap = {
			rules: validateRegistry(removed, { root, registryRaw: JSON.stringify(removed) }).rules.map((r) => ({
				id: r.id,
				enabled: r.enabled,
				doc: { path: r.doc.path, sha256: r.doc.sha256 },
				match: r.match,
				action: r.action,
			})),
		};
		const diffRemove = diffSnapshots(base, candSnap);
		check("neg-unapproved-remove", diffRemove.approvalRequired === true && diffRemove.requiredIds.includes("npm-publish"));

		// 阴控：读证据——完整读取才算；截断/offset/改 doc 1 字节不算
		const docAbs = path.join(root, ".pi", "rules", "docs", "publish.md");
		const mkEntries = (args, content, details) => [
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: docAbs, ...args } }],
				},
			},
			{
				type: "message",
				message: { role: "toolResult", toolCallId: "c1", isError: false, content: [{ type: "text", text: content }], details },
			},
		];
		check("read-evidence-full", hasFullReadEvidence(mkEntries({}, doc), { docAbs, docContent: doc, cwd: root }));
		check("neg-read-truncated", !hasFullReadEvidence(mkEntries({}, doc.slice(0, 8)), { docAbs, docContent: doc, cwd: root }));
		check("neg-read-offset", !hasFullReadEvidence(mkEntries({ offset: 1 }, doc), { docAbs, docContent: doc, cwd: root }));
		check("neg-read-doc-changed", !hasFullReadEvidence(mkEntries({}, doc), { docAbs, docContent: `${doc}x`, cwd: root }));
		check("neg-read-doc-shrunk", !hasFullReadEvidence(mkEntries({}, "# longer\nold\n"), { docAbs, docContent: "# longer\n", cwd: root }));
		check("rules-surface-bash-positive", isRulesSurfaceBash("sed -i s/a/b/ .pi/rules/registry.json") && isRulesSurfaceBash("sed -i.bak s/a/b/ .pi/rules/registry.json") && isRulesSurfaceBash("sed --in-place s/a/b/ .pi/rules/registry.json") && isRulesSurfaceBash("cd .pi/rules && printf {} > registry.json") && isRulesSurfaceBash("git checkout -- .pi/rules/registry.json"));
		check("rules-surface-bash-negative", !isRulesSurfaceBash("cat .pi/rules/registry.json") && !isRulesSurfaceBash("npm test") && !isRulesSurfaceBash("sed -n 1,80p .pi/rules/registry.json | grep -i project"));

		// fingerprint 稳定性 + 一次性语义输入
		const fp1 = actionFingerprint({ ruleId: "npm-publish", docSha: "a".repeat(64), toolName: "bash", args: { command: "npm publish" }, sessionId: "s", nonce: "n1" });
		const fp2 = actionFingerprint({ ruleId: "npm-publish", docSha: "a".repeat(64), toolName: "bash", args: { command: "npm publish" }, sessionId: "s", nonce: "n2" });
		check("fingerprint-bound-nonce", fp1 !== fp2 && canonicalJson({ a: 1, b: 2 }) === canonicalJson({ b: 2, a: 1 }));

		// 审批台账：只有匹配 stateHash + ruleIds 才算
		const stateDir = path.join(tmp, "state");
		const stHash = "b".repeat(64);
		check("neg-ledger-missing", !hasApprovalForState(stateDir, stHash, ["npm-publish"]));
		appendApproval(stateDir, { stateHash: stHash, ruleIds: ["npm-publish"], approvedBy: "ui-confirm", nonce: makeNonce() });
		check("ledger-matching", Boolean(hasApprovalForState(stateDir, stHash, ["npm-publish"])));
		check("neg-ledger-other-rule", !hasApprovalForState(stateDir, stHash, ["other-rule"]));
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
	const failed = checks.filter((c) => !c.ok);
	for (const c of checks) emit(io, `${c.ok ? "PASS" : "FAIL"} selftest:${c.name}${c.ok || !c.detail ? "" : ` (${c.detail})`}`);
	emit(io, `SUMMARY selftest pass=${checks.length - failed.length} fail=${failed.length}`);
	return failed.length === 0 ? 0 : 1;
}

export function main(argv = process.argv.slice(2)) {
	const opts = parseArgs(argv);
	const io = { out: [] };
	if (opts.error) {
		io.out.push(`FAIL ${opts.error}`);
		io.out.push(usage());
		return { rc: 2, out: io.out };
	}
	if (opts.help || !opts.cmd) {
		io.out.push(usage());
		return { rc: opts.help ? 0 : 2, out: io.out };
	}
	let rc;
	switch (opts.cmd) {
		case "validate":
			rc = cmdValidate(io, opts);
			break;
		case "snapshot":
			rc = cmdSnapshot(io, opts);
			break;
		case "diff":
			rc = cmdDiff(io, opts);
			break;
		case "audit":
			rc = cmdDiff(io, opts, { audit: true });
			break;
		case "selftest":
			rc = cmdSelftest(io);
			break;
		default:
			io.out.push(`FAIL 未知子命令：${opts.cmd}`);
			io.out.push(usage());
			rc = 2;
	}
	return { rc, out: io.out };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SELF)) {
	const { rc, out } = main(process.argv.slice(2));
	process.stdout.write(`${out.join("\n")}\n`);
	process.exitCode = rc;
}
