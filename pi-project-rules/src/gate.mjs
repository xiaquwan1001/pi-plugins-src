/**
 * 扩展状态机（可注入 ctx，便于纯 node 单测）。
 *
 * 状态：IDLE → NEED_READ → READ_OK → NEED_CONFIRM → ALLOWED(单次) / BLOCKED。
 * 授权只在本进程内存：confirm 只放行当前这一次 tool_call；不写「以后都允许」的磁盘 token。
 * 磁盘 approval-ledger.jsonl 只作跨会话提示与审计（同 uid 可伪造，不当作授权边界）。
 */
import fs from "node:fs";
import path from "node:path";
import { agentDir, canonPath, readJson, sessionIdOf, writeJsonAtomic } from "pi-plugin-kit";
import {
	appendApproval,
	appendAudit,
	canonicalJson,
	diffSnapshots,
	hasApprovalForState,
	hasFullReadEvidence,
	isRecord,
	isRulesSurfaceCall,
	isRulesSurfacePath,
	loadLocalConfig,
	loadProjectRules,
	makeNonce,
	matchingRules,
	matchRule,
	projectRoot,
	readSnapshot,
	REGISTRY_REL,
	snapshotFile,
	stateRoot,
	validateRegistry,
	actionFingerprint,
	sha256,
	currentSnapshot,
} from "./engine.mjs";

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "tool_search", "context_usage"]);

function activeEntries(ctx) {
	try {
		const sm = ctx?.sessionManager;
		// 优先用应用过 context_edit / 压缩的投影（模型真正看到的上下文）；投影失败按没读过处理。
		if (sm && typeof sm.buildSessionProjection === "function") {
			const projection = sm.buildSessionProjection();
			return Array.isArray(projection?.messages) ? projection.messages : [];
		}
		if (sm && typeof sm.buildContextEntries === "function") return sm.buildContextEntries();
		if (sm && typeof sm.getBranch === "function") return sm.getBranch();
	} catch {
		/* fail-closed：读不到活跃上下文 ⇒ 视为没读过准则 */
	}
	return [];
}

function autoBaselineFileOf(stateDir, root) {
	return path.join(stateDir, "baselines", `${sha256(root)}.json`);
}

async function askConfirm(ctx, title, message, timeoutMs) {
	if (!ctx || ctx.hasUI !== true || typeof ctx.ui?.confirm !== "function") {
		return { ok: false, reason: "no-ui" };
	}
	let timer;
	try {
		const answer = ctx.ui.confirm(title, message, { timeout: timeoutMs });
		const timeout = new Promise((resolve) => {
			timer = setTimeout(() => resolve(false), Math.max(1, timeoutMs));
		});
		const value = await Promise.race([Promise.resolve(answer).then((v) => v === true), timeout]);
		return value === true ? { ok: true } : { ok: false, reason: "denied-or-timeout" };
	} catch (error) {
		return { ok: false, reason: `error:${error?.message ?? "confirm"}` };
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function ruleDoc(rule) {
	return { abs: rule.docAbs, content: rule.docContent, path: rule.doc.path, sha: rule.doc.sha256, declared: rule.doc.declaredSha256 };
}

function changedIdsForCandidate(loaded, input) {
	if (!loaded || !isRecord(input)) return [];
	const changed = [];
	const target = input.path;
	if (typeof target === "string" && isRulesSurfacePath(target, { root: loaded.root })) {
		if (/(^|\/)registry\.json$/.test(target)) {
			if (typeof input.content === "string") {
				try {
					const candidate = JSON.parse(input.content);
					const validated = validateRegistry(candidate, { root: loaded.root, registryRaw: input.content });
					const base = currentSnapshot(loaded);
					const candSnap = {
						rules: validated.rules.map((r) => ({
							id: r.id,
							enabled: r.enabled,
							doc: { path: r.doc.path, sha256: r.doc.sha256 },
							match: r.match,
							action: r.action,
						})),
					};
					const diff = diffSnapshots(base, candSnap);
					for (const c of diff.changes) changed.push(c.id);
				} catch {
					/* 候选无法解析：仍要确认，但列不出受影响 id */
				}
			}
		} else {
			const rel = target.replace(/\\/g, "/");
			for (const rule of loaded.rules ?? []) {
				if (rel.endsWith(rule.doc.path) || rule.doc.path.endsWith(rel)) changed.push(rule.id);
			}
		}
	}
	return [...new Set(changed)].sort();
}

export function createGuard({ env = process.env, now = () => Date.now() } = {}) {
	return new ProjectRulesGuard({ env, now });
}

function checkTamper(guard, event, ctx, current, pendingKey) {
	if (guard.baselineHash && current.stateHash !== guard.baselineHash && !guard.pendingWrites.has(pendingKey)) {
		guard.tampered = true;
		const reason = `project-rules: 检测到规则/准则在会话中被未经确认的改动（TAMPERED，基线 ${guard.baselineHash.slice(0, 12)} → 当前 ${String(current.stateHash || "absent").slice(0, 12)}）；受保护动作已 fail-closed。`;
		guard._notify(ctx, reason, "error");
		guard._audit({ kind: "tamper", baselineHash: guard.baselineHash, stateHash: current.stateHash, toolName: event.toolName });
	}
	if (!guard.tampered) return null;
	if (READ_ONLY_TOOLS.has(event.toolName)) return { result: undefined };
	return {
		result: guard._block(
			`project-rules TAMPERED：会话内规则面出现未经本进程确认的改动，受保护动作 fail-closed${guard.needsReconfirm ? "（需重新确认）" : ""}。请人工核对 ${path.join(guard.root, ".pi/rules")} 后重启会话。`,
		),
	};
}

async function handleRulesSurface(guard, event, ctx, current, call, cfg, pendingKey) {
	const cwd = ctx?.cwd || guard.root;
	if (!isRulesSurfaceCall(call, { root: guard.root, cwd })) return null;
	if (current.structuralError) {
		return {
			result: guard._block(`project-rules 注册表校验失败（fail-closed）：${current.problems.slice(0, 3).map((p) => p.message).join("；")}`),
		};
	}
	const oldHash = current.registrySha || "";
	let newHash = "";
	let detail = "";
	if (event.toolName === "write" && typeof call.input.content === "string") {
		newHash = sha256(call.input.content);
		detail = `write ${call.input.path}（${oldHash ? oldHash.slice(0, 12) : "-"} → ${newHash.slice(0, 12)}）`;
	} else if (event.toolName === "edit") {
		newHash = sha256(`${call.input.oldText ?? ""}\n=>\n${call.input.newText ?? ""}`);
		detail = `edit ${call.input.path}（近似新哈希 ${newHash.slice(0, 12)}）`;
	} else {
		detail = `bash: ${String(call.input.command ?? "").slice(0, 200)}`;
	}
	const affected = changedIdsForCandidate(current, call.input);
	const message = [
		detail,
		`影响规则：${affected.length ? affected.join(", ") : "（无法从候选内容列出）"}`,
		"同 uid 无机械授权边界；确认只允许这一次写入，写完重读校验并落审计。",
	].join("\n");
	const verdict = await askConfirm(ctx, "project-rules: 规则面变更需人类确认", message, cfg.confirmTimeoutMs);
	if (!verdict.ok) {
		guard._audit({ kind: "rules-surface-blocked", toolName: event.toolName, reason: verdict.reason });
		return {
			result: guard._block(`project-rules: 规则面变更（.pi/rules/**）需人类确认（${verdict.reason}，无 UI/超时/拒绝一律 fail-closed）。`),
		};
	}
	guard.pendingWrites.set(pendingKey, {
		kind: "rules-surface",
		toolName: event.toolName,
		affectedIds: affected,
		oldHash: current.stateHash || "",
		oldSnapshot: currentSnapshot(current),
		nonce: makeNonce(),
	});
	guard._audit({ kind: "rules-surface-confirm", toolName: event.toolName, affectedIds: affected, oldHash: current.stateHash || "" });
	return { result: undefined };
}

function handleReadGate(guard, event, ctx, hits, cwd) {
	const blocked = hits.find((r) => r.action === "block");
	if (blocked) {
		guard._audit({ kind: "rule-block", ruleId: blocked.id, toolName: event.toolName });
		return { result: guard._block(`project-rules: 规则 ${blocked.id}（${blocked.title}）无条件拦截：${blocked.reason}`) };
	}

	const entries = activeEntries(ctx);
	const needRead = [];
	for (const rule of hits) {
		if (rule.action !== "read_doc" && rule.action !== "read_doc_then_confirm") continue;
		const doc = ruleDoc(rule);
		if (!hasFullReadEvidence(entries, { docAbs: doc.abs, docContent: doc.content, cwd, env: guard.env })) {
			needRead.push({ rule, doc });
		}
	}
	if (needRead.length === 0) return null;
	const lines = needRead.map(
		({ rule, doc }) =>
			`- 规则 ${rule.id}：${rule.reason}\n  先完整读取 ${doc.abs}（sha256 ${doc.sha})，用 read 读全文（不要 offset/limit），读完重试本动作。`,
	);
	guard._audit({ kind: "read-required", ruleIds: needRead.map((x) => x.rule.id), toolName: event.toolName });
	return { result: guard._block(`project-rules: 命中规则需先读准则文档\n${lines.join("\n")}`) };
}

async function handleConfirm(guard, event, ctx, current, call, hits, driftGate, cfg) {
	const docMismatch = current.problems.some((p) => p.code === "doc-sha-mismatch");
	const needConfirm = driftGate || hits.some((r) => r.action === "confirm" || r.action === "read_doc_then_confirm") || docMismatch;
	if (!needConfirm) return undefined;

	if (!ctx || ctx.hasUI !== true || typeof ctx.ui?.confirm !== "function") {
		const ids = hits.length ? hits.map((r) => r.id) : guard.reconfirmRuleIds;
		guard._audit({ kind: "confirm-blocked", ruleIds: ids, reason: "no-ui", toolName: event.toolName });
		return guard._block(
			`project-rules: ${hits.length ? `命中规则 ${ids.join(", ")}` : `规则基线漂移（${ids.join(", ")}）`} 需要单次人工 confirm，但当前无 UI（-p/json/headless）⇒ fail-closed。`,
		);
	}

	const nonce = makeNonce();
	const fingerprints = hits.map((rule) =>
		actionFingerprint({
			ruleId: rule.id,
			docSha: rule.doc.sha256,
			toolName: event.toolName,
			args: call.input,
			sessionId: guard.sessionId,
			nonce,
		}),
	);
	const ruleTimeouts = hits.map((r) => Number(r.approval?.timeoutMs)).filter((n) => Number.isFinite(n) && n > 0);
	const timeoutMs = ruleTimeouts.length ? Math.min(...ruleTimeouts) : cfg.confirmTimeoutMs;
	const message = [
		...hits.map((rule, i) => `规则 ${rule.id}（${rule.title}）：${rule.reason}\n  准则 ${rule.doc.path} sha256 ${rule.doc.sha256}\n  fingerprint ${fingerprints[i]}`),
		guard.needsReconfirm ? `规则基线相对快照发生变化（${guard.reconfirmRuleIds.join(", ")}），需重新确认当前 stateHash ${current.stateHash.slice(0, 12)}` : "",
		docMismatch ? "存在准则哈希与注册表声明不一致（视为规则变更）" : "",
		`动作：${event.toolName} ${canonicalJson(call.input).slice(0, 300)}`,
		"确认只放行这一次调用（单次授权，不产生本会话免确认态）。",
	]
		.filter(Boolean)
		.join("\n");
	const verdict = await askConfirm(ctx, `project-rules: 确认执行 ${event.toolName}`, message, timeoutMs);
	if (!verdict.ok) {
		guard._audit({ kind: "confirm-blocked", ruleIds: hits.length ? hits.map((r) => r.id) : guard.reconfirmRuleIds, reason: verdict.reason, toolName: event.toolName, nonce });
		return guard._block(
			`project-rules: 人工确认未通过（${verdict.reason}；超时/断连/无客户端一律 fail-closed），动作被拦截。`,
		);
	}
	for (const rule of hits) {
		guard._audit({ kind: "action-confirm", ruleId: rule.id, docSha: rule.doc.sha256, toolName: event.toolName, nonce });
	}
	if (guard.needsReconfirm) {
		guard.needsReconfirm = false;
		const reconfirmIds = hits.length ? [...new Set([...guard.reconfirmRuleIds, ...hits.map((r) => r.id)])].sort() : guard.reconfirmRuleIds;
		appendApproval(
			guard.stateDir,
			{
				stateHash: current.stateHash,
				registrySha: current.registrySha,
				ruleIds: reconfirmIds,
				cwd: guard.root,
				sessionId: guard.sessionId,
				approvedBy: "ui-confirm",
				nonce,
			},
			guard.now(),
		);
		writeJsonAtomic(autoBaselineFileOf(guard.stateDir, guard.root), currentSnapshot(current));
		guard._audit({ kind: "reconfirm-approved", stateHash: current.stateHash, ruleIds: reconfirmIds });
	}
	return undefined;
}

export class ProjectRulesGuard {
	constructor({ env = process.env, now = () => Date.now() } = {}) {
		this.env = env;
		this.now = now;
		this.root = "";
		this.stateDir = "";
		this.sessionId = "";
		this.baselineHash = "";
		this.tampered = false;
		this.structuralInvalid = false;
		this.needsReconfirm = false;
		this.pendingWrites = new Map();
		this.loaded = null;
	}

	init(ctx) {
		this.root = projectRoot(ctx?.cwd || process.cwd(), this.env);
		this.stateDir = path.join(agentDir(this.env), "state", "project-rules");
		this.sessionId = sessionIdOf(ctx);
		this.pendingWrites.clear();
		this.tampered = false;
		this.loaded = loadProjectRules(this.root, this.env);
		this.baselineHash = this.loaded.stateHash || "";
		this.structuralInvalid = this.loaded.status === "invalid" && this.loaded.structuralError;
		this.needsReconfirm = false;
		this.reconfirmRuleIds = [];
		{
			const autoFile = autoBaselineFileOf(this.stateDir, this.root);
			const autoSnap = readJson(autoFile);
			const projectSnap = readSnapshot(this.root);
			const snap = projectSnap || (autoSnap && Array.isArray(autoSnap.rules) ? autoSnap : null);
			let driftDiff = null;
			let driftApproved = false;
			if (snap && snap.stateHash && snap.stateHash !== this.loaded.stateHash) {
				driftDiff = diffSnapshots(snap, currentSnapshot(this.loaded));
				if (driftDiff.approvalRequired) {
					driftApproved = Boolean(hasApprovalForState(this.stateDir, this.loaded.stateHash, driftDiff.requiredIds));
					if (!driftApproved) {
						this.needsReconfirm = true;
						this.reconfirmRuleIds = driftDiff.requiredIds;
					}
				}
			}
			// 没有仓库快照时，用状态根里的自动基线支撑跨会话漂移检测（首次 session_start 记录）。
			// 漂移未批准时不得覆写基线，否则下一个会话会把未批准改动洗白；整份删除注册表也不覆写基线。
			if (!autoSnap && this.loaded.status === "ok") {
				writeJsonAtomic(autoFile, currentSnapshot(this.loaded));
			} else if (
				autoSnap &&
				this.loaded.status === "ok" &&
				autoSnap.stateHash !== this.loaded.stateHash &&
				driftDiff &&
				(!driftDiff.approvalRequired || driftApproved)
			) {
				writeJsonAtomic(autoFile, currentSnapshot(this.loaded));
			}
		}
		return this.loaded;
	}

	_block(reason) {
		return { block: true, reason };
	}

	_notify(ctx, message, level = "warning") {
		try {
			ctx?.ui?.notify?.(message, level);
		} catch {
			/* notify 不是关键路径 */
		}
	}

	_audit(fields) {
		appendAudit(this.stateDir, { cwd: this.root, sessionId: this.sessionId, ...fields }, this.now());
	}

	async onToolCall(event, ctx) {
		if (!event || typeof event.toolName !== "string") return undefined;
		if (this.root && ctx?.cwd && projectRoot(ctx.cwd, this.env) !== this.root) {
			this.init(ctx);
		}
		if (!this.root) this.init(ctx);
		if (typeof ctx?.isProjectTrusted !== "function" || ctx.isProjectTrusted() !== true) return undefined;
		const cfg = loadLocalConfig(this.env);
		if (!cfg.enabled) return undefined;

		const current = loadProjectRules(this.root, this.env);
		this.loaded = current;

		// 篡改检测：会话中出现未经本进程确认的状态变化（含整份删除注册表）⇒ TAMPERED fail-closed。
		// 只豁免当前这个已确认的写调用（按 toolCallId 绑定），不做全局 pending 豁免（P2-7）。
		const pendingKey = typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : "__last__";
		const tamper = checkTamper(this, event, ctx, current, pendingKey);
		if (tamper) return tamper.result;

		const cwd = ctx?.cwd || this.root;
		const call = { toolName: event.toolName, input: isRecord(event.input) ? event.input : {} };

		// 默认 meta 规则（不可撤下）：.pi/rules/** 写 / 改规则面的 bash 命令必须人类确认。
		const surface = await handleRulesSurface(this, event, ctx, current, call, cfg, pendingKey);
		if (surface) return surface.result;

		if (current.structuralError) {
			if (READ_ONLY_TOOLS.has(event.toolName)) return undefined;
			return this._block(
				`project-rules 注册表/准则校验失败（fail-closed）：${current.problems.slice(0, 3).map((p) => p.message).join("；")}。修：project-rules validate`,
			);
		}

		const enabled = current.status === "absent" ? [] : (current.rules ?? []).filter((r) => r.enabled);
		const hits = matchingRules(enabled, call, { root: this.root, cwd });
		// 跨会话规则漂移（未批准 remove/disable/weaken/doc 变更）：受保护动作一律先重新确认，
		// 即使删掉规则后当前调用已经不再命中任何规则（否则删规则即可绕过）。
		const driftGate = this.needsReconfirm && !READ_ONLY_TOOLS.has(event.toolName);
		if (hits.length === 0 && !driftGate) return undefined;

		const readGate = handleReadGate(this, event, ctx, hits, cwd);
		if (readGate) return readGate.result;

		return await handleConfirm(this, event, ctx, current, call, hits, driftGate, cfg);
	}

	onToolResult(event) {
		if (!event) return;
		const resultKey = typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : "__last__";
		const pending = this.pendingWrites.get(resultKey);
		if (!pending) return;
		this.pendingWrites.delete(resultKey);
		const current = loadProjectRules(this.root, this.env);
		this.loaded = current;
		this.baselineHash = current.stateHash || this.baselineHash;
		this.structuralInvalid = current.status === "invalid" && current.structuralError;
		if (pending.kind === "rules-surface") {
			const changed = current.stateHash !== pending.oldHash;
			if (changed && !event.isError) {
				const nextSnapshot = currentSnapshot(current);
				const diff = diffSnapshots(pending.oldSnapshot, nextSnapshot);
				const ruleIds = diff.requiredIds.length ? diff.requiredIds : pending.affectedIds;
				appendApproval(
					this.stateDir,
					{
						stateHash: current.stateHash,
						registrySha: current.registrySha,
						ruleIds,
						cwd: this.root,
						sessionId: this.sessionId,
						approvedBy: "ui-confirm",
						nonce: pending.nonce,
						toolName: pending.toolName,
					},
					this.now(),
				);
				if (current.status !== "absent") writeJsonAtomic(autoBaselineFileOf(this.stateDir, this.root), currentSnapshot(current));
				this._audit({
					kind: "rules-surface-written",
					toolName: pending.toolName,
					oldHash: pending.oldHash,
					stateHash: current.stateHash,
					ruleIds,
					valid: current.status === "ok",
				});
			} else {
				this._audit({
					kind: "rules-surface-write-no-change",
					toolName: pending.toolName,
					isError: event.isError === true,
					stateHash: current.stateHash,
				});
			}
		}
	}
}

export function evaluateCallOnce(guard, event, ctx) {
	return guard.onToolCall(event, ctx);
}
