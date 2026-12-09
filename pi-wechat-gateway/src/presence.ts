/**
 * 在线名册（pi-mailbox 的 `presence/<pid>.json`）只读面：**只服务 status 与 `wechat_send pid=`**。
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
