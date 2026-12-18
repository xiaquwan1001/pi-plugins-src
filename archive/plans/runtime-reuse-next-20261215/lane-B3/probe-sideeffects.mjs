// lane B3 probe — ambientExtensions=on 的副作用取证 + 跨 cwd 首个 on 子会话 bindExtensions 按扩展拆解。
//
// 同进程先起一个「父会话」（12 个 ambient 扩展，rpc + UI 名册），再起形如 pi-subagents 前台子会话的
// 「子会话」（one DefaultResourceLoader + one AgentSession，与 child-session.ts:575-588 同形）：
//   off  : noExtensions=true，同 cwd
//   on   : noExtensions=false，同 cwd（副作用对照）
//   cross: noExtensions=false，跨 cwd（复现 5 s 的 bindExtensions 并按扩展拆 session_start）
//
// 所有可写状态都改道到 lane-B3/tmp（PI_CODING_AGENT_DIR / PI_MAILBOX_DIR / PI_AUTO_AGENT_STATE
// + SessionManager 的 sessionDir），不碰 ~/.pi/agent 的现有名册/claim/审计。
// 扩展源码仍从真实 ~/.pi/agent/settings.json 读（DefaultResourceLoader 的 agentDir 显式传入）。
//
// usage: node lane-B3/probe-sideeffects.mjs
// prints one JSON line per phase + a final human-readable summary; rc=0.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 本探针是从某个 worker 子代理的 shell 里跑的，会继承 PI_SUBAGENT_CHILD=1 等六个 marker；
// 那正是扩展用来「在子进程里整段退出」的判据。这里要在**同一进程**模拟「普通 pi 会话 + 进程内
// 前台子会话」，所以先把它们摘掉，否则 pi-auto / pi-agent-handoff / pi-peer-agent / pi-subagents
// 的工厂会直接 return，测到的不是真实 ambient 行为。
for (const key of [
	"PI_SUBAGENT_CHILD",
	"PI_SUBAGENT_DEPTH",
	"PI_FABRIC_DEPTH",
	"PI_FABRIC_AGENT_NAME",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_ASYNC_NATIVE_RUNNER",
	"PI_SESSION_FILE",
	"PI_SESSION_ID",
	"PI_HUB_BOOT",
	"PI_AUTO_SESSION_ID",
	"PI_BOOT_SESSION_ID",
]) delete process.env[key];

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = path.join(HERE, "tmp");
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

const PKG =
	"/home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent";
const REAL_AGENT_DIR = "/home/xuqianhui/.pi/agent";
const PARENT_CWD = "/home/xuqianhui/pi-plugins";
const CROSS_CWD = path.join(TMP, "cross-workspace");
const STALL_CWD = path.join(TMP, "cross-stall");
const FAKE_BIN = path.join(TMP, "bin");
for (const dir of [CROSS_CWD, STALL_CWD, FAKE_BIN]) fs.mkdirSync(dir, { recursive: true });
// 受控故障注入：一个只会挂起的 secret-tool，用来验证 web-search 的 5 s keyring 超时能否单独
// 填满历史上的 5042 ms bindExtensions（只在 stall 阶段临时放进 PATH）。
const FAKE_SECRET_TOOL = path.join(FAKE_BIN, "secret-tool");
fs.writeFileSync(FAKE_SECRET_TOOL, "#!/bin/sh\nexec sleep 60\n");
fs.chmodSync(FAKE_SECRET_TOOL, 0o755);

const STATE = {
	agent: path.join(TMP, "agent"),
	mailbox: path.join(TMP, "mailbox"),
	auto: path.join(TMP, "auto"),
	sessions: path.join(TMP, "sessions"),
};
for (const dir of Object.values(STATE)) fs.mkdirSync(dir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = STATE.agent;
process.env.PI_MAILBOX_DIR = STATE.mailbox;
process.env.PI_AUTO_AGENT_STATE = STATE.auto;

const emit = (row) => console.log(JSON.stringify(row));
const ms = (start) => +(performance.now() - start).toFixed(1);

function makeUi() {
	const noop = () => {};
	return {
		select: async () => undefined,
		confirm: async () => false,
		input: async () => undefined,
		notify: noop,
		onTerminalInput: () => noop,
		setStatus: noop,
		setWorkingMessage: noop,
		setWorkingVisible: noop,
		setWorkingIndicator: noop,
		setHiddenThinkingLabel: noop,
		setWidget: noop,
		setFooter: noop,
		setHeader: noop,
		setTitle: noop,
		custom: async () => undefined,
		pasteToEditor: noop,
		setEditorText: noop,
		getEditorText: () => "",
		editor: async () => undefined,
		addAutocompleteProvider: noop,
		setEditorComponent: noop,
		getEditorComponent: () => undefined,
		theme: {},
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: false, error: "probe" }),
		getToolsExpanded: () => false,
		setToolsExpanded: noop,
	};
}

function extLabel(p) {
	const s = String(p);
	const local = s.match(/\/pi-plugins\/([^/]+)\//);
	if (local) return local[1];
	const git = s.match(/\/git\/[^/]+\/[^/]+\/([^/]+)\//);
	if (git) return git[1];
	const npm = s.match(/\/npm\/node_modules\/(?:@[^/]+\/)?([^/]+)\//);
	if (npm) return npm[1];
	return s.split("/").at(-1);
}

function listJson(dir, filter = () => true) {
	let names = [];
	try {
		names = fs.readdirSync(dir).filter((n) => n.endsWith(".json") && filter(n)).sort();
	} catch {
		return [];
	}
	const rows = [];
	for (const name of names) {
		try {
			rows.push({ name, ...JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) });
		} catch {
			rows.push({ name, parseError: true });
		}
	}
	return rows;
}

function readAudit() {
	try {
		return fs
			.readFileSync(path.join(STATE.auto, "audit.log"), "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				try {
					return JSON.parse(line);
				} catch {
					return { kind: "unparsed" };
				}
			});
	} catch {
		return [];
	}
}

function snapshot() {
	const presence = listJson(path.join(STATE.mailbox, "presence"));
	const inboxDirs = fs.existsSync(path.join(STATE.mailbox, "inbox"))
		? fs.readdirSync(path.join(STATE.mailbox, "inbox")).sort()
		: [];
	const autoStates = listJson(STATE.auto, (n) => n.startsWith("session-"));
	const audit = readAudit();
	const claims = listJson(path.join(STATE.agent, "session-integrity", "claims"));
	const owners = listJson(path.join(STATE.agent, "session-integrity", "owners"), (n) => n.endsWith(".owner.json"));
	return {
		mailbox: {
			presenceFiles: presence.length,
			presence: presence.map((p) => ({
				file: p.name,
				pid: p.pid,
				sessionId: p.sessionId,
				cwd: p.cwd,
				mode: p.mode,
			})),
			inboxDirs,
		},
		piAuto: {
			sessionFiles: autoStates.length,
			sessions: autoStates.map((s) => ({
				file: s.name,
				pid: s.pid,
				sessionId: s.sessionId,
				cwd: s.cwd,
				keepAlive: s.keepAlive,
				phase: s.phase,
			})),
			auditLines: audit.length,
			auditKinds: audit.map((a) => a.kind),
			sessionStartEntries: audit
				.filter((a) => a.kind === "session-start")
				.map((a) => ({ cwd: a.cwd, sessionId: a.sessionId, resumed: a.resumed })),
		},
		sessionIntegrity: {
			claimFiles: claims.map((c) => ({
				file: c.name,
				pid: c.pid,
				instance: c.instance,
				mode: c.mode,
				sessionFile: c.sessionFile ? path.basename(c.sessionFile) : null,
			})),
			ownerFiles: owners.map((o) => ({
				file: o.name,
				pid: o.pid,
				instance: o.instance,
				mode: o.mode,
				token: o.token,
				sessionFile: o.sessionFile ? path.basename(o.sessionFile) : null,
			})),
		},
	};
}

function wrapSessionStart(loaded) {
	const timings = new Map();
	for (const ext of loaded.extensions) {
		const name = extLabel(ext.path);
		const handlers = ext.handlers.get("session_start");
		if (!handlers || handlers.length === 0) continue;
		timings.set(name, 0);
		ext.handlers.set(
			"session_start",
			handlers.map((handler) => async (event, ctx) => {
				const t = performance.now();
				try {
					return await handler(event, ctx);
				} finally {
					timings.set(name, (timings.get(name) ?? 0) + (performance.now() - t));
				}
			}),
		);
	}
	return timings;
}

const t0 = performance.now();
const pi = await import(PKG + "/dist/index.js");
const rt = await pi.ModelRuntime.create();
emit({ phase: "sdk", ms: ms(t0) });

function makeLoader(cwd, noExtensions) {
	return new pi.DefaultResourceLoader({
		cwd,
		agentDir: REAL_AGENT_DIR,
		noExtensions,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalExtensionPaths: [],
	});
}

function makeSessionManager(cwd, existing) {
	if (existing) return existing;
	const sm = pi.SessionManager.create(cwd, STATE.sessions);
	// SessionManager.create 只建内存头，直到出现第一条 user/assistant 消息才落盘（session-manager.js
	// `_hasConversation`）；真实 pi 会话在 bind 前通常已有会话文件，缺少时 pi-session-integrity 的
	// selfCheck 会因 no-file 跳过 claim 登记。这里先落一条 user 消息，保证 session 文件存在。
	try {
		sm.appendMessage({ role: "user", content: "probe-init", timestamp: Date.now() });
	} catch {
		/* 落盘失败下面会以 sessionFileExists:false 暴露 */
	}
	return sm;
}

async function startSession({ cwd, loader, label, mode = "rpc", sessionManager = undefined }) {
	const errs = [];
	const tCreate = performance.now();
	const { session } = await pi.createAgentSession({
		cwd,
		agentDir: REAL_AGENT_DIR,
		modelRuntime: rt,
		resourceLoader: loader,
		sessionManager: makeSessionManager(cwd, sessionManager),
	});
	const createMs = ms(tCreate);
	const timings = wrapSessionStart(loader.getExtensions());
	const tBind = performance.now();
	await session.bindExtensions({
		uiContext: mode === "print" ? undefined : makeUi(),
		mode,
		onError: (e) => errs.push({ event: e.event, error: String(e.error).slice(0, 200) }),
	});
	const bindMs = ms(tBind);
	const sessionFile = session.sessionManager?.getSessionFile?.() ?? null;
	emit({
		phase: "session",
		label,
		cwd,
		mode,
		createMs,
		bindMs,
		bindPlusCreateMs: +(createMs + bindMs).toFixed(1),
		sessionFile: sessionFile ? path.basename(sessionFile) : null,
		sessionFileExists: sessionFile ? fs.existsSync(sessionFile) : false,
		sessionId: session.sessionId ?? null,
		extensions: loader.getExtensions().extensions.length,
		extensionNames: loader.getExtensions().extensions.map((e) => extLabel(e.path)),
		errors: errs,
		sessionStartHandlers: [...timings.entries()]
			.map(([name, msValue]) => ({ name, ms: +msValue.toFixed(1) }))
			.sort((a, b) => b.ms - a.ms),
		sessionStartSumMs: +[...timings.values()].reduce((a, b) => a + b, 0).toFixed(1),
	});
	return { session, timings, bindMs, createMs, errs };
}

// ── 父会话（ambient 始终加载）
const parentLoader = makeLoader(PARENT_CWD, false);
let t = performance.now();
await parentLoader.reload();
emit({
	phase: "parent-loader",
	ms: ms(t),
	extensions: parentLoader.getExtensions().extensions.length,
	extensionNames: parentLoader.getExtensions().extensions.map((e) => extLabel(e.path)),
	errors: parentLoader.getExtensions().errors.length,
});
const parent = await startSession({ cwd: PARENT_CWD, loader: parentLoader, label: "parent-on" });
const sParent = snapshot();
emit({ phase: "snapshot", label: "parent", ...sParent });

// ── off：同 cwd 子会话，noExtensions
const offLoader = makeLoader(PARENT_CWD, true);
t = performance.now();
await offLoader.reload();
const offLoaderMs = ms(t);
const off = await startSession({ cwd: PARENT_CWD, loader: offLoader, label: "child-off-same-cwd" });
const sOff = snapshot();
emit({ phase: "snapshot", label: "after-off-child", ...sOff });

// ── on：同 cwd 子会话，12 扩展
const onLoader = makeLoader(PARENT_CWD, false);
t = performance.now();
await onLoader.reload();
const onLoaderMs = ms(t);
const on = await startSession({ cwd: PARENT_CWD, loader: onLoader, label: "child-on-same-cwd" });
const sOn = snapshot();
emit({ phase: "snapshot", label: "after-on-child", ...sOn });

// ── on-shared：子会话打开与父会话**同一份 session 文件**（同 pid 两实例同文件：claim 不覆盖的直接证据）
const sharedSM = pi.SessionManager.open(
	parent.session.sessionManager.getSessionFile(),
	STATE.sessions,
);
const sharedLoader = makeLoader(PARENT_CWD, false);
t = performance.now();
await sharedLoader.reload();
const sharedLoaderMs = ms(t);
const shared = await startSession({
	cwd: PARENT_CWD,
	loader: sharedLoader,
	label: "child-on-shared-session-file",
	sessionManager: sharedSM,
});
const sShared = snapshot();
emit({ phase: "snapshot", label: "after-on-shared-file-child", ...sShared });

// ── cross：跨 cwd 首个 on 子会话（5 s 拆解）
const crossLoader = makeLoader(CROSS_CWD, false);
t = performance.now();
await crossLoader.reload();
const crossLoaderMs = ms(t);
emit({ phase: "cross-loader", ms: crossLoaderMs, cwd: CROSS_CWD });
const cross = await startSession({ cwd: CROSS_CWD, loader: crossLoader, label: "child-on-cross-cwd" });
const sCross = snapshot();
emit({ phase: "snapshot", label: "after-cross-child", ...sCross });

// ── cross-stall：受控故障注入，只让本阶段新 cwd 的 web-search 实例看到一个挂起的 secret-tool
const savedPath = process.env.PATH;
process.env.PATH = `${FAKE_BIN}:${process.env.PATH ?? ""}`;
const stallLoader = makeLoader(STALL_CWD, false);
t = performance.now();
await stallLoader.reload();
const stallLoaderMs = ms(t);
const stall = await startSession({ cwd: STALL_CWD, loader: stallLoader, label: "child-on-cross-cwd-stall" });
process.env.PATH = savedPath;

function diffList(a, b) {
	return b.filter((x) => !a.includes(x));
}

const delta = {
	off: {
		extensions: offLoader.getExtensions().extensions.length,
		offLoaderMs,
		sessionMs: off.bindMs + off.createMs,
		mailboxPresenceDelta: sOff.mailbox.presenceFiles - sParent.mailbox.presenceFiles,
		mailboxPresenceSessionIds: sOff.mailbox.presence.map((p) => p.sessionId),
		mailboxInboxDirsDelta: diffList(sParent.mailbox.inboxDirs, sOff.mailbox.inboxDirs),
		piAutoSessionFilesDelta: sOff.piAuto.sessionFiles - sParent.piAuto.sessionFiles,
		piAutoAuditDelta: sOff.piAuto.auditLines - sParent.piAuto.auditLines,
		piAutoSessionStateIds: sOff.piAuto.sessions.map((s) => s.sessionId),
		integrityClaimFilesDelta: sOff.sessionIntegrity.claimFiles.length - sParent.sessionIntegrity.claimFiles.length,
		integrityOwnerFilesDelta: sOff.sessionIntegrity.ownerFiles.length - sParent.sessionIntegrity.ownerFiles.length,
	},
	onSameCwd: {
		extensions: onLoader.getExtensions().extensions.length,
		loaderMs: onLoaderMs,
		sessionMs: on.bindMs + on.createMs,
		mailboxPresenceDelta: sOn.mailbox.presenceFiles - sParent.mailbox.presenceFiles,
		mailboxPresenceFiles: sOn.mailbox.presenceFiles,
		mailboxPresenceSessionIds: sOn.mailbox.presence.map((p) => p.sessionId),
		mailboxParentSessionIdOverwritten: sOn.mailbox.presence.some(
			(p) => p.sessionId === on.session.sessionId && p.sessionId !== parent.session.sessionId,
		),
		mailboxInboxDirsDelta: diffList(sParent.mailbox.inboxDirs, sOn.mailbox.inboxDirs),
		piAutoSessionFilesDelta: sOn.piAuto.sessionFiles - sParent.piAuto.sessionFiles,
		piAutoSessionFiles: sOn.piAuto.sessionFiles,
		piAutoAuditDelta: sOn.piAuto.auditLines - sParent.piAuto.auditLines,
		piAutoSessionStateIds: sOn.piAuto.sessions.map((s) => s.sessionId),
		piAutoParentStateOverwritten: sOn.piAuto.sessions.some(
			(s) => s.sessionId === on.session.sessionId && s.sessionId !== parent.session.sessionId,
		),
		integrityClaimFilesDelta: sOn.sessionIntegrity.claimFiles.length - sParent.sessionIntegrity.claimFiles.length,
		integrityOwnerFilesDelta: sOn.sessionIntegrity.ownerFiles.length - sParent.sessionIntegrity.ownerFiles.length,
		integrityClaims: sOn.sessionIntegrity.claimFiles,
		integrityOwners: sOn.sessionIntegrity.ownerFiles,
	},
	onSharedFile: {
		extensions: sharedLoader.getExtensions().extensions.length,
		loaderMs: sharedLoaderMs,
		sessionMs: shared.bindMs + shared.createMs,
		childSessionId: shared.session.sessionId,
		parentSessionId: parent.session.sessionId,
		sameSessionFile:
			shared.session.sessionManager.getSessionFile() === parent.session.sessionManager.getSessionFile(),
		integrityClaimFiles: sShared.sessionIntegrity.claimFiles,
		integrityOwnerFiles: sShared.sessionIntegrity.ownerFiles,
		mailboxPresenceSessionIds: sShared.mailbox.presence.map((p) => p.sessionId),
	},
	cross: {
		extensions: crossLoader.getExtensions().extensions.length,
		loaderMs: crossLoaderMs,
		createMs: cross.createMs,
		bindMs: cross.bindMs,
		sessionStartSumMs: +cross.timings.size ? +[...cross.timings.values()].reduce((a, b) => a + b, 0).toFixed(1) : 0,
		perExtension: [...cross.timings.entries()]
			.map(([name, msValue]) => ({ name, ms: +msValue.toFixed(1) }))
			.sort((a, b) => b.ms - a.ms),
		mailboxPresenceDelta: sCross.mailbox.presenceFiles - sParent.mailbox.presenceFiles,
		integrityClaimFiles: sCross.sessionIntegrity.claimFiles,
		integrityOwnerFiles: sCross.sessionIntegrity.ownerFiles,
	},
	crossStall: {
		extensions: stallLoader.getExtensions().extensions.length,
		loaderMs: stallLoaderMs,
		createMs: stall.createMs,
		bindMs: stall.bindMs,
		sessionStartSumMs: +[...stall.timings.values()].reduce((a, b) => a + b, 0).toFixed(1),
		perExtension: [...stall.timings.entries()]
			.map(([name, msValue]) => ({ name, ms: +msValue.toFixed(1) }))
			.sort((a, b) => b.ms - a.ms),
	},
};
emit({ phase: "summary", delta });

// 人类可读对照表
const top = delta.cross.perExtension.slice(0, 12);
console.log("\n=== off / on 副作用对照（同 cwd，父会话已在跑）===");
console.log(
	[
		"metric".padEnd(34),
		"off".padEnd(18),
		"on(same cwd)".padEnd(24),
	].join(" "),
);
const rows = [
	["child extensions", delta.off.extensions, delta.onSameCwd.extensions],
	["child loader ms", offLoaderMs, delta.onSameCwd.loaderMs],
	["child bind+create ms", delta.off.sessionMs, delta.onSameCwd.sessionMs],
	["mailbox presence files Δ", delta.off.mailboxPresenceDelta, delta.onSameCwd.mailboxPresenceDelta],
	["mailbox inbox dirs Δ", delta.off.mailboxInboxDirsDelta.length, delta.onSameCwd.mailboxInboxDirsDelta.length],
	["pi-auto session files Δ", delta.off.piAutoSessionFilesDelta, delta.onSameCwd.piAutoSessionFilesDelta],
	["pi-auto audit lines Δ", delta.off.piAutoAuditDelta, delta.onSameCwd.piAutoAuditDelta],
	["integrity claim files Δ", delta.off.integrityClaimFilesDelta, delta.onSameCwd.integrityClaimFilesDelta],
	["integrity owner files Δ", delta.off.integrityOwnerFilesDelta, delta.onSameCwd.integrityOwnerFilesDelta],
];
for (const [name, a, b] of rows) console.log(`${String(name).padEnd(34)} ${String(a).padEnd(18)} ${String(b).padEnd(24)}`);
console.log("\n=== 跨 cwd 首个 on 子会话 bindExtensions 拆解 ===");
console.log(
	`loader=${crossLoaderMs}ms bind=${cross.bindMs}ms create=${cross.createMs}ms session_start_sum=${delta.cross.sessionStartSumMs}ms`,
);
for (const row of top) console.log(`${row.name.padEnd(24)} ${String(row.ms).padStart(8)} ms`);
console.log(
	`\nmailbox presence sessionIds (on same cwd): ${JSON.stringify(delta.onSameCwd.mailboxPresenceSessionIds)}`,
);
console.log(`pi-auto session state ids (on same cwd): ${JSON.stringify(delta.onSameCwd.piAutoSessionStateIds)}`);
console.log(`integrity claims (on same cwd): ${JSON.stringify(delta.onSameCwd.integrityClaims)}`);
console.log(`integrity owners (on same cwd): ${JSON.stringify(delta.onSameCwd.integrityOwners)}`);
console.log("\n=== 同 pid 两实例 / 同一份 session 文件：claim 是否各自一条 ===");
console.log(JSON.stringify({ sameSessionFile: delta.onSharedFile.sameSessionFile, claims: delta.onSharedFile.integrityClaimFiles, owners: delta.onSharedFile.integrityOwnerFiles }, null, 0));
console.log("\n=== 受控注入：web-search keyring 挂起（历史 5042 ms 归因）===");
console.log(`loader=${stallLoaderMs}ms bind=${stall.bindMs}ms create=${stall.createMs}ms session_start_sum=${delta.crossStall.sessionStartSumMs}ms`);
for (const row of delta.crossStall.perExtension.slice(0, 6)) {
	console.log(`${row.name.padEnd(24)} ${String(row.ms).padStart(8)} ms`);
}
console.log(`\nstate roots (isolated): ${JSON.stringify(STATE)}`);

// 收尾：清掉本探针的临时状态，避免在 lane-B3 里留下未跟踪文件；显式退出（扩展 timer 会挂住事件循环）。
try {
	fs.rmSync(TMP, { recursive: true, force: true });
} catch {
	/* ignore */
}
process.exit(0);
