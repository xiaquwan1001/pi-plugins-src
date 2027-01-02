import fs from "node:fs";
import { validJobPaths, type BgJob } from "./store.ts";

export type SignalResult = { sent: true } | { sent: false; reason: string };

/** pidAlive 允许无法读 /proc 时降级为存在性探测，不能用它授权发信号。每次都从同一份
 * stat 核对 pid、进程组、会话和 starttime。detached 的 bash 必须是独立会话及组的首进程。 */
export function signalJobGroup(job: BgJob, signal: "SIGTERM" | "SIGKILL"): SignalResult {
	const { pid, procStart } = job;
	if (!Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff || pid === process.pid) return { sent: false, reason: "invalid-pid" };
	if (typeof procStart !== "string" || !/^[1-9]\d*$/.test(procStart)) return { sent: false, reason: "missing-starttime" };
	if (!validJobPaths(job)) return { sent: false, reason: "invalid-paths" };
	let raw: string;
	try {
		raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch {
		return { sent: false, reason: "unverified" };
	}
	const close = raw.lastIndexOf(")"); // comm 可含空格和右括号
	const fields = raw.slice(close + 1).trim().split(/\s+/);
	if (!raw.startsWith(`${pid} (`) || close < 0 || !/^[1-9]\d*$/.test(fields[19] ?? "")) return { sent: false, reason: "unverified" };
	if (fields[19] !== procStart) return { sent: false, reason: "pid-reused" };
	if (fields[2] !== String(pid) || fields[3] !== String(pid) || !/^[RSDTtIW]$/.test(fields[0])) return { sent: false, reason: "invalid-group" };
	try {
		return process.kill(-pid, signal) ? { sent: true } : { sent: false, reason: "signal-failed" };
	} catch (error) {
		return { sent: false, reason: (error as NodeJS.ErrnoException)?.code ?? "signal-failed" };
	}
}
