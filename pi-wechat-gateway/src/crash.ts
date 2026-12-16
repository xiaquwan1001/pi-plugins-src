/**
 * 进程级崩溃兜底（CLI 内部模块；2026-12-16 从 main.ts 抽出，供 CLI 与 crash 用例直接 import）。
 *
 * 不吞：吞了主循环就带着坏状态继续跑（长轮询看着活着、实际收不到）；也不静默：systemd 的
 * `StandardError=journal` 收的就是这一行，人能从 `journalctl --user -u pi-wechat-gateway` 看到原因，
 * 再由 `Restart=` 拉起来（unit 注释里写了为什么必须是 always）。
 * 用 `fs.writeSync(2, …)` 而不是 console.error：走向管道时 stderr 是异步的，紧接的 process.exit 会把最后一行丢掉。
 */
import fs from "node:fs";

import { EXIT_FAILURE } from "./exit-codes.ts";

function crashLine(kind: string, error: unknown): string {
	const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
	return JSON.stringify({ ts: new Date().toISOString(), kind, error: text });
}

export type CrashHandlerDeps = { log?: (line: string) => void; exit?: (code: number) => void };

export function installCrashHandlers(deps: CrashHandlerDeps = {}): void {
	const log =
		deps.log ??
		((line: string): void => {
			fs.writeSync(2, `${line}\n`);
		});
	const exit = deps.exit ?? ((code: number): never => process.exit(code));
	process.on("uncaughtException", (error) => {
		log(crashLine("uncaught-exception", error));
		exit(EXIT_FAILURE);
	});
	process.on("unhandledRejection", (reason) => {
		log(crashLine("unhandled-rejection", reason));
		exit(EXIT_FAILURE);
	});
}
