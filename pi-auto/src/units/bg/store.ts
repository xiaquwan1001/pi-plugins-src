/**
 * 后台命令契约（`auto_bg`）：`bg/<pid>.json` 索引 + 每条命令的 out.log / rc 文件。
 *
 * 「跑完叫我」靠会话内轻量轮询 rc 落盘，不挂钟点；与计时器的区别是「按命令真的结束」而不是按时刻。
 */
import fs from "node:fs";
import path from "node:path";

import { autoRoot } from "../../kit/paths.ts";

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
