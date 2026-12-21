/**
 * pi-bash-timeout 阶段 2：无输出静默看门狗（idle watchdog）。
 *
 * 纯计时核心（可注入时钟，无宿主依赖）+ `BashOperations` 包装：
 *   - 每次有输出（流式 stdout/stderr 都算活动）重置 idle 计时；只有 `onData` 更新时间戳，不起新计时器，
 *     高频输出不会造成计时器抖动。
 *   - idle 到点前 `warnBeforeSec`（≤ idle/2）写一次可见警告 + 审计 `bash-idle-warn`；到点 abort 合并后的
 *     AbortController，由原生 `createLocalBashOperations` 的 abort 路径 `killProcessTree` 杀进程树。
 *   - idle kill 是独立分类：输出 `[pi-bash-timeout] idle-kill ...`、返回 exitCode 137、审计
 *     `bash-idle-kill`；不抛 `timeout:<N>`，因此宿主不会把它打印成 `Command timed out after N seconds`
 *     （也不会让 `tool_result` 的 TIMEOUT_STATUS_RE 误判成墙钟超时）。
 *   - 总时长兜底仍由阶段 1 的 `timeout` 注入 + 原生 setTimeout 负责；谁先到谁触发，各自文案/审计不串。
 *   - 外层 `signal`（用户 abort / Esc）原样合并；外层 abort 优先，不写 idle 标记、不报 124/137。
 */
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { clampWarnBeforeSec } from "./config.ts";
import type { BashTimeoutConfig } from "./config.ts";
import { shortCommand } from "./policy.ts";
import type { PolicyAuditEvent } from "./policy.ts";

export const IDLE_EXIT_CODE = 137;
export const IDLE_WARN_PREFIX = "[pi-bash-timeout] idle-warn";
export const IDLE_KILL_PREFIX = "[pi-bash-timeout] idle-kill";
export const IDLE_KILL_RE = /\[pi-bash-timeout\] idle-kill/;

export interface WatchdogClock {
	now(): number;
	setTimeout(callback: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

/** 真实时钟；测试用假时钟替换。 */
export const systemClock: WatchdogClock = {
	now: () => Date.now(),
	setTimeout: (callback, ms) => setTimeout(callback, ms),
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface IdleLimits {
	idleTimeoutSec: number;
	warnBeforeSec: number;
}

/** 配置 → 生效的 idle 限制；`off` 或 `idleTimeoutSec=0` 返回 undefined（不启看门狗）。 */
export function idleLimitsFromConfig(config: BashTimeoutConfig): IdleLimits | undefined {
	if (config.off || config.idleTimeoutSec <= 0) return undefined;
	return {
		idleTimeoutSec: config.idleTimeoutSec,
		warnBeforeSec: clampWarnBeforeSec(config.idleTimeoutSec, config.warnBeforeSec),
	};
}

export interface IdleWatchdogInfo {
	idleTimeoutSec: number;
	warnBeforeSec: number;
	silentSec: number;
}

export interface IdleWatchdogOptions {
	idleTimeoutSec: number;
	warnBeforeSec: number;
	clock?: WatchdogClock;
	onWarn?: (info: IdleWatchdogInfo) => void;
	onKill?: (info: IdleWatchdogInfo) => void;
}

export interface IdleWatchdog {
	readonly idleTimeoutSec: number;
	readonly warnBeforeSec: number;
	start(): void;
	/** 有输出时调用：只更新时间戳；定时器下次触发时按新时间戳重排。 */
	touch(): void;
	stop(): void;
	warned(): boolean;
	killed(): boolean;
}

function secondsRounded(value: number): number {
	return Math.round(value * 10) / 10;
}

/**
 * 单个进程调用的 idle 监视器：单一 timer，每次触发按 `lastActivityAt` 计算下一次 warn/kill 时点。
 * `start()` 时开始计时（从调用时刻算活动起点）；`stop()` 清 timer 且之后不再回调。
 */
export function createIdleWatchdog(options: IdleWatchdogOptions): IdleWatchdog {
	const clock = options.clock ?? systemClock;
	const idleTimeoutSec = options.idleTimeoutSec;
	const warnBeforeSec = clampWarnBeforeSec(idleTimeoutSec, options.warnBeforeSec);
	const idleMs = idleTimeoutSec * 1000;
	const warnBeforeMs = warnBeforeSec * 1000;
	const enabled = idleMs > 0;

	let started = false;
	let stopped = false;
	let warnedFlag = false;
	let killedFlag = false;
	let timer: unknown;
	let lastActivityAt = clock.now();

	const check = (): void => {
		timer = undefined;
		if (stopped || killedFlag) return;
		const elapsed = clock.now() - lastActivityAt;
		if (warnBeforeMs > 0 && !warnedFlag && elapsed >= idleMs - warnBeforeMs) {
			warnedFlag = true;
			try {
				options.onWarn?.({
					idleTimeoutSec,
					warnBeforeSec,
					silentSec: secondsRounded(elapsed / 1000),
				});
			} catch {
				/* 回调失败不影响看门狗继续计时 */
			}
		}
		if (elapsed >= idleMs) {
			killedFlag = true;
			try {
				options.onKill?.({
					idleTimeoutSec,
					warnBeforeSec,
					silentSec: secondsRounded(elapsed / 1000),
				});
			} catch {
				/* 回调失败不影响 stop/清理 */
			}
			return;
		}
		rearm();
	};

	const rearm = (): void => {
		if (stopped || killedFlag || !started) return;
		if (timer !== undefined) {
			clock.clearTimeout(timer);
			timer = undefined;
		}
		const elapsed = clock.now() - lastActivityAt;
		const nextAt = warnedFlag || warnBeforeMs <= 0 ? idleMs : idleMs - warnBeforeMs;
		const delay = Math.max(0, nextAt - elapsed);
		timer = clock.setTimeout(check, delay);
	};

	return {
		idleTimeoutSec,
		warnBeforeSec,
		start() {
			if (!enabled || started || stopped) return;
			started = true;
			lastActivityAt = clock.now();
			rearm();
		},
		touch() {
			if (!enabled || stopped) return;
			lastActivityAt = clock.now();
			// 新活动开始新的静默窗口：下一次静默到 warn 点时再警告一次（不重复刷屏）。
			warnedFlag = false;
		},
		stop() {
			stopped = true;
			if (timer !== undefined) {
				clock.clearTimeout(timer);
				timer = undefined;
			}
		},
		warned: () => warnedFlag,
		killed: () => killedFlag,
	};
}

function secText(value: number): string {
	return Number.isInteger(value) ? `${value}s` : `${value.toFixed(1)}s`;
}

export function formatIdleWarnText(info: IdleWatchdogInfo): string {
	const remaining = Math.max(0, info.idleTimeoutSec - info.silentSec);
	return (
		`\n${IDLE_WARN_PREFIX}: 已连续无输出 ${secText(info.silentSec)}（阈值 ${secText(info.idleTimeoutSec)}），` +
		`约 ${secText(secondsRounded(remaining))} 后仍无输出将终止本命令（进程组清理）。\n`
	);
}

export function formatIdleKillText(info: IdleWatchdogInfo): string {
	return (
		`\n${IDLE_KILL_PREFIX}: 连续无输出达到 ${secText(info.idleTimeoutSec)}，已终止命令并清理进程组（exit ${IDLE_EXIT_CODE}）。` +
		`这是 idle 看门狗（不是墙钟 timeout）：不要盲目重跑，先确认是否卡住；确需更长静默期调 ` +
		`PI_BASH_IDLE_TIMEOUT_SEC（0=关闭）或改用 auto_bg({action:"run", command, timeout:"12h"})。\n`
	);
}

/** 供 `tool_result` 追加的模型可见恢复提示（仅 idle-kill 标记出现时触发，不混用 timeout 文案）。 */
export function formatIdleRecoveryNote(): string {
	return (
		"[bash-timeout] 本次 bash 调用因连续无输出达到 idle 阈值被终止（idle 看门狗，不是墙钟 timeout；进程组已清理；exit " +
		`${IDLE_EXIT_CODE}）。不要盲目重跑：先看现场确认是否卡住；确需更长静默期调整 PI_BASH_IDLE_TIMEOUT_SEC` +
		"（0=关闭）或改用 auto_bg。"
	);
}

export interface IdleEventInfo extends IdleWatchdogInfo {
	kind: "bash-idle-warn" | "bash-idle-kill";
	via: "tool" | "user_bash";
	command: string;
	cwd: string;
}

export interface WatchdogOperationsOptions {
	base: BashOperations;
	via: "tool" | "user_bash";
	/** 每次 exec 时读取当前配置的 idle 限制（热改环境变量/配置即时生效）；undefined = 本次不启看门狗。 */
	resolveIdle: (context: { command: string; cwd: string }) => IdleLimits | undefined;
	clock?: WatchdogClock;
	onAudit?: (event: PolicyAuditEvent) => void;
	onEvent?: (event: IdleEventInfo) => void;
}

/**
 * 包装任意 `BashOperations`：合并外层 signal 到内部 AbortController，加 idle 看门狗。
 *
 * 原生 local operations 收到 abort 会 `killProcessTree`；这里不自己 spawn/kill。
 * idle kill 时返回 `{exitCode: 137}`（不抛 `timeout:N`），外层 abort 仍原样抛 `aborted`。
 */
export function createWatchdogOperations(options: WatchdogOperationsOptions): BashOperations {
	return {
		exec: async (command, cwd, execOptions) => {
			const outer = execOptions.signal;
			const originalOnData = execOptions.onData;
			const controller = new AbortController();
			const onOuterAbort = (): void => controller.abort();
			if (outer) {
				if (outer.aborted) controller.abort();
				else outer.addEventListener("abort", onOuterAbort, { once: true });
			}

			let idleKilled = false;
			const writeInternal = (text: string): void => {
				try {
					originalOnData(Buffer.from(text));
				} catch {
					/* 输出流已关不影响终止语义 */
				}
			};
			const emit = (kind: "bash-idle-warn" | "bash-idle-kill", info: IdleWatchdogInfo): void => {
				options.onAudit?.({
					kind,
					via: options.via,
					command: shortCommand(command),
					cwd,
					idleSec: info.idleTimeoutSec,
					warnBeforeSec: info.warnBeforeSec,
					silentSec: info.silentSec,
					...(kind === "bash-idle-kill" ? { exitCode: IDLE_EXIT_CODE } : {}),
				});
				options.onEvent?.({ ...info, kind, via: options.via, command: shortCommand(command), cwd });
			};

			const limits = options.resolveIdle({ command, cwd });
			let watchdog: IdleWatchdog | undefined;
			if (limits) {
				watchdog = createIdleWatchdog({
					idleTimeoutSec: limits.idleTimeoutSec,
					warnBeforeSec: limits.warnBeforeSec,
					clock: options.clock,
					onWarn: (info) => {
						writeInternal(formatIdleWarnText(info));
						emit("bash-idle-warn", info);
					},
					onKill: (info) => {
						idleKilled = true;
						writeInternal(formatIdleKillText(info));
						emit("bash-idle-kill", info);
						controller.abort();
					},
				});
			}

			const wrappedOnData = (data: Buffer): void => {
				watchdog?.touch();
				originalOnData(data);
			};
			if (!controller.signal.aborted) watchdog?.start();
			try {
				const result = await options.base.exec(command, cwd, {
					...execOptions,
					onData: wrappedOnData,
					signal: controller.signal,
				});
				if (idleKilled && !outer?.aborted) return { exitCode: IDLE_EXIT_CODE };
				return result;
			} catch (error) {
				if (idleKilled && !outer?.aborted) return { exitCode: IDLE_EXIT_CODE };
				throw error;
			} finally {
				watchdog?.stop();
				if (outer) outer.removeEventListener("abort", onOuterAbort);
			}
		},
	};
}
