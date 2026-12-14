/**
 * `status` 的载荷：CLI（`pi-wechat-gateway status`）与 MCP（`wechat_status`）共用同一份，
 * 免得两个入口对「当前模式 / 队列深度」各有一套说法。
 */
import fs from "node:fs";
import path from "node:path";

import { gwPaths, type GatewayConfig } from "./config.ts";
import { queueDepth } from "./deliver.ts";
import { contextTokenAgeSec } from "./gateway.ts";
import { readLogin } from "./login.ts";
import { listPresence } from "./presence.ts";
import { heartbeatFresh, readClearedMarker, unitActive, unitInstalled, UNIT } from "./ops.ts";
import { listOutbox } from "./queue.ts";

const readJson = (file: string): unknown => {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
};

/** 历史遗留的 `pending/` 条目（2026-12-07 起不再写入）：只列出来，便于人看见并清掉。 */
function legacyPendingOf(pendingDir: string): Array<Record<string, unknown>> {
	let files: string[];
	try {
		files = fs.readdirSync(pendingDir).filter((f) => f.endsWith(".json"));
	} catch {
		return [];
	}
	return files.map((f) => {
		try {
			const item = JSON.parse(fs.readFileSync(path.join(pendingDir, f), "utf8")) as { slug?: string; at?: string; sentAt?: string };
			const at = Date.parse(String(item.sentAt ?? item.at ?? "")) || 0;
			return { slug: item.slug ?? f.replace(/\.json$/, ""), ageSec: at ? Math.round((Date.now() - at) / 1000) : null };
		} catch {
			return { file: f };
		}
	});
}

export function buildStatus(cfg: GatewayConfig): Record<string, unknown> {
	const p = gwPaths(cfg.stateDir);
	const installed = unitInstalled();
	const hb = heartbeatFresh(p.heartbeat);
	return {
		service: { unit: UNIT, installed, active: installed && unitActive() },
		heartbeat: readJson(p.heartbeat),
		heartbeatFresh: hb.fresh,
		heartbeatAgeSec: hb.ageMs === null ? null : Math.round(hb.ageMs / 1000),
		credentials: {
			file: cfg.credentialsFile,
			user: cfg.userId,
			baseUrl: cfg.baseUrl,
			cleared: readClearedMarker(cfg.stateDir),
			ok: Boolean(cfg.token),
		},
		// 出站能不能发，看的是**会话级 context_token**（随入站消息下发），不是账号凭据：
		// `tokenAgeSec` 大 + `stale` 非空 = 静默太久，发一条微信即可恢复。
		context: {
			tokenAgeSec: contextTokenAgeSec(p),
			stale: readJson(p.contextStale),
		},
		login: readLogin(cfg.stateDir),
		// 入站只有队列一条路：深度 = 还没被 wechat_pull 拉走的条数（不需要 presence）
		inbound: { queue: queueDepth(p.inboxQueue), legacyPending: legacyPendingOf(p.pending) },
		outbox: listOutbox(p.outbox).length,
		online: listPresence(cfg.presenceDir).map((x) => ({ pid: x.pid, cwd: x.cwd })),
		quiet: `${String(Math.floor(cfg.quietFrom / 60)).padStart(2, "0")}:${String(cfg.quietFrom % 60).padStart(2, "0")}–${String(Math.floor(cfg.quietTo / 60)).padStart(2, "0")}:${String(cfg.quietTo % 60).padStart(2, "0")}`,
	};
}
