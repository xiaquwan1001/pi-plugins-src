import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { maskQuoted } from "pi-bash-guard";
import {
	actionFingerprint,
	hasFullReadEvidence,
	isRulesSurfaceBash,
	loadProjectRules,
	matchingRules,
	sha256,
	validateRegistry,
	writeSnapshot,
} from "../src/engine.mjs";
import { createGuard } from "../src/gate.mjs";

const BIN = fileURLToPath(new URL("../bin/project-rules.mjs", import.meta.url));

function makeProject({ doc = "# Runbook\n\nstep 1\nstep 2\n", action = "read_doc_then_confirm", timeoutMs = 120000, rules } = {}) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "project-rules-test-"));
	const root = path.join(tmp, "repo");
	const agentDir = path.join(tmp, "agent");
	fs.mkdirSync(path.join(root, ".pi", "rules", "docs"), { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(root, ".pi", "rules", "docs", "publish.md"), doc);
	const registry = {
		schema: "pi-project-rules/1",
		version: 1,
		revocation: { policy: "human-required" },
		rules: rules ?? [
			{
				id: "npm-publish",
				title: "npm publish",
				enabled: true,
				doc: { path: ".pi/rules/docs/publish.md", sha256: sha256(doc) },
				match: [
					{ tool: "bash", commandRegex: "(^|[;&|]\\s*)npm\\s+publish\\b" },
					{ tool: "write", pathGlob: ".pi/rules/**" },
				],
				action,
				approval: { timeoutMs, failClosed: true },
				reason: "先读 runbook",
			},
		],
	};
	const registryPath = path.join(root, ".pi", "rules", "registry.json");
	fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
	const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
	return { tmp, root, agentDir, registry, registryPath, doc, env, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

function runCli(args, env) {
	const res = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env });
	return { rc: res.status, out: `${res.stdout}${res.stderr}` };
}

function readEntries(root, content, args = {}) {
	const docAbs = path.join(root, ".pi", "rules", "docs", "publish.md");
	return [
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: docAbs, ...args } }],
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				isError: false,
				content: [{ type: "text", text: content }],
				details: {},
			},
		},
	];
}

function makeCtx({ root, entries = [], hasUI = true, trusted = true, confirmImpl, confirmTimeout }) {
	const state = { confirms: 0, notified: [] };
	const ctx = {
		cwd: root,
		hasUI,
		sessionId: "sess-1",
		isProjectTrusted: () => trusted,
		ui: {
			confirm: (title, message, opts) => {
				state.confirms += 1;
				if (confirmImpl) return confirmImpl(title, message, opts);
				return Promise.resolve(false);
			},
			notify: (message) => state.notified.push(message),
		},
		sessionManager: {
			buildContextEntries: () => entries,
			getBranch: () => entries,
			getSessionId: () => "sess-1",
		},
	};
	if (confirmTimeout !== undefined) {
		state.confirmTimeout = confirmTimeout;
	}
	return { ctx, state };
}

test("validate + matcher：正/负/路径/穿越/dry-run", () => {
	const p = makeProject();
	try {
		const loaded = loadProjectRules(p.root, p.env);
		assert.equal(loaded.status, "ok");
		const rule = loaded.rules[0];
		assert.equal(matchingRules([rule], { toolName: "bash", input: { command: "npm publish --tag latest" } }, { root: p.root }).length, 1);
		assert.equal(matchingRules([rule], { toolName: "bash", input: { command: "npm test" } }, { root: p.root }).length, 0);
		assert.equal(matchingRules([rule], { toolName: "bash", input: { command: "npm publish --dry-run" } }, { root: p.root }).length, 0);
		assert.equal(matchingRules([rule], { toolName: "bash", input: { command: "npm publish --dry-run; rm -rf /" } }, { root: p.root }).length, 1);
		assert.equal(matchingRules([rule], { toolName: "write", input: { path: ".pi/rules/docs/new.md" } }, { root: p.root }).length, 1);
		assert.equal(matchingRules([rule], { toolName: "write", input: { path: "../outside.md" } }, { root: p.root }).length, 0);
	} finally {
		p.cleanup();
	}
});

test("阴控：坏 schema / 重复 id / 非法 regex / doc 逃逸路径 必红", () => {
	const p = makeProject();
	try {
		const base = p.registry;
		const badSchema = validateRegistry({ ...base, schema: "wrong" }, { root: p.root, registryRaw: JSON.stringify(base) });
		assert.equal(badSchema.ok, false);
		assert.ok(badSchema.problems.some((x) => x.code === "schema"));
		const dup = { ...base, rules: [base.rules[0], { ...base.rules[0] }] };
		assert.ok(validateRegistry(dup, { root: p.root, registryRaw: JSON.stringify(dup) }).problems.some((x) => x.code === "rule-duplicate"));
		const badRegex = structuredClone(base);
		badRegex.rules[0].match = [{ tool: "bash", commandRegex: "(a+)+$" }];
		assert.ok(validateRegistry(badRegex, { root: p.root, registryRaw: JSON.stringify(badRegex) }).problems.some((x) => x.code === "matcher-regex"));
		const escape = structuredClone(base);
		escape.rules[0].doc.path = "../outside.md";
		assert.ok(validateRegistry(escape, { root: p.root, registryRaw: JSON.stringify(escape) }).problems.some((x) => x.code === "doc-path"));
	} finally {
		p.cleanup();
	}
});

test("阴控：空夹具 SKIP 非 PASS（CLI validate/diff/audit rc=77）", () => {
	const empty = fs.mkdtempSync(path.join(os.tmpdir(), "project-rules-empty-"));
	try {
		const env = { ...process.env, PI_CODING_AGENT_DIR: path.join(empty, "agent") };
		assert.equal(runCli(["validate", "--cwd", empty], env).rc, 77);
		assert.equal(runCli(["diff", "--cwd", empty], env).rc, 77);
		assert.equal(runCli(["audit", "--cwd", empty], env).rc, 77);
		const out = runCli(["validate", "--cwd", empty], env).out;
		assert.match(out, /SKIP/);
		assert.doesNotMatch(out, /\bPASS\b/);
	} finally {
		fs.rmSync(empty, { recursive: true, force: true });
	}
});

test("CLI validate + snapshot + 阴控：改 doc 1 字节必红，恢复后绿", () => {
	const p = makeProject();
	try {
		assert.equal(runCli(["validate", "--cwd", p.root], p.env).rc, 0);
		assert.equal(runCli(["snapshot", "--cwd", p.root], p.env).rc, 0);
		assert.ok(fs.existsSync(path.join(p.root, ".pi/rules/snapshot.json")));
		fs.writeFileSync(path.join(p.root, ".pi/rules/docs/publish.md"), `${p.doc}x`);
		const bad = runCli(["validate", "--cwd", p.root], p.env);
		assert.equal(bad.rc, 1);
		assert.match(bad.out, /doc-sha-mismatch/);
		fs.writeFileSync(path.join(p.root, ".pi/rules/docs/publish.md"), p.doc);
		assert.equal(runCli(["validate", "--cwd", p.root], p.env).rc, 0);
	} finally {
		p.cleanup();
	}
});

test("阴控：未批准删规则 diff rc=1；加规则 diff rc=0；有审批台账 diff rc=0", async () => {
	const p = makeProject();
	try {
		assert.equal(runCli(["snapshot", "--cwd", p.root], p.env).rc, 0);
		// 加规则（自动生效）
		const added = structuredClone(p.registry);
		added.rules.push({
			...added.rules[0],
			id: "extra-rule",
		});
		fs.writeFileSync(p.registryPath, JSON.stringify(added, null, 2));
		assert.equal(runCli(["diff", "--cwd", p.root], p.env).rc, 0);
		// 删规则（需批准）
		const removed = { ...p.registry, rules: [] };
		fs.writeFileSync(p.registryPath, JSON.stringify(removed, null, 2));
		const diff = runCli(["diff", "--cwd", p.root], p.env);
		assert.equal(diff.rc, 1);
		assert.match(diff.out, /NEEDS-APPROVAL remove npm-publish/);
		// 写入人类确认台账（模拟扩展 confirm 后的 ledger 行）：匹配当前 stateHash 才通过
		const loaded = loadProjectRules(p.root, p.env);
		const { appendApproval } = await import("../src/engine.mjs");
		appendApproval(path.join(p.agentDir, "state", "project-rules"), {
			stateHash: loaded.stateHash,
			ruleIds: ["npm-publish"],
			approvedBy: "ui-confirm",
			nonce: "test",
		});
		assert.equal(runCli(["diff", "--cwd", p.root], p.env).rc, 0);
	} finally {
		p.cleanup();
	}
});

test("CLI selftest rc=0", () => {
	const res = runCli(["selftest"], process.env);
	assert.equal(res.rc, 0, res.out);
	assert.match(res.out, /SUMMARY selftest pass=\d+ fail=0/);
});

test("阴控：未读准则文档 ⇒ 拦截，并给出绝对路径与修法", async () => {
	const p = makeProject();
	try {
		const guard = createGuard({ env: p.env });
		const { ctx } = makeCtx({ root: p.root, entries: [] });
		guard.init(ctx);
		const res = await guard.onToolCall({ toolName: "bash", toolCallId: "c1", input: { command: "npm publish" } }, ctx);
		assert.equal(res.block, true);
		assert.match(res.reason, /先读准则/);
		assert.ok(res.reason.includes(path.join(p.root, ".pi/rules/docs/publish.md")));
	} finally {
		p.cleanup();
	}
});

test("读完准则 + 单次 confirm：第一次 confirm 放行，第二次调用必须再次确认", async () => {
	const p = makeProject();
	try {
		const guard = createGuard({ env: p.env });
		const entries = readEntries(p.root, p.doc);
		const { ctx, state } = makeCtx({ root: p.root, entries, confirmImpl: () => Promise.resolve(true) });
		guard.init(ctx);
		const call = { toolName: "bash", toolCallId: "c1", input: { command: "npm publish" } };
		assert.equal(await guard.onToolCall(call, ctx), undefined);
		assert.equal(state.confirms, 1);
		// 第二次同样调用：单次授权不落会话状态，必须再问
		const call2 = { ...call, toolCallId: "c2" };
		assert.equal(await guard.onToolCall(call2, ctx), undefined);
		assert.equal(state.confirms, 2);
	} finally {
		p.cleanup();
	}
});

test("阴控：截断/offset 读不算读过；doc 改 1 字节后旧读取证据失效", async () => {
	const p = makeProject();
	try {
		const docAbs = path.join(p.root, ".pi/rules/docs/publish.md");
		assert.equal(hasFullReadEvidence(readEntries(p.root, p.doc.slice(0, 10)), { docAbs, docContent: p.doc, cwd: p.root }), false);
		assert.equal(hasFullReadEvidence(readEntries(p.root, p.doc, { offset: 1 }), { docAbs, docContent: p.doc, cwd: p.root }), false);
		assert.equal(hasFullReadEvidence(readEntries(p.root, p.doc, { limit: 1 }), { docAbs, docContent: p.doc, cwd: p.root }), false);
		assert.equal(hasFullReadEvidence(readEntries(p.root, p.doc), { docAbs, docContent: p.doc, cwd: p.root }), true);
		// 文档改 1 字节：旧证据（旧内容）对不上新内容
		const changed = `${p.doc}x`;
		fs.writeFileSync(path.join(p.root, ".pi/rules/docs/publish.md"), changed);
		const guard = createGuard({ env: p.env });
		const { ctx } = makeCtx({ root: p.root, entries: readEntries(p.root, p.doc), confirmImpl: () => Promise.resolve(true) });
		guard.init(ctx);
		const res = await guard.onToolCall({ toolName: "bash", toolCallId: "c1", input: { command: "npm publish" } }, ctx);
		assert.equal(res.block, true);
		assert.match(res.reason, /先读准则/);
	} finally {
		p.cleanup();
	}
});

test("阴控：无 UI（headless）confirm 类规则直接 block", async () => {
	const p = makeProject();
	try {
		const guard = createGuard({ env: p.env });
		const entries = readEntries(p.root, p.doc);
		const { ctx } = makeCtx({ root: p.root, entries, hasUI: false, confirmImpl: () => Promise.resolve(true) });
		guard.init(ctx);
		const res = await guard.onToolCall({ toolName: "bash", toolCallId: "c1", input: { command: "npm publish" } }, ctx);
		assert.equal(res.block, true);
		assert.match(res.reason, /无 UI|fail-closed/);
	} finally {
		p.cleanup();
	}
});

test("阴控：hub confirm 超时（永不返回）⇒ 扩展侧 timeout fail-closed", async () => {
	const p = makeProject({ timeoutMs: 30 });
	try {
		const guard = createGuard({ env: p.env });
		const entries = readEntries(p.root, p.doc);
		const { ctx } = makeCtx({ root: p.root, entries, confirmImpl: () => new Promise(() => {}) });
		guard.init(ctx);
		const started = Date.now();
		const res = await guard.onToolCall({ toolName: "bash", toolCallId: "c1", input: { command: "npm publish" } }, ctx);
		const elapsed = Date.now() - started;
		assert.equal(res.block, true);
		assert.match(res.reason, /confirm|fail-closed|拦截/);
		assert.ok(elapsed < 1500, `timeout 未生效（elapsed=${elapsed}ms）`);
	} finally {
		p.cleanup();
	}
});

test("阴控：规则面写入无 confirm 拦截；confirm 后放行并写台账，diff 由红转绿", async () => {
	const p = makeProject();
	try {
		assert.equal(runCli(["snapshot", "--cwd", p.root], p.env).rc, 0);
		const guard = createGuard({ env: p.env });
		const removed = { ...p.registry, rules: [] };
		const nextContent = JSON.stringify(removed, null, 2);

		// 无 confirm（拒绝）⇒ 扩展拦截
		const { ctx: ctxDeny } = makeCtx({ root: p.root, confirmImpl: () => Promise.resolve(false) });
		guard.init(ctxDeny);
		const blocked = await guard.onToolCall(
			{ toolName: "write", toolCallId: "w1", input: { path: ".pi/rules/registry.json", content: nextContent } },
			ctxDeny,
		);
		assert.equal(blocked.block, true);
		// 外部直接删规则（模拟未批准改动）⇒ CLI diff rc=1
		fs.writeFileSync(p.registryPath, nextContent);
		assert.equal(runCli(["diff", "--cwd", p.root], p.env).rc, 1);

		// 恢复后走 confirm 通道：允许一次写入 → 写盘 → tool_result 落台账 → diff rc=0
		fs.writeFileSync(p.registryPath, JSON.stringify(p.registry, null, 2));
		guard.init(ctxDeny);
		const { ctx: ctxAllow, state } = makeCtx({ root: p.root, confirmImpl: () => Promise.resolve(true) });
		guard.init(ctxAllow);
		const event = { toolName: "write", toolCallId: "w2", input: { path: ".pi/rules/registry.json", content: nextContent } };
		assert.equal(await guard.onToolCall(event, ctxAllow), undefined);
		assert.equal(state.confirms, 1);
		fs.writeFileSync(p.registryPath, nextContent);
		guard.onToolResult({ ...event, type: "tool_result", isError: false });
		assert.equal(runCli(["diff", "--cwd", p.root], p.env).rc, 0);
	} finally {
		p.cleanup();
	}
});

test("阴控：会话内外部改动规则面 ⇒ TAMPERED fail-closed（读仍放行）+ 审计落盘", async () => {
	const p = makeProject();
	try {
		const guard = createGuard({ env: p.env });
		const { ctx, state } = makeCtx({ root: p.root, entries: readEntries(p.root, p.doc), confirmImpl: () => Promise.resolve(true) });
		guard.init(ctx);
		// 外部脚本改注册表
		const changed = structuredClone(p.registry);
		changed.rules[0].action = "read_doc";
		fs.writeFileSync(p.registryPath, JSON.stringify(changed, null, 2));
		const res = await guard.onToolCall({ toolName: "bash", toolCallId: "c1", input: { command: "rm -rf tmp" } }, ctx);
		assert.equal(res.block, true);
		assert.match(res.reason, /TAMPERED/);
		assert.ok(state.notified.some((m) => /TAMPERED/.test(m)));
		const readonly = await guard.onToolCall({ toolName: "read", toolCallId: "c2", input: { path: "README.md" } }, ctx);
		assert.equal(readonly, undefined);
		const audit = fs.readFileSync(path.join(p.agentDir, "state", "project-rules", "audit.jsonl"), "utf8");
		assert.match(audit, /"kind":"tamper"/);
	} finally {
		p.cleanup();
	}
});

test("session_compact 后活跃上下文读出证据被挤出 ⇒ 自动回到 NEED_READ", async () => {
	const p = makeProject();
	try {
		const guard = createGuard({ env: p.env });
		let entries = readEntries(p.root, p.doc);
		const { ctx } = makeCtx({ root: p.root, entries, confirmImpl: () => Promise.resolve(true) });
		// makeCtx closes over entries value; swap manager functions to read mutable entries
		ctx.sessionManager.buildContextEntries = () => entries;
		ctx.sessionManager.getBranch = () => entries;
		guard.init(ctx);
		assert.equal(await guard.onToolCall({ toolName: "bash", toolCallId: "c1", input: { command: "npm publish" } }, ctx), undefined);
		entries = [];
		const res = await guard.onToolCall({ toolName: "bash", toolCallId: "c2", input: { command: "npm publish" } }, ctx);
		assert.equal(res.block, true);
		assert.match(res.reason, /先读准则/);
	} finally {
		p.cleanup();
	}
});

test("未受信任项目不加载规则 + fingerprint 绑定 nonce/args", async () => {
	const p = makeProject();
	try {
		const guard = createGuard({ env: p.env });
		const { ctx } = makeCtx({ root: p.root, entries: [], trusted: false });
		guard.init(ctx);
		assert.equal(await guard.onToolCall({ toolName: "bash", toolCallId: "c1", input: { command: "npm publish" } }, ctx), undefined);
		const a = actionFingerprint({ ruleId: "r", docSha: "a".repeat(64), toolName: "bash", args: { command: "x" }, sessionId: "s", nonce: "1" });
		const b = actionFingerprint({ ruleId: "r", docSha: "a".repeat(64), toolName: "bash", args: { command: "y" }, sessionId: "s", nonce: "1" });
		assert.notEqual(a, b);
	} finally {
		p.cleanup();
	}
});

test("阴控：跨会话未批准删规则后，当前调用不再命中规则也必须先重新确认（无 UI 直接 block）", async () => {
	const p = makeProject();
	try {
		assert.equal(runCli(["snapshot", "--cwd", p.root], p.env).rc, 0);
		// 外部把规则整份删掉
		fs.writeFileSync(p.registryPath, JSON.stringify({ ...p.registry, rules: [] }, null, 2));
		const guard = createGuard({ env: p.env });
		const { ctx } = makeCtx({ root: p.root, entries: [], hasUI: false });
		guard.init(ctx);
		const res = await guard.onToolCall({ toolName: "bash", toolCallId: "c1", input: { command: "rm -rf build" } }, ctx);
		assert.equal(res.block, true);
		assert.match(res.reason, /基线漂移|confirm|fail-closed/);
		// 有 UI 且确认后：本会话解除 reconfirm 并写台账
		const { ctx: ctx2, state } = makeCtx({ root: p.root, entries: [], confirmImpl: () => Promise.resolve(true) });
		guard.init(ctx2);
		assert.equal(await guard.onToolCall({ toolName: "bash", toolCallId: "c2", input: { command: "rm -rf build" } }, ctx2), undefined);
		assert.equal(state.confirms, 1);
		assert.equal(runCli(["diff", "--cwd", p.root], p.env).rc, 0);
	} finally {
		p.cleanup();
	}
});

test("阴控：删减准则文档（旧读内容是新内容超串）不算已读；读工具续读提示剥离后仍须全文精确一致", () => {
	const p = makeProject({ doc: "# Runbook\n\nstep 1\nstep 2\nstep 3\n" });
	try {
		const docAbs = path.join(p.root, ".pi/rules/docs/publish.md");
		const oldEntries = readEntries(p.root, p.doc);
		assert.equal(hasFullReadEvidence(oldEntries, { docAbs, docContent: "# Runbook\n\nstep 1\n", cwd: p.root }), false);
		assert.equal(hasFullReadEvidence(oldEntries, { docAbs, docContent: p.doc, cwd: p.root }), true);
		// 读工具截断续读提示剥离后比较；真实截断内容仍不算
		const withNotice = readEntries(p.root, `${p.doc}\n\n[Showing lines 1-4 of 9. Use offset=5 to continue.]`);
		assert.equal(hasFullReadEvidence(withNotice, { docAbs, docContent: p.doc, cwd: p.root }), true);
	} finally {
		p.cleanup();
	}
});

test("heredoc 遮蔽保持等长/偏移：终止行之后的命令与引号都按真实位置判定", () => {
	// 终止行后的真实变异仍命中（掩码不能吞掉或错位终止行之后的文本）
	assert.equal(isRulesSurfaceBash("cat <<'EOF' > /tmp/x\nhello\nEOF\nrm -f .pi/rules/registry.json"), true);
	assert.equal(isRulesSurfaceBash("cat <<'EOF'\nhello\nEOF\nsed -i s/a/b/ .pi/rules/registry.json"), true);
	// 终止行之后的引号内字样仍被遮蔽（偏移错位会把它漏成真变异）
	assert.equal(isRulesSurfaceBash("cat <<'EOF'\nhello\nEOF\necho \"sed -i .pi/rules/registry.json\""), false);
	// heredoc 正文里的变异字样不算（终止行必须被识别并一起遮蔽）
	assert.equal(isRulesSurfaceBash("cat <<'EOF'\nrm -f .pi/rules/registry.json\nEOF"), false);
	assert.equal(isRulesSurfaceBash("cat <<'EOF'\nhello\nEOF\ncat .pi/rules/registry.json"), false);
});

test("规则面 bash 复用 pi-bash-guard 的 maskQuoted：heredoc 掩码保持等长并保留真实改写", () => {
	const command = "cat <<'EOF'\nrm -f .pi/rules/registry.json\nEOF\nsed -i s/a/b/ .pi/rules/registry.json";
	const masked = maskQuoted(command);
	assert.equal(masked.length, command.length);
	assert.equal(isRulesSurfaceBash(command), true);
	assert.equal(isRulesSurfaceBash('cat <<\'EOF\'\necho "sed -i .pi/rules/registry.json"\nEOF'), false);
});

test("阴控：规则面 bash 常见改写路径全部命中（sed -i / cd+重定向 / node -e / git checkout）", () => {
	const p = makeProject();
	try {
		const positives = [
			"sed -i s/a/b/ .pi/rules/registry.json",
			"sed -i.bak s/a/b/ .pi/rules/registry.json",
			"sed --in-place s/a/b/ .pi/rules/registry.json",
			"sed --in-place=.bak s/a/b/ .pi/rules/registry.json",
			"cd .pi/rules && printf {} > registry.json",
			"cd .pi/rules && sed -i s/a/b/ registry.json",
			`node -e "require('fs').writeFileSync('.pi/rules/registry.json','{}')"`,
			"git checkout -- .pi/rules/registry.json",
			"rm -f .pi/rules/docs/publish.md",
			"cat <<EOF > .pi/rules/registry.json\nrm\nEOF",
			"bash -c \"sed -i s/a/b/ .pi/rules/registry.json\"",
			"sh -c \"rm -f .pi/rules/registry.json\"",
		];
		for (const cmd of positives) assert.equal(isRulesSurfaceBash(cmd), true, cmd);
		const negatives = [
			"cat .pi/rules/registry.json",
			"grep foo .pi/rules/docs/publish.md",
			"npm test",
			"sed -n 1,80p .pi/rules/registry.json | grep -i project",
			"perl -ne 'print if /x/' .pi/rules/registry.json",
		];
		for (const cmd of negatives) assert.equal(isRulesSurfaceBash(cmd), false, cmd);
	} finally {
		p.cleanup();
	}
});

test("阴控：引号内的 .pi/rules 与 sed -i / restore / 重定向字样不算规则面变异", () => {
	for (const cmd of [
		'echo "fix: sed -i .pi/rules/registry.json"',
		'git commit -m "fix: restore .pi/rules docs"',
		'echo "updated > .pi/rules/registry.json"',
		'echo "; rm .pi/rules/registry.json"',
	]) assert.equal(isRulesSurfaceBash(cmd), false, cmd);
	// 路径本身在引号里但变异在引号外：仍须命中（不能因为遮蔽引号就漏判）
	assert.equal(isRulesSurfaceBash('sed -i s/a/b/ ".pi/rules/registry.json"'), true);
});

test("阴控：只读 sed/perl 管道（grep -i / -iname 等）不算规则面变异，真 in-place 仍命中", () => {
	for (const cmd of [
		"sed -n 1,80p .pi/rules/registry.json | grep -i project",
		"sed -n '1,80p' .pi/rules/registry.json | grep -iE 'project|rule'",
		"cd .pi/rules && sed -n '1,80p' registry.json | grep -i project",
		"perl -ne 'print if /project/' .pi/rules/registry.json",
	]) assert.equal(isRulesSurfaceBash(cmd), false, cmd);
	for (const cmd of [
		"sed -ni s/a/b/p .pi/rules/registry.json",
		"sed -iE s/a/b/ .pi/rules/registry.json",
		"sed -i -e s/a/b/ .pi/rules/registry.json",
		"perl -pi -e 's/a/b/' .pi/rules/registry.json",
	]) assert.equal(isRulesSurfaceBash(cmd), true, cmd);
});

test("阴控：CLI 快照存在时整份删除 registry.json ⇒ validate/diff/audit 均 rc=1（不得降级 77 SKIP）", () => {
	const p = makeProject();
	try {
		assert.equal(runCli(["snapshot", "--cwd", p.root], p.env).rc, 0);
		fs.rmSync(p.registryPath);
		assert.equal(runCli(["validate", "--cwd", p.root], p.env).rc, 1);
		const diff = runCli(["diff", "--cwd", p.root], p.env);
		assert.equal(diff.rc, 1, diff.out);
		assert.match(diff.out, /NEEDS-APPROVAL remove npm-publish/);
		assert.equal(runCli(["audit", "--cwd", p.root], p.env).rc, 1);
	} finally {
		p.cleanup();
	}
});

test("阴控：会话中外部删除整个注册表 ⇒ TAMPERED fail-closed，后续调用不直接放行", async () => {
	const p = makeProject();
	try {
		const guard = createGuard({ env: p.env });
		const { ctx } = makeCtx({ root: p.root, entries: readEntries(p.root, p.doc), confirmImpl: () => Promise.resolve(true) });
		guard.init(ctx);
		fs.rmSync(p.registryPath);
		const res = await guard.onToolCall({ toolName: "bash", toolCallId: "c1", input: { command: "rm -rf build" } }, ctx);
		assert.equal(res.block, true);
		assert.match(res.reason, /TAMPERED/);
	} finally {
		p.cleanup();
	}
});

test("阴控：doc.sha256 写错时 diff/audit 不得 PASS（与 validate 一致 rc=1）", () => {
	const p = makeProject();
	try {
		assert.equal(runCli(["snapshot", "--cwd", p.root], p.env).rc, 0);
		const bad = structuredClone(p.registry);
		bad.rules[0].doc.sha256 = "0".repeat(64);
		fs.writeFileSync(p.registryPath, JSON.stringify(bad, null, 2));
		assert.equal(runCli(["validate", "--cwd", p.root], p.env).rc, 1);
		assert.equal(runCli(["diff", "--cwd", p.root], p.env).rc, 1);
		assert.equal(runCli(["audit", "--cwd", p.root], p.env).rc, 1);
		// 无仓库快照时同样不得 SKIP 77
		fs.rmSync(path.join(p.root, ".pi/rules/snapshot.json"));
		assert.equal(runCli(["diff", "--cwd", p.root], p.env).rc, 1);
		assert.equal(runCli(["audit", "--cwd", p.root], p.env).rc, 1);
	} finally {
		p.cleanup();
	}
});

test("阴控：活跃上下文走 buildSessionProjection（context_edit 清掉 read 证据 ⇒ block）", async () => {
	const p = makeProject();
	try {
		const guard = createGuard({ env: p.env });
		const entries = readEntries(p.root, p.doc);
		const { ctx } = makeCtx({ root: p.root, entries, confirmImpl: () => Promise.resolve(true) });
		ctx.sessionManager.buildSessionProjection = () => ({ messages: [] });
		guard.init(ctx);
		const res = await guard.onToolCall({ toolName: "bash", toolCallId: "c1", input: { command: "npm publish" } }, ctx);
		assert.equal(res.block, true);
		assert.match(res.reason, /先读准则/);
	} finally {
		p.cleanup();
	}
});

test("阴控：无仓库 snapshot 时自动基线支撑跨会话删规则检测；缺 isProjectTrusted 不生效", async () => {
	const p = makeProject();
	try {
		const g1 = createGuard({ env: p.env });
		const { ctx: c1 } = makeCtx({ root: p.root, entries: [], confirmImpl: () => Promise.resolve(false) });
		g1.init(c1);
		// 外部删规则（无 .pi/rules/snapshot.json）
		fs.writeFileSync(p.registryPath, JSON.stringify({ ...p.registry, rules: [] }, null, 2));
		const g2 = createGuard({ env: p.env });
		const { ctx: c2 } = makeCtx({ root: p.root, entries: [], hasUI: false });
		g2.init(c2);
		const res = await g2.onToolCall({ toolName: "bash", toolCallId: "c1", input: { command: "rm -rf build" } }, c2);
		assert.equal(res.block, true);
		// 跨会话整份删除 registry.json 同样不得静默放行
		fs.rmSync(p.registryPath);
		const g2b = createGuard({ env: p.env });
		const { ctx: c2b } = makeCtx({ root: p.root, entries: [], hasUI: false });
		g2b.init(c2b);
		const res2b = await g2b.onToolCall({ toolName: "bash", toolCallId: "c2b", input: { command: "rm -rf build" } }, c2b);
		assert.equal(res2b.block, true);
		// 会话 2 没确认过 ⇒ 会话 3 仍必须拦（自动基线不得被未批准漂移覆写洗白）
		const g3b = createGuard({ env: p.env });
		const { ctx: c3b } = makeCtx({ root: p.root, entries: [], hasUI: false });
		g3b.init(c3b);
		const res3 = await g3b.onToolCall({ toolName: "bash", toolCallId: "c3", input: { command: "rm -rf build" } }, c3b);
		assert.equal(res3.block, true);
		// 缺 isProjectTrusted 方法 ⇒ 不加载规则（不自造 trust）
		const g3 = createGuard({ env: p.env });
		const { ctx: c3 } = makeCtx({ root: p.root, entries: [] });
		delete c3.isProjectTrusted;
		g3.init(c3);
		assert.equal(await g3.onToolCall({ toolName: "bash", toolCallId: "c2", input: { command: "rm -rf build" } }, c3), undefined);
	} finally {
		p.cleanup();
	}
});
