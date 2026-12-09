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
		let timer;
		const kill = () => {
			if (!killed) {
				killed = true;
				proc.kill("SIGTERM");
			}
		};
		if (options.signal) {
			if (options.signal.aborted) kill();
			else options.signal.addEventListener("abort", kill, { once: true });
		}
		if (options.timeout) timer = setTimeout(kill, options.timeout);
		proc.stdout.on("data", (d) => (stdout += d));
		proc.stderr.on("data", (d) => (stderr += d));
		proc.on("close", (code) => {
			if (timer) clearTimeout(timer);
			resolve({ stdout, stderr, code: code ?? 0, killed });
		});
	});
}
