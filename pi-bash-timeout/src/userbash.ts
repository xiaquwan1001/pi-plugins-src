/**
 * user_bash（用户 `!` / `!!` 命令）的 timeout 兜底包装。
 *
 * 宿主 `executeBashWithOperations` 调 `operations.exec(command, cwd, { onData, signal })`，**不传 timeout**
 * （阶段 0 实测，1.10.0 `bash-executor.js` 同形）；所以这里包一层 `createLocalBashOperations()` 的 exec，
 * 按同一套 policy 补 `timeout`，并把外层 `signal` 合并进自己的 `AbortController`。
 *
 * 超时由原生 local operations 的 `setTimeout` → `killProcessTree` 完成（不改 turn，不调 ctx.abort）；
 * 原生抛出的 `timeout:<秒>` 在本层转成正常结果 `{exitCode: 124}` 并把说明写进输出流（onData），
 * 这样交互模式/RPC 都能看到输出而不是炸出一个未捕获错误。
 * 阶段 2：同一 handler/operations 内叠加 idle 看门狗——无输出到点后 abort 合并后的 controller
 * （原生 killProcessTree 杀进程组），返回独立退出码 `IDLE_EXIT_CODE`（137）与独立输出/审计，不报 124；
 * 用户外层 abort 仍原样抛 `aborted`（不误报 timeout/idle）。
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import type { BashTimeoutConfig, Env } from "./config.ts";
import { formatTimeoutNote, resolvePolicy, shortCommand } from "./policy.ts";
import type { PolicyAuditEvent } from "./policy.ts";
import {
	createIdleWatchdog,
	formatIdleKillText,
	formatIdleWarnText,
	IDLE_EXIT_CODE,
} from "./watchdog.ts";
import type { IdleEventInfo, IdleLimits, IdleWatchdog, IdleWatchdogInfo, WatchdogClock } from "./watchdog.ts";

/** 从 `pi.getSettings()` 的 settings 取 `shellPath`（与宿主 `getShellPath` 同样做 `~` 展开）。 */
export function resolveShellPath(settings: unknown): string | undefined {
	const raw = (settings as { shellPath?: unknown } | undefined)?.shellPath;
	if (typeof raw !== "string" || raw === "") return undefined;
	if (raw === "~") return homedir();
	if (raw.startsWith("~/") || (process.platform === "win32" && raw.startsWith("~\\"))) {
		return join(homedir(), raw.slice(2));
	}
	return raw;
}

export interface UserBashOperationsOptions {
	/** 底层执行器（扩展传 `createLocalBashOperations()`；测试可注入假的）。 */
	base: BashOperations;
	resolveConfig: () => BashTimeoutConfig;
	env?: Env;
	onAudit?: (event: PolicyAuditEvent) => void;
	/** 阶段 2：每次 exec 取当前 idle 限制；undefined/缺省 = 本次不启 idle 看门狗。 */
	resolveIdle?: () => IdleLimits | undefined;
	clock?: WatchdogClock;
	/** idle warn/kill 的扩展层回调（通知/状态用）；审计走 onAudit。 */
	onIdleEvent?: (event: IdleEventInfo) => void;
}

export function createUserBashOperations(options: UserBashOperationsOptions): BashOperations {
	return {
		exec: async (command, cwd, execOptions) => {
			const config = options.resolveConfig();
			const env = options.env ?? process.env;
			const verdict = resolvePolicy({ command, timeout: execOptions.timeout, env, config });
			for (const event of verdict.auditEvents) {
				options.onAudit?.({ ...event, via: "user_bash", command: shortCommand(command) });
			}

			const controller = new AbortController();
			const outer = execOptions.signal;
			const abort = (): void => controller.abort();
			if (outer) {
				if (outer.aborted) abort();
				else outer.addEventListener("abort", abort, { once: true });
			}

			const forwardedTimeout = verdict.effectiveTimeoutSec;
			const originalOnData = execOptions.onData;
			const writeInternal = (text: string): void => {
				try {
					originalOnData(Buffer.from(text));
				} catch {
					/* 输出流已关也不影响返回 */
				}
			};

			let idleKilled = false;
			const emitIdle = (kind: "bash-idle-warn" | "bash-idle-kill", info: IdleWatchdogInfo): void => {
				options.onAudit?.({
					kind,
					via: "user_bash",
					command: shortCommand(command),
					cwd,
					idleSec: info.idleTimeoutSec,
					warnBeforeSec: info.warnBeforeSec,
					silentSec: info.silentSec,
					...(kind === "bash-idle-kill" ? { exitCode: IDLE_EXIT_CODE } : {}),
				});
				options.onIdleEvent?.({ ...info, kind, via: "user_bash", command: shortCommand(command), cwd });
			};

			const limits = options.resolveIdle?.();
			let watchdog: IdleWatchdog | undefined;
			if (limits) {
				watchdog = createIdleWatchdog({
					idleTimeoutSec: limits.idleTimeoutSec,
					warnBeforeSec: limits.warnBeforeSec,
					clock: options.clock,
					onWarn: (info) => {
						writeInternal(formatIdleWarnText(info));
						emitIdle("bash-idle-warn", info);
					},
					onKill: (info) => {
						idleKilled = true;
						writeInternal(formatIdleKillText(info));
						emitIdle("bash-idle-kill", info);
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
					onData: wrappedOnData,
					signal: controller.signal,
					...(forwardedTimeout !== undefined ? { timeout: forwardedTimeout } : {}),
					...(execOptions.env !== undefined ? { env: execOptions.env } : {}),
				});
				if (idleKilled && !outer?.aborted) return { exitCode: IDLE_EXIT_CODE };
				return result;
			} catch (error) {
				if (idleKilled && !outer?.aborted) return { exitCode: IDLE_EXIT_CODE };
				const message = error instanceof Error ? error.message : String(error);
				if (message.startsWith("timeout:") && !outer?.aborted) {
					const parsed = Number(message.slice("timeout:".length));
					const timeoutSec = forwardedTimeout ?? (Number.isFinite(parsed) && parsed > 0 ? parsed : 0);
					const note = formatTimeoutNote({
						effectiveTimeoutSec: timeoutSec,
						config,
						source: "user_bash",
					});
					writeInternal(`\n${note}\n`);
					options.onAudit?.({
						kind: "bash-timeout-timeout",
						via: "user_bash",
						effective: timeoutSec,
						requested: execOptions.timeout ?? null,
						command: shortCommand(command),
					});
					return { exitCode: 124 };
				}
				throw error;
			} finally {
				watchdog?.stop();
				if (outer) outer.removeEventListener("abort", abort);
			}
		},
	};
}
