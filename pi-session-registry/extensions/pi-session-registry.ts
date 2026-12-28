/**
 * pi-session-registry writer 扩展 —— 每个交互式 pi 会话（`tui` / `rpc`）的在线名册写方。
 *
 * 职责只有一件：把本会话的身份写进 `<mailboxRoot>/presence/<pid>.json`（磁盘布局与 pi-mailbox 完全兼容），
 * 15s 心跳刷新、退出删除、启动/运行期清理死件。读面与判据在零依赖的 `pi-presence-contract`（经 `src/registry.mjs` 转出），
 * 本文件只是薄宿主适配，**不注册任何 tool / command，也不发送任何消息**。
 *
 * 安全删除（token 归属校验）：每实例生成随机 `token` 写进名册；`session_shutdown`（以及 stale ctx 的
 * teardown）先读盘上 JSON，只有 `token === 本实例 token` 才删自己的文件 —— `/reload`、`/new` 乱序时
 * 新实例可能已覆盖同名 `<pid>.json`，不能把新实例的名册误删。
 *
 * 异常退出加固：名册一律原子写（tmp+rename，不会留半截 JSON）；`session_start` 顺手做一次死件 GC 自愈，
 * 运行期按 `PRESENCE_GC_INTERVAL_MS` 节流清扫；写失败静默不阻断（只落 `error.log`）；ctx 失效（stale）
 * 只 teardown、不每 15s 刷错误日志。stale ctx 判据复用 `pi-session-inject#isStaleContextError`（唯一实现，
 * 不在本文件保留正则副本）。
 *
 * 轮询关闭开关：`PI_SESSION_REGISTRY_OFF=off/0/false/no` 或 `PI_RUNTIME_QUIET=1/on/true/yes` 时不装
 * 15s 心跳/GC 定时器（显式事件写名册与启动自愈仍在；默认不变）。
 *
 * `delivered`（旧 pi-mailbox 的「本进程已投递条数」）不在本扩展里计算 —— 仓内/契约没有强读方，字段省略；
 * 读方按「可选字段」容忍（见 README 字段表）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_LOG_MAX_BYTES, agentDir, appendAuditLine, bootMarker, procStart } from "pi-plugin-kit";
import { isStaleContextError } from "pi-session-inject";

import {
	collectPresenceGarbage,
	DEFAULT_HEARTBEAT_MS,
	pidAlive,
	PRESENCE_CONTRACT_VERSION,
	PRESENCE_GC_INTERVAL_MS,
	presenceDir,
	registryRoot,
	resolveLabels,
	writePresenceFile,
} from "../src/registry.mjs";

/** 当前交互会话的运行时状态；心跳 timer 与事件共用这一份。 */
type RegistryState = {
	ctx?: ExtensionContext;
	startedAt: string;
	root?: string;
	presenceFile?: string;
	timer?: NodeJS.Timeout;
	token: string;
	lastGcAt: number;
};

const state: RegistryState = {
	startedAt: new Date().toISOString(),
	token: crypto.randomBytes(16).toString("hex"),
	lastGcAt: 0,
};

/** 上一次标签解析结果的签名：15s 心跳重跑时，同一份坏标签不能每拍刷一行日志。 */
let lastLabelsSignature: string | null = null;

/**
 * 轮询 kill-switch：`PI_SESSION_REGISTRY_OFF=off/0/false/no` 或统一静默键 `PI_RUNTIME_QUIET=1/on/true/yes`
 * 时不装 15s 心跳/GC 定时器；默认（未设/其他值）不变。
 */
function pollingDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const off = String(env.PI_SESSION_REGISTRY_OFF ?? "").trim().toLowerCase();
	if (["off", "0", "false", "no"].includes(off)) return true;
	const quiet = String(env.PI_RUNTIME_QUIET ?? "").trim().toLowerCase();
	return ["1", "on", "true", "yes"].includes(quiet);
}

/** 本包自己的日志根：`<agentDir>/state/session-registry/logs`（不再写 pi-mailbox 的 `<root>/logs`）。 */
function registryLogsDir(): string {
	return path.join(agentDir(), "state", "session-registry", "logs");
}

/** 追加一行 JSONL 到 `<agentDir>/state/session-registry/logs/<kind>.log`（best-effort；走 kit 唯一名轮转）。 */
function logFile(kind: string, fields: Record<string, unknown>): void {
	appendAuditLine(path.join(registryLogsDir(), `${kind}.log`), { pid: process.pid, ...fields }, { maxBytes: DEFAULT_LOG_MAX_BYTES });
}

/** 标签文件上限（日志字段用；与 resolveLabels 同口径）。 */
function labelsFileMaxBytes(): number {
	const n = Number(process.env.PI_MAILBOX_LABELS_FILE_MAX_BYTES ?? "");
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * 解析标签 + 只在结果变化时记一行 error.log（`where:"labels"`；非法条目/超限截断都不阻断写名册）。
 * 返回值与 `resolveLabels()` 同形。
 */
function labelsFor(cwd: string) {
	const resolved = resolveLabels(cwd, process.env);
	const signature = JSON.stringify([resolved.source, resolved.labels, resolved.dropped, resolved.truncated]);
	if ((resolved.dropped.length || resolved.truncated) && signature !== lastLabelsSignature) {
		logFile("error", {
			where: "labels",
			source: resolved.source,
			cwd,
			dropped: resolved.dropped,
			kept: resolved.labels,
			truncated: resolved.truncated,
			maxBytes: labelsFileMaxBytes(),
		});
	}
	lastLabelsSignature = signature;
	return resolved;
}

/** 清掉本实例自己的名册：**只有盘上 token 等于本实例 token 才删**（防误删新实例同名文件）。 */
function removeOwnPresence(): void {
	const file = state.presenceFile;
	if (!file) return;
	try {
		const entry = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!entry || entry.token !== state.token) return;
	} catch {
		return; // 读不到/坏件：无法证明是我们的，不动
	}
	try {
		fs.rmSync(file, { force: true });
	} catch {
		/* ignore */
	}
}

/** 摘掉 timer 与名册（stale ctx / session_shutdown 共用）；只落 teardown.log，不写 error.log。 */
function teardown(reason: string): void {
	if (state.timer) {
		clearInterval(state.timer);
		state.timer = undefined;
	}
	removeOwnPresence();
	state.presenceFile = undefined;
	state.ctx = undefined;
	logFile("teardown", { reason });
}

/** 名册清扫：启动时强制一次，运行期按 PRESENCE_GC_INTERVAL_MS 节流；失败不影响写名册。 */
function maybeCollectGarbage(root: string, force = false): void {
	const now = Date.now();
	if (!force && now - state.lastGcAt < PRESENCE_GC_INTERVAL_MS) return;
	state.lastGcAt = now;
	try {
		const result = collectPresenceGarbage(presenceDir(root), now, pidAlive, process.pid);
		if (result.removed.length) {
			logFile("presence-gc", { removed: result.removed, inspected: result.inspected });
		}
	} catch {
		/* 卫生动作失败不阻断名册写入 */
	}
}

/**
 * 写本进程名册（原子写走 `writePresenceFile`）。任何异常吞掉；stale ctx 只 teardown。
 * 字段表沿用 pi-mailbox 的 `writePresence()`（`delivered` 省略，见文件头）。
 */
function writePresence(pi: ExtensionAPI): void {
	const ctx = state.ctx;
	const root = state.root;
	if (!ctx || !root) return;
	try {
		const cwd = ctx.sessionManager.getCwd() || ctx.cwd;
		// 自动化托管判据（`boot`/`bootSession`）口径在 kit：`bootMarker()` 认 BOOT_ENV 全部名字（PI_BOOT 通用开关位 + 旧别名）。
		const marker = bootMarker(process.env);
		const payload: Record<string, unknown> = {
			pid: process.pid,
			contractVersion: PRESENCE_CONTRACT_VERSION,
			sessionId: ctx.sessionManager.getSessionId(),
			sessionFile: ctx.sessionManager.getSessionFile() ?? null,
			cwd,
			name: pi.getSessionName() ?? null,
			mode: ctx.mode,
			boot: marker.boot,
			bootSession: marker.bootSession,
			tmux: Boolean(process.env.TMUX),
			busy: !ctx.isIdle(),
			startedAt: state.startedAt,
			heartbeatAt: new Date().toISOString(),
			token: state.token,
		};
		// 可寻址名字：没有标签就不写字段（发送方 --to <label> 按它选人）。
		const { labels, source } = labelsFor(cwd);
		if (labels.length) {
			payload.labels = labels;
			payload.labelSource = source;
		}
		// 进程 starttime（pid 复用判据）：与 kit procStart() 同口径，写时现取；读不到不写字段。
		const startTicks = procStart();
		if (startTicks) payload.procStart = startTicks;
		state.presenceFile = writePresenceFile(process.pid, payload, root);
	} catch (error) {
		if (isStaleContextError(error)) {
			teardown("stale-ctx:writePresence");
			return;
		}
		logFile("error", { where: "writePresence", error: String(error) });
	}
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		// 交互会话才参与：TUI 与 RPC（pi-web 就是 rpc）；print/json 不写名册。
		if (!ctx.hasUI || (ctx.mode !== "tui" && ctx.mode !== "rpc")) return;
		try {
			const root = registryRoot();
			state.root = root;
			state.ctx = ctx;
			state.startedAt = new Date().toISOString();
			state.presenceFile = path.join(presenceDir(root), `${process.pid}.json`);
			maybeCollectGarbage(root, true); // 启动自愈：清掉上次异常退出留下的死件
			writePresence(pi);
			if (!state.ctx) return; // writePresence 踩到 stale 已 teardown：不再装 timer
			if (pollingDisabled()) {
				if (state.timer) {
					clearInterval(state.timer);
					state.timer = undefined;
				}
			} else {
				state.timer ??= setInterval(() => {
					try {
						const liveRoot = state.root ?? registryRoot();
						maybeCollectGarbage(liveRoot, false);
						writePresence(pi);
					} catch (error) {
						if (isStaleContextError(error)) {
							teardown("stale-ctx:tick");
							return;
						}
						logFile("error", { where: "tick", error: String(error) });
					}
				}, DEFAULT_HEARTBEAT_MS);
				state.timer.unref?.();
			}
			logFile("presence", { cwd: ctx.cwd, mode: ctx.mode });
		} catch (error) {
			if (isStaleContextError(error)) {
				teardown("stale-ctx:session_start");
				return;
			}
			logFile("error", { where: "session_start", error: String(error) });
		}
	});

	// sessionId/sessionFile 变了（/resume、改名、切目录）就换 ctx 引用并刷新名册。
	pi.on("session_info_changed", (_event, ctx) => {
		if (!state.ctx && !state.presenceFile) return;
		state.ctx = ctx;
		writePresence(pi);
	});

	// 一轮开始/收尾只刷新 busy / heartbeatAt / sessionId；不发送任何消息。
	pi.on("agent_start", (_event, ctx) => {
		if (!state.ctx) return;
		if (ctx) state.ctx = ctx;
		writePresence(pi);
	});
	pi.on("agent_settled", (_event, ctx) => {
		if (!state.ctx) return;
		if (ctx) state.ctx = ctx;
		writePresence(pi);
	});

	// 退出清理：透传宿主给的原因；token 校验在 removeOwnPresence 里。
	pi.on("session_shutdown", (event) => teardown(event?.reason ?? "shutdown"));
}
