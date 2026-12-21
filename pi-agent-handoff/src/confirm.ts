/**
 * 交棒确认（第 7 轮审计决策 7）的装配面：读端消费 `last-handoff.json` 并落 `swapped` 审计，
 * 工具通道落 `dispatch` 审计。移出 `extensions/pi-agent-handoff.ts` 是为了让入口保持「装配 + 文案」
 * （第 6 轮门的 `A:handoff 入口变薄` 判据：< 380 行）。
 *
 * 两侧字段名与文件名是跨包契约：`{fromPid, fromSessionId, cwd, at}`、`state/agent-handoff/last-handoff.json`。
 * `pi-auto` 3.0.0 起不再读它（交棒确认的读侧与轮询都收在本包），但字段名仍是外部可查的审计口径，
 * 改名要先确认没有别的消费方。
 */
import { appendHandoffAudit } from "./audit-log.ts";
import type { ConsumedHandoff, LastHandoffStore } from "./last-handoff.ts";

/**
 * 新会话启动时消费上一次交棒的记录：命中 ⇒ 写一条 `swapped` 审计（换手真的发生了），店面已由
 * `consume()` 删掉，并把消费证据（含可选 `target`：替换侧要应用的继承目标配置）交回调用方。
 * `fromPid === process.pid` 或 cwd 不同时 `consume()` 自己会拒绝 ⇒ 这里返回 `undefined`（没消费）。
 */
export function recordSwapOnStart(stateDir: string, store: LastHandoffStore, cwd: string, sessionId: string): ConsumedHandoff | undefined {
	const consumed = store.consume(cwd, sessionId);
	if (!consumed) return undefined;
	appendHandoffAudit(stateDir, {
		event: "swapped",
		via: "auto",
		cwd,
		sessionId,
		fromPid: consumed.fromPid,
		fromSessionId: consumed.fromSessionId,
	});
	return consumed;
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
