/**
 * 收工标记（`retired/<slug>.json`）：写/清/今日是否已为**这份工单**收工。
 *
 * 「收工」记的是哪个工单收的工（`promptHash` = jobFingerprint），不是「这个目录今天不许再动」：
 * 需求变了就该重新拉起。与 lib.sh 的 `pi_retired_set/clear`、`pi_retired_today` 双写双读，
 * `pi_slug_for` ↔ slugFor、`pi_job_fingerprint` ↔ jobFingerprint 必须逐字一致（见 test/parity.test.mjs）。
 *
 * 本文件依赖 paths（slug/根/日期）与 plan（读 projects/today 算指纹）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { localDate, resolveDir, retiredRoot, slugFor } from "./paths.ts";
import { readPlan } from "./plan.ts";

export function retiredFile(cwd: string): string {
	return path.join(retiredRoot(), `${slugFor(cwd)}.json`);
}

/**
 * 「这份工单」的指纹 = sha1(projects[].prompt + "\n" + 作用域命中的 today.prompt)。
 * 与 lib.sh:pi_job_fingerprint 同口径。收工标记记的是**哪个工单收的工**，
 * 不是「这个目录今天不许再动」——需求变了就该重新拉起（2026-12-05 用户口径）。
 */
export function jobFingerprint(cwd: string, now = new Date()): string {
	const dir = resolveDir(cwd);
	let prompt = "";
	let today = "";
	try {
		const plan = readPlan();
		const proj = plan.projects.find((p) => p.dir && resolveDir(p.dir) === dir);
		prompt = proj?.prompt ?? "";
		if (plan.today.date === localDate(now) && (!plan.today.dir || resolveDir(plan.today.dir) === dir)) {
			today = plan.today.prompt ?? "";
		}
	} catch {
		/* plan 读不到就按空指纹算（等价于 legacy 行为） */
	}
	return crypto.createHash("sha1").update(`${prompt}\n${today}`).digest("hex");
}

/**
 * 今天是否已为**这份工单**收工。legacy（没有 promptHash 的旧文件）按「已收工」处理，
 * 避免升级后把旧的收工标记当成新活。
 */
export function retiredToday(cwd: string, now = new Date()): boolean {
	try {
		const data = JSON.parse(fs.readFileSync(retiredFile(cwd), "utf8")) as { date?: string; promptHash?: string };
		if (data.date !== localDate(now)) return false;
		if (!data.promptHash) return true;
		return data.promptHash === jobFingerprint(cwd, now);
	} catch {
		return false;
	}
}

/** 收工 = 本会话停；顺带记下「哪份工单、哪个会话」收的，服务据此决定还要不要为同样的需求再拉起。 */
export function retire(cwd: string, reason: string, extra: { sessionId?: string; pid?: number; boot?: boolean } = {}): void {
	try {
		fs.mkdirSync(retiredRoot(), { recursive: true });
		const file = retiredFile(cwd);
		const payload = {
			date: localDate(new Date()),
			reason,
			scope: "session",
			sessionId: extra.sessionId ?? "",
			pid: extra.pid ?? process.pid,
			boot: extra.boot ?? false,
			promptHash: jobFingerprint(cwd),
		};
		fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`);
	} catch {
		/* 收工标记写不进去不影响会话退出 */
	}
}

export function unretire(cwd: string): void {
	try {
		fs.rmSync(retiredFile(cwd), { force: true });
	} catch {
		/* ignore */
	}
}
