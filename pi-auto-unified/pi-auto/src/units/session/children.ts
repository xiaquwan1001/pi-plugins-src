import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const EXTENSION = "pi-astra-guard";
export const REQUEST = EXTENSION + ":request";
export const launchTools = new Set(["subagent", "subagent_resume", "subagent_workflow"]);
export type Register = (input: {
	sessionId: string;
	extensions: { id: string; path: string }[];
	requireForAllRunners: boolean;
}) => { dispose(): void };

// Optional peer. Resolve exactly the host-specified installation, not an arbitrary cwd package.
export async function registerChildren(sessionId: string, dir: string, register?: Register) {
	if (!register) {
		if (!isAbsolute(dir)) throw new Error("absolute package directory required");
		const api = createRequire(join(dir, "package.json")).resolve("pi-subagents/required-child-extensions");
		register = (await import(pathToFileURL(api).href)).registerRequiredChildExtensions as Register;
	}
	return register({
		sessionId, requireForAllRunners: true,
		extensions: [{ id: EXTENSION, path: fileURLToPath(new URL("./standalone.ts", import.meta.url)) }],
	});
}

export function childProtection(result: any) {
	const launch = result?.launchResolvedExtensions;
	const ack = result?.runtimeAcknowledgedExtensions;
	const includes = (list: unknown, id: string) => Array.isArray(list) && list.includes(id);
	const listed = launch?.version === 1 && launch.source === "launch-resolved" &&
		[launch.required, launch.configured, launch.effective].some(ids => includes(ids, EXTENSION));
	const registered = ack?.version === 1 && ack.source === "child-runtime" && includes(ack.ids, EXTENSION);
	return { listed, registered, matched: registered && includes(ack.ids, REQUEST) };
}

export type ChildPhase = "waiting" | "completed" | "failed" | "handed-off";
export type Child = ReturnType<typeof childProtection> & { phase: ChildPhase };

export function childRunId(result: { runId?: unknown; asyncId?: unknown; id?: unknown }) {
	return result.runId ?? result.asyncId ?? result.id;
}

/** Keep only run identity and bounded facts, never parse rendered tool text or reopen a child file. */
export function observeChild(runs: Map<string, Child>, result: any, fallback?: string, phase?: ChildPhase) {
	if (!result || typeof result !== "object") return;
	const id = childRunId(result) ?? fallback;
	if (typeof id !== "string" || !id) return;
	const prev = runs.get(id);
	const state = result.state ?? result.status;
	const next = phase ?? (state === "handed-off" ? "handed-off"
		: result.success === false || result.stopped || ["failed", "aborted", "cancelled", "partial", "error", "stopped"].includes(state) || Number(result.exitCode) > 0 ? "failed"
		: result.success === true || ["complete", "completed", "done"].includes(state) || result.exitCode === 0 ? "completed" : "waiting");
	const evidence = childProtection(result);
	runs.set(id, {
		phase: prev && next === "waiting" ? prev.phase : next,
		listed: evidence.listed || !!prev?.listed,
		registered: evidence.registered || !!prev?.registered,
		matched: evidence.matched || !!prev?.matched,
	});
}

export function readChildResult(runs: Map<string, Child>, tool: string, details: any, id: string, failed = false) {
	if (!launchTools.has(tool) && tool !== "subagent_wait" && tool !== "subagent_status") return;
	const rows = [details?.results, details?.completions, details?.runs].flatMap(value => Array.isArray(value) ? value : []);
	if ((!rows.length && (launchTools.has(tool) || details?.runId || details?.id)) || details?.asyncId || details?.runtimeAcknowledgedExtensions) {
		observeChild(runs, details ?? {}, id, failed ? "failed" : undefined);
	}
	for (const [index, row] of rows.entries()) observeChild(runs, row, id + ":" + index);
}

export function childSummary(runs: Map<string, Child>): string {
	const all = [...runs.values()];
	const count = (phase: ChildPhase) => all.filter(c => c.phase === phase).length;
	return "子任务：在途 " + count("waiting") + "（等待）· 完成 " + count("completed") + "（验收）· 失败 " + count("failed") +
		"（核查后授权恢复）· 已交接 " + count("handed-off") + "（不重派）\n守卫列表 " + all.filter(c => c.listed).length +
		" · 注册回执 " + all.filter(c => c.registered).length + " · 受控请求命中 " + all.filter(c => c.matched).length +
		" · 保护未确认 " + all.filter(c => !c.matched).length + "（显式设置预算和检查点）";
}
