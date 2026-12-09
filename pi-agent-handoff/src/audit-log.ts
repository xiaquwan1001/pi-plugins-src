/**
 * `/handoff-new` 的**落盘**审计（`<state>/agent-handoff/audit.log`，JSONL 追加）。
 *
 * 为什么要有它：这条命令的所有拒收/取消/异常路径此前只 `ctx.ui.notify` 一句 —— TUI 滚掉就没了，
 * pi 的扩展命令错误也只走 UI 监听器（`dist/core/extensions/runner.js: emitError` → 无日志）。
 * 结果是「agent 调了 `auto_switch handoff`、pi-auto 也记了 `renew-handoff`，但会话根本没换手」这类
 * 事故事后无法归因（2026-12-08/09 两次，只能靠排除法猜）。写盘口径与 pi-auto 的 `audit.log` 一致：
 * 一条一行 JSON、`ts` 在前，任何事件都不抛（审计失败不许阻断交接）。
 */
import fs from "node:fs";
import path from "node:path";

export interface HandoffAuditEvent {
	/** `dispatch`（收到/发起一次派发：命令、工具记录、`agent_settled` 自动派发）| `refuse`（拒收/取消/异常，必带 `reason`）| `swapped`（真换了会话）。 */
	event: "dispatch" | "refuse" | "swapped";
	/**
	 * 来源：`command`（`/handoff-new` 被打字/被 pi-auto 派发）| `tool`（`session_handoff` 记下 brief 那一刻）|
	 * `auto`（`agent_settled` 自动派发那次，以及 `session_start` 回读 `last-handoff.json` 确认换手成功）。
	 */
	via: "command" | "tool" | "auto";
	/**
	 * `refuse` 的原因：`no-brief` / `brief-too-short` / `brief-too-large` / `debounce` / `same-session` / `not-tui` / `switch-cancelled` /
	 * `timeout`（`waitForIdle`/`newSession` 超过 `PI_AGENT_HANDOFF_WAIT_MS`，见 `src/wait.ts`）/ `error`。
	 */
	reason?: string;
	cwd?: string;
	sessionId?: string | null;
	briefBytes?: number;
	/** 命令参数是否就是 tool 刚记下的那份 brief（`replay`）；为 false 说明是第二个派发者（pi-auto）。 */
	replay?: boolean;
	/** 换手成功后的新会话 id。 */
	replacementSessionId?: string | null;
	/**
	 * `session_start` 回读 `last-handoff.json` 确认换手时，那次派发是哪个进程/哪个会话发出的
	 * （`swapped` 的现场证据；同一进程换手时 `fromPid` 等于本进程，`fromSessionId` 才是被换掉的那个会话）。
	 */
	fromPid?: number;
	fromSessionId?: string | null;
	error?: string;
}

export function auditPath(stateDir: string): string {
	return path.join(stateDir, "audit.log");
}

/** 追加一条审计。目录不存在就建；写不进去只放弃这一条（返回值只为测试）。 */
export function appendHandoffAudit(stateDir: string, event: HandoffAuditEvent, now: Date = new Date()): boolean {
	const line = JSON.stringify({ ts: now.toISOString(), ...event });
	try {
		fs.mkdirSync(stateDir, { recursive: true });
		fs.appendFileSync(auditPath(stateDir), `${line}\n`);
		return true;
	} catch {
		return false;
	}
}
