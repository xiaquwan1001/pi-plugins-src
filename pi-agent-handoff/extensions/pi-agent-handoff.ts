/**
 * pi-agent-handoff — the agent decides when to hand the work to a fresh session.
 *
 * Why: a long loop accumulates context until reasoning degrades, while `/compact` keeps the same
 * session (and polluted history). `/new` + a self-contained brief is clean, but `/new` is a human
 * slash command: tools lack `newSession`, and Pi refuses to replace a session while the agent runs.
 *
 * Mechanism (the only safe path documented by Pi):
 *   1. Tool `session_handoff` persists the brief, records `pending`, returns `terminate: true`.
 *   2. On `agent_settled`, `injectCommand(pi, "/handoff-new")` dispatches as a command.
 *   3. The command's `ExtensionCommandContext` can `ctx.newSession({ parentSession, withSession })`;
 *      `withSession` injects the kickoff on the replacement context, starting its first turn.
 *   4. Lineage is recorded via `parentSession` in the new session header (`--resume` walks back).
 *
 * Boundaries:
 *   - Only TUI can use newSession. Hub RPC and bound Taskboard print workers have separate transports.
 *   - Subagent child processes do not register the tool (a child must never replace the parent).
 *   - One handoff per run, 15 s debounce, brief between `minBriefChars` and 32 KiB on both channels;
 *     same-session window 30 min (`src/last-handoff.ts`).
 *   - A swap drops foreground commands/subagent bindings; disk-backed pi-auto timers/background
 *     commands keep waking the replacement session; `pi-subagents` bridge is read-only (the
 *     extension no longer patches installs or writes switch env vars; `src/`/extensions probe and
 *     print guidance). `src/config.ts`, `src/last-handoff.ts`, `src/brief.ts` hold the details.
 *
 * 装配：本文件只保留路径常量、运行时创建与 `export default function (pi)`；
 * 工具面/命令面/事件面分别在 `parts/tools.ts`、`parts/commands.ts`、`parts/events.ts`，
 * 运行时状态在 `parts/runtime.ts`。
 */
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { inChildProcess } from "../src/config.ts";
import { registerHandoffProvider } from "../src/provider.ts";
import { agentDirFromEnv } from "./pi-subagents-support.ts";
import { registerHandoffCommand } from "./parts/commands.ts";
import { registerHandoffEvents } from "./parts/events.ts";
import { createHandoffRuntime } from "./parts/runtime.ts";
import { registerHandoffTool } from "./parts/tools.ts";

// 判据只走 `agentDirFromEnv()`（env 变量 trim 后优先、`~` 走 kit 的 `expandHome`、否则 `<home>/.pi/agent`）：
// 这里再手抄一遍 trim 会让 `"~"` 在本文件里解析成字面量目录、在 `agentDirFromEnv` 里解析成家目录
// （同一次启动里 AGENT_DIR 与 detectSubagentsSupport 对着两个家目录）。
const AGENT_DIR = agentDirFromEnv();
const STATE_DIR = path.join(AGENT_DIR, "state", "agent-handoff");
const BRIEF_DIR = path.join(STATE_DIR, "briefs");
const CONFIG_FILE = process.env.PI_AGENT_HANDOFF_CONFIG?.trim() || path.join(AGENT_DIR, "agent-handoff.json");
const LAST_HANDOFF_FILE = path.join(STATE_DIR, "last-handoff.json");

/** 本扩展实例的运行时（去抖 store、进程内 provider、配置读取与换会话桥提示，见 `parts/runtime.ts`）。 */
const runtime = createHandoffRuntime({
	agentDir: AGENT_DIR,
	stateDir: STATE_DIR,
	briefDir: BRIEF_DIR,
	configFile: CONFIG_FILE,
	lastHandoffFile: LAST_HANDOFF_FILE,
});

export default function (pi: ExtensionAPI) {
	if (inChildProcess()) return;
	// 子进程（子 agent / async runner）不注册 provider：它换的是别人（父会话）的会话。
	registerHandoffProvider(runtime.provider);

	registerHandoffTool(pi, runtime);
	registerHandoffCommand(pi, runtime);
	registerHandoffEvents(pi, runtime);
}
