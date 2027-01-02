/**
 * pi-pool-signal —— 薄宿主适配：只注册一个 deferred 只读工具 `pool_signal`。
 *
 * 业务在 `../src/signal.ts`：exec `pool-signal signal --json` 为主、读契约文件 `state/pool-signal/signal.json` 兜底；
 * 任何失败 → 本地 unknown/degraded（fail-open，不编造、不抛、不写盘、不自动唤醒）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { collectSignal, renderSignal, unknownPayload } from "../src/signal.ts";
import type { Detail } from "../src/signal.ts";

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "pool_signal",
		label: "Pool Signal",
		exposure: "deferred",
		namespace: {
			name: "pool",
			description: "只读查询模型池网关额度/限流/上游健康信号（quota/rpm/upstream/flaky）",
		},
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		description:
			"Read-only model pool snapshot from pool-gate. Check state and retry after 429/502 or before a large dispatch; unknown is not a health verdict. " +
			"Use summary by default. Full returns the signal without top-level per-key records.",
		parameters: {
			type: "object",
			properties: {
				detail: {
					type: "string",
					enum: ["summary", "full"],
					description: "summary (default): short verdict; full: pool-signal/1 without top-level keys",
				},
				group: {
					type: "string",
					description: "Passed to the CLI. Omit for pool status. In pool-gate 0.10.1 default is pool-wide; other names return unknown.",
				},
			},
			additionalProperties: false,
		},
		async execute(_toolCallId: string, params: any) {
			const p = (params ?? {}) as { detail?: string; group?: string };
			const detail: Detail = p.detail === "full" ? "full" : "summary";
			const group = typeof p.group === "string" && p.group.trim() ? p.group.trim() : undefined;
			try {
				const result = await collectSignal({ group });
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
