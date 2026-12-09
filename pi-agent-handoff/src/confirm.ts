/**
 * 交棒确认（第 7 轮审计决策 7）的装配面：读端消费 `last-handoff.json` 并落 `swapped` 审计，
 * 工具通道落 `dispatch` 审计。移出 `extensions/pi-agent-handoff.ts` 是为了让入口保持「装配 + 文案」
 * （第 6 轮门的 `A:handoff 入口变薄` 判据：< 380 行）。
 *
 * 两侧字段名与文件名是跨包契约（`pi-auto` 的读端同名）：`{fromPid, fromSessionId, cwd, at}`、
 * `state/agent-handoff/last-handoff.json`。改一处必须同时改 `pi-auto/src/units/session/start.ts`。
 */
import { appendHandoffAudit } from "./audit-log.ts";
import type { LastHandoffStore } from "./last-handoff.ts";

/**
 * 新会话启动时消费上一次交棒的记录：命中 ⇒ 写一条 `swapped` 审计（换手真的发生了），店面已由
 * `consume()` 删掉。`fromPid === process.pid` 或 cwd 不同时 `consume()` 自己会拒绝，这里只看结果。
 */
export function recordSwapOnStart(stateDir: string, store: LastHandoffStore, cwd: string, sessionId: string): boolean {
	const consumed = store.consume(cwd, sessionId);
	if (!consumed) return false;
	appendHandoffAudit(stateDir, {
		event: "swapped",
		via: "auto",
		cwd,
		sessionId,
		fromPid: consumed.fromPid,
		fromSessionId: consumed.fromSessionId,
	});
	return true;
}

/**
 * 工具 `session_handoff` 记下 brief 的那一刻：`via: "tool"`。真正把 `/handoff-new` 发给自己的是
 * `agent_settled`，那条在命令通道里以 `via: "auto"` 落账（`replay: true`）。
 */
export function recordToolDispatch(stateDir: string, cwd: string, sessionId: string, brief: string): void {
	appendHandoffAudit(stateDir, {
		event: "dispatch",
		via: "tool",
		cwd,
		sessionId,
		briefBytes: Buffer.byteLength(brief, "utf8"),
	});
}
