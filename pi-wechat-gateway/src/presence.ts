/**
 * 在线名册（pi-mailbox 的 `presence/<pid>.json`）只读面：**只服务 status 与 `wechat_send pid=`**。
 *
 * 单一真源是 `pi-mailbox/addressing`（`listPresence()` / `presenceDir()`），本文件是**刻意的独立实现**：
 * 网关的卖点是「不装 pi-mailbox 也能用」，所以不能 import 它。两份行为由 `bin/contract-check.mjs` 的
 * C1（根解析）与 C27（名册扫描：好件/过期/缺字段/坏件）对拍 —— 改判据时两处一起改，不然那条门会红。
 *
 * 2026-12-07 起网关的入站落点只有一条（`stateDir/inbox-queue`，由 `wechat_pull` 拉取）：
 * mailbox 直接投递与 pending 补投都删了，所以本文件**不再参与任何投递决策** ——
 * 名册坏了/没有名册都不影响收消息，只是 `pid` 参数与 `status.online` 会空。
 */
import fs from "node:fs";
import path from "node:path";

export type Presence = { pid: number; cwd: string; sessionId?: string; boot?: boolean; heartbeatAt?: string };

export function listPresence(presenceDir: string, staleMs = 90_000): Presence[] {
	let files: string[];
	try {
		files = fs.readdirSync(presenceDir).filter((f) => f.endsWith(".json"));
	} catch {
		return [];
	}
	const now = Date.now();
	const out: Presence[] = [];
	for (const f of files) {
		try {
			const p = JSON.parse(fs.readFileSync(path.join(presenceDir, f), "utf8")) as Presence;
			const ts = Date.parse(String(p.heartbeatAt ?? "")) || 0;
			if (!p?.pid || !p.cwd) continue;
			if (ts && now - ts > staleMs) continue;
			out.push(p);
		} catch {
			/* ignore broken presence */
		}
	}
	return out;
}
