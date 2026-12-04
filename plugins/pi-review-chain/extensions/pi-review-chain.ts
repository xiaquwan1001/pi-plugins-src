/**
 * pi-review-chain — 让「复核结果」直接进下一个子代理，而不是进父会话。
 *
 * 背景（2026-12-04，pi-subagents 0.90.0）：`acceptance.review` 只接受调用方
 * 已经拿到的 reviewer 结果（docs/tool-reference.md:481「orchestrate the reviewer
 * separately」），所以父会话必须先把 findings 读进自己的上下文，才能满足复核门。
 * 上游 issue：https://github.com/nicobailon/pi-subagents/issues/3433
 *
 * 本扩展用官方扩展接口（`pi-subagents/workflow-resources`）补上缺的那一段：
 * 注册一个命名 workflow `xq.review-chain`，父会话只发一次调用：
 *
 *   subagent({ workflow: "xq.review-chain",
 *              args: { task: "复核当前 diff", fix: true }, async: true })
 *
 * 运行时行为（全部在 workflow 脚本里，父上下文看不到正文）：
 *   1. `runs.run("review", {agent:"reviewer", outputSchema})` —— 结构化 verdict；
 *   2. verdict=p0/p1 非空时，把 findings 直接拼进 `runs.run("fix", {agent:"worker"})`
 *      的 task；父会话只看到「修了几条 / 报告路径」；
 *   3. `rounds: 2` 时修复后再复核一次，父只收最终 verdict。
 *
 * 边界（都是本扩展有意不做的）：
 *   - 不跑 host 命令、不拼 shell（`JSON.stringify` 只用于嵌入 JS 源码）；
 *   - 判定靠结构化输出，不靠正则匹配 review 正文；
 *   - 父拿到的 `return` 只有计数与路径，findings 正文只落在子代理产物里。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerWorkflowResource } from "pi-subagents/workflow-resources";

export const RESOURCE_NAME = "xq.review-chain";
export const RESOURCE_VERSION = 1;

const MAX_TASK_BYTES = 4000;
const REVIEW_AGENTS = new Set(["reviewer", "oracle"]);

export interface ReviewChainArgs {
	task: string;
	fix: boolean;
	rounds: 1 | 2;
	reviewer: "reviewer" | "oracle";
	/** 给了路径就 file-only（父/通知只看到指针），否则 review 正文留在脚本里。 */
	output?: string;
}

/**
 * reviewer 的结构化契约：**唯一**判定来源。缺 `verdict` 或字段越界时运行时会让
 * 子代理失败（missing structured_output），不会静默当成 ok。
 */
export const REVIEW_SCHEMA = {
	type: "object",
	properties: {
		verdict: { type: "string", enum: ["ok", "blocked"] },
		p0: { type: "array", items: { type: "string" } },
		p1: { type: "array", items: { type: "string" } },
		p2: { type: "array", items: { type: "string" } },
		summary: { type: "string" },
	},
	required: ["verdict"],
	additionalProperties: false,
} as const;

const ALLOWED_FIELDS = new Set(["task", "fix", "rounds", "reviewer", "output"]);

/** 同步、无 I/O、有界校验（扩展接口要求 resolve 是同步纯函数）。 */
export function validateArgs(raw: Readonly<Record<string, unknown>>): { args: ReviewChainArgs } | { error: string } {
	const unknown = Object.keys(raw).filter((key) => !ALLOWED_FIELDS.has(key));
	if (unknown.length > 0) return { error: `Unsupported args: ${unknown.join(", ")}.` };

	const { task, fix, rounds, reviewer, output } = raw as Record<string, unknown>;
	if (typeof task !== "string" || !task.trim()) return { error: "task must be a non-empty string." };
	if (Buffer.byteLength(task, "utf8") > MAX_TASK_BYTES) return { error: `task must be at most ${MAX_TASK_BYTES} bytes.` };
	if (fix !== undefined && typeof fix !== "boolean") return { error: "fix must be a boolean." };
	if (rounds !== undefined && rounds !== 1 && rounds !== 2) return { error: "rounds must be 1 or 2." };
	if (reviewer !== undefined && (typeof reviewer !== "string" || !REVIEW_AGENTS.has(reviewer))) {
		return { error: `reviewer must be one of: ${[...REVIEW_AGENTS].join(", ")}.` };
	}
	if (output !== undefined) {
		if (typeof output !== "string" || !output.trim()) return { error: "output must be a non-empty string." };
		if (output.includes("\u0000") || output.length > 240) return { error: "output must be at most 240 characters without NUL." };
	}

	return {
		args: {
			task,
			fix: fix ?? true,
			rounds: (rounds as 1 | 2 | undefined) ?? 1,
			reviewer: (reviewer as "reviewer" | "oracle" | undefined) ?? "reviewer",
			...(output === undefined ? {} : { output: output as string }),
		},
	};
}

const REVIEW_INSTRUCTION = [
	"",
	"规则：只报当前 diff 真实存在、能被证据支撑的问题（源码引用 / 复现 / 契约矛盾）。",
	"- p0：会让变更出错或破坏既有契约，必须修；",
	"- p1：值得现在修；",
	"- p2：只登记、不修。",
	"任何 p0 或 p1 非空时 verdict 必须是 blocked，否则 ok。",
	"结论必须通过 structured_output 工具提交，正文可以只写摘要。",
].join("\n");

/**
 * 生成 workflow 脚本。纯函数，测试里用假的 `runs` 直接执行。
 * 所有外部输入都经 JSON.stringify 嵌入 JS 源码（不是 shell）。
 */
export function buildScript(args: ReviewChainArgs): string {
	const j = (value: unknown) => JSON.stringify(value);
	const outputLine = args.output ? `, output: ${j(args.output)}, outputMode: "file-only"` : "";
	const reviewCall = (key: string) =>
		`const ${key} = await runs.run(${j(key)}, {
  agent: ${j(args.reviewer)},
  task: REVIEW_TASK + ${key === "review1" ? '""' : `"\\n\\n上一轮修复摘要：\\n" + fixSummary`},
  outputSchema: REVIEW_SCHEMA${outputLine}
});`;

	const lines = [
		`const REVIEW_SCHEMA = ${JSON.stringify(REVIEW_SCHEMA)};`,
		`const REVIEW_TASK = ${j(args.task + REVIEW_INSTRUCTION)};`,
		reviewCall("review1"),
		`if (!review1.ok) throw new Error("review child failed: " + (review1.error || review1.status || "unknown"));`,
		`const v1 = review1.structuredOutput || {};`,
		`const blockers = [].concat(v1.p0 || [], v1.p1 || []);`,
		`const reviewPath = review1.outputReference || null;`,
		`if (blockers.length === 0) return { verdict: "ok", round: 1, blockers: 0, review: reviewPath };`,
	];

	if (!args.fix) {
		lines.push(
			`return { verdict: "blocked", round: 1, blockers: blockers.length, review: reviewPath, next: "fix=false: parent decides" };`,
		);
		return lines.join("\n");
	}

	lines.push(
		`const findingLines = [];`,
		`for (const line of blockers) findingLines.push("- " + line);`,
		`const fixTask = "只修下面这些复核结论，保持既有范围，不要顺手改别的；修完报告改动文件、跑过的命令与退出码，以及仍然未修的部分。\\n" + findingLines.join("\\n") + (reviewPath ? "\\n\\n完整复核报告：" + reviewPath : "");`,
		`const fix = await runs.run("fix", { agent: "worker", task: fixTask });`,
		`if (!fix.ok) throw new Error("fix child failed: " + (fix.error || fix.status || "unknown"));`,
		`const fixSummary = fix.output || "";`,
		`const fixReport = fix.outputReference || null;`,
	);

	if (args.rounds === 2) {
		lines.push(
			reviewCall("review2"),
			`if (!review2.ok) throw new Error("re-review child failed: " + (review2.error || review2.status || "unknown"));`,
			`const v2 = review2.structuredOutput || {};`,
			`const remaining = [].concat(v2.p0 || [], v2.p1 || []);`,
			`return {
  verdict: remaining.length === 0 ? "fixed" : "blocked",
  round: 2,
  blockers: remaining.length,
  fixed: blockers.length,
  review: review2.outputReference || reviewPath,
  fixReport: fixReport
};`,
		);
	} else {
		lines.push(
			`return {
  verdict: "fixed",
  round: 1,
  fixed: blockers.length,
  review: reviewPath,
  fixReport: fixReport,
  next: "rounds=1: 未再复核"
};`,
		);
	}

	return lines.join("\n");
}

/** 供 `subagent({ action: "validate" })` 之外的本地自检使用。 */
export function resolveResource(raw: Readonly<Record<string, unknown>>): { script: string } | { error: string } {
	const checked = validateArgs(raw);
	if ("error" in checked) return { error: checked.error };
	return { script: buildScript(checked.args) };
}

export default function registerReviewChain(pi: ExtensionAPI): void {
	let registration: { dispose(): void } | undefined;

	pi.on("session_start", (_event: unknown, ctx: { sessionManager: { getSessionId(): string } }) => {
		registration?.dispose();
		registration = registerWorkflowResource({
			sessionId: ctx.sessionManager.getSessionId(),
			definition: { name: RESOURCE_NAME, version: RESOURCE_VERSION, resolve: resolveResource },
		});
	});

	pi.on("session_shutdown", () => {
		registration?.dispose();
		registration = undefined;
	});
}
