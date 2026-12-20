/**
 * pi-pool-signal —— 薄宿主适配：只注册一个 deferred 只读工具 `ustc_pool_signal`。
 *
 * 业务在 `../src/signal.ts`：exec `ustc-pool signal --json` 为主、读契约文件 `state/pool-signal.json` 兜底；
 * 任何失败 → 本地 unknown/degraded（fail-open，不编造、不抛、不写盘、不自动唤醒）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { collectSignal, renderSignal, unknownPayload } from "../src/signal.ts";
import type { Detail } from "../src/signal.ts";

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "ustc_pool_signal",
		label: "USTC Pool Signal",
		exposure: "deferred",
		namespace: {
			name: "ustc_pool",
			description: "只读查询 ustc-pool 网关额度/限流/上游健康信号（quota/rpm/upstream/flaky）",
		},
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		description:
			"Read-only ustc-pool gateway signal: classify current state as healthy|flaky|rpm_throttled|quota_cooldown|upstream_blocked|unknown " +
			"with retry.meaningful/after_s/until. Call after 429/502/'out of budget' or before a large parallel dispatch; do not call every turn. " +
			"detail=summary (default) returns a short k=v verdict; detail=full returns the complete ustc-pool-signal/1 JSON.",
		parameters: {
			type: "object",
			properties: {
				detail: {
					type: "string",
					enum: ["summary", "full"],
					description: "summary (default): one-line verdict + key fields; full: complete ustc-pool-signal/1 JSON",
				},
				group: {
					type: "string",
					description: "Restrict upstream group view to this group name (pool quota/rpm remain pool-wide)",
				},
			},
			additionalProperties: false,
		},
		async execute(_toolCallId: string, params: any) {
			const p = (params ?? {}) as { detail?: string; group?: string };
			const detail: Detail = p.detail === "full" ? "full" : "summary";
			const group = typeof p.group === "string" && p.group.trim() ? p.group.trim() : undefined;
			try {
				const result = await collectSignal({ detail, group, env: process.env });
				return {
					content: [{ type: "text" as const, text: renderSignal(result, detail) }],
					details: { ...result.payload, _meta: result.meta },
				};
			} catch (e) {
				// collectSignal 设计上不抛；这里是最后一道 fail-open 护栏（例如宿主环境异常）。
				const error = e instanceof Error ? e.message : String(e);
				const fallback = unknownPayload(
					Date.now() / 1000,
					"probe-stale",
					`signal unavailable (${error.slice(0, 120)}); treat as unknown, do not assume healthy or out of quota.`,
				);
				const meta = { source: "none" as const, age_s: null, error };
				return {
					content: [{ type: "text" as const, text: renderSignal({ payload: fallback, meta }, detail) }],
					details: { ...fallback, _meta: meta },
				};
			}
		},
	});
}
