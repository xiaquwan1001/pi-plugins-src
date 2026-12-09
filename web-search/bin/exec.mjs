/**
 * The `ExecFn` the CLI and the MCP server inject into client.ts: spawn without a shell,
 * collect stdout/stderr, and honour the caller's timeout and abort signal.
 */
import { spawn } from "node:child_process";

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ timeout?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ stdout: string, stderr: string, code: number, killed?: boolean }>}
 */
export function spawnExec(command, args, options = {}) {
	return new Promise((resolve) => {
		const proc = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let killed = false;
		let settled = false;
		let timer;
		const kill = () => {
			if (!killed) {
				killed = true;
				proc.kill("SIGTERM");
			}
		};
		const finish = (result) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener("abort", kill);
			resolve(result);
		};
		if (options.signal) {
			// `once` 只在真触发时自动摘；没触发就一直挂在那条（可能活很久的）signal 上，所以结算时手动摘。
			if (options.signal.aborted) kill();
			else options.signal.addEventListener("abort", kill, { once: true });
		}
		if (options.timeout) timer = setTimeout(kill, options.timeout);
		proc.stdout.on("data", (d) => (stdout += d));
		proc.stderr.on("data", (d) => (stderr += d));
		// ENOENT / EACCES（命令不存在、不可执行、没装 curl）：spawn 只发 `error`，不保证有 stdout/stderr。
		// 用 code=-1 说「没跑起来」——调用方据此报「执行失败」，而不是把「curl 没装」讲成 HTTP 0 网络故障。
		proc.on("error", (error) => finish({ stdout, stderr: stderr || error.message, code: -1, killed }));
		proc.on("close", (code) => finish({ stdout, stderr, code: code ?? 0, killed }));
	});
}
