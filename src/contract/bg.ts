/**
 * 后台命令契约（`auto_bg`）：`bg/<pid>.json` 索引 + 每条命令的 out.log / rc 文件。
 *
 * 纯 TS 独占（bash 侧不读不写）；「跑完叫我」靠会话内轮询 rc 落盘，不走钟点。
 *
 * 本文件只依赖 paths.autoRoot()。
 */
import fs from "node:fs";
import path from "node:path";

import { autoRoot } from "./paths.ts";

// ---------------------------------------------------------------- 后台命令（完成即唤醒）
//
// `auto_bg` = 「跑一条长命令，跑完叫我」：脱离会话起进程（pi 退出也不受影响），
// 命令结束时写 rc 文件，会话内 5 s 一轮的轻量轮询发现 rc 落盘 ⇒ 走 pi-mailbox 唤醒。
// 与 auto_timer 的区别：那个按钟点叫，这个按「命令真的结束」叫（跑批/编译/长测试）。
export type BgJob = {
	id: string;
	pid: number;
	command: string;
	cwd: string;
	log: string;
	rcFile: string;
	startedAt: string;
};

export function bgRoot(): string {
	return path.join(autoRoot(), "bg");
}

export function bgIndexPath(pid: number = process.pid): string {
	return path.join(bgRoot(), `${pid}.json`);
}

export function readJobs(pid: number = process.pid): BgJob[] {
	try {
		const raw: unknown = JSON.parse(fs.readFileSync(bgIndexPath(pid), "utf8"));
		if (!Array.isArray(raw)) return [];
		// pid ≤ 1 是脏条目（起进程失败写成 -1、被写坏的 0）：-1 取反后是 kill(1)，0 会打自己的进程组。
		return raw.filter((job): job is BgJob => typeof job?.pid === "number" && job.pid > 1);
	} catch {
		return [];
	}
}

export function writeJobs(list: BgJob[], pid: number = process.pid): void {
	try {
		fs.mkdirSync(bgRoot(), { recursive: true });
		const file = bgIndexPath(pid);
		if (!list.length) {
			fs.rmSync(file, { force: true });
			return;
		}
		const tmp = `${file}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(list, null, 2)}\n`);
		fs.renameSync(tmp, file);
	} catch {
		/* ignore */
	}
}
