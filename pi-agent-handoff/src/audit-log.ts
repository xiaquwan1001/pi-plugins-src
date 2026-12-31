/**
 * `/handoff-new` 的**落盘**审计（`<state>/agent-handoff/audit.log`，JSONL 追加）。
 *
 * 为什么要有它：这条命令的所有拒收/取消/异常路径此前只 `ctx.ui.notify` 一句 —— TUI 滚掉就没了，
 * pi 的扩展命令错误也只走 UI 监听器（`dist/core/extensions/runner.js: emitError` → 无日志）。
 * 结果是「agent 调了 `auto_switch handoff`、pi-auto 也记了 `renew-handoff`，但会话根本没换手」这类
 * 事故事后无法归因（2026-12-08/09 两次，只能靠排除法猜）。写盘口径与 pi-auto 的 `audit.log` 一致：
 * 一条一行 JSON、`ts` 在前，任何事件都不抛（审计失败不许阻断交接）。
 */
import path from "node:path";
import { appendAuditLine, clampText } from "pi-plugin-kit";

export interface HandoffAuditEvent {
	/** `dispatch`（收到/发起一次派发：命令、工具记录、`agent_settled` 自动派发）| `refuse`（拒收/取消/异常，必带 `reason`）| `swapped`（真换了会话）| `deferred`（本 settle 周期的派发权被别的插件拿走，pending 留下个周期重试，见 `dispatch-arbitration`）。 */
	event: "dispatch" | "refuse" | "swapped" | "deferred" | "settled";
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
	/** brief 落盘路径（`<state>/agent-handoff/briefs/…`）：指针模式的 kickoff 指的就是它，事后对账用。 */
	briefFile?: string;
	/**
	 * 这次 kickoff 发的是什么：`pointer`（只给 brief 的路径 + 「先自己规划」，`kickoffMode:"pointer"`）|
	 * `full`（brief 全文注入，旧行为）。换手后「新会话看没看到待办」取决于这个值。
	 */
	kickoffMode?: "pointer" | "full";
	/** kickoff 消息的字节数（`pointer` 时应当远小于 `briefBytes`；两者差 = 被挡在规划之外的内容量）。 */
	kickoffBytes?: number;
	/**
	 * brief 从哪来：`written`（调用方写好）| `renew`（按 done/todo/human 机械合成）| `mechanical`（到线自动交接）。
	 * 同一个 `via:"tool"` 里也要分得清「模型写的」与「按三段事实合成的」。
	 */
	briefSource?: "written" | "renew" | "mechanical";
	/**
	 * 本次提交带了 `human` 参数（手写 brief 路径会并入 `## 卡人的项（不要再试，等用户）`）。
	 * 只在提供时写 true；不改变其它审计字段的语义。
	 */
	humanProvided?: boolean;
	/** 命令参数是否就是 tool 刚记下的那份 brief（`replay`）；为 false 说明是第二个派发者（pi-auto）。 */
	replay?: boolean;
	/** 换手成功后的新会话 id。 */
	replacementSessionId?: string | null;
	/**
	 * `swapped` 的迟到确认：`newSession` 到了等待上界才返回（换会话其实早已发生、`withSession` 已跑过）。
	 * 与 `session_start` 回读那条 `swapped`（`fromPid`/`fromSessionId` 在场）不是同一来源，事后对账时区分。
	 */
	lateConfirm?: boolean;
	/**
	 * `session_start` 回读 `last-handoff.json` 确认换手时，那次派发是哪个进程/哪个会话发出的
	 * （`swapped` 的现场证据；同一进程换手时 `fromPid` 等于本进程，`fromSessionId` 才是被换掉的那个会话）。
	 */
	fromPid?: number;
	fromSessionId?: string | null;
	error?: string;
	/**
	 * 这次交接的 `goal`（人类可读的一行目标，**≤200 字符截断**）。客户端/hub 侧 `lineage.goal` 的
	 * 对账字段：hub 在 `handoffs.json` 的 links 记录里落同样的值，混合链下两边都能取到。
	 * 只写目标本身，不写 brief 正文。
	 */
	goal?: string;
	/** Replacement model (explicit request or inherited parent model; actual when fallback known). */
	model?: string;
	/** Where the model default came from: explicit request / inherited parent session / hub default. */
	modelSource?: "explicit" | "inherited" | "default";
	/** Inherited parent model could not be applied; delivery continued with the hub default. */
	modelFallback?: { requested: string; actual: string | null };
	/** Hub provider targeting / lineage / delivery fields (generic API has no persisted parentId). */
	provider?: "hub" | "taskboard";
	relation?: "handoff" | "spawn" | "relay" | "fork";
	toSessionId?: string;
	parentId?: string | null;
	briefHash?: string | null;
	dedupe?: boolean;
	createDedupe?: boolean;
	promptDedupe?: boolean;
	operationKey?: string;
	sessionCreated?: boolean;
	promptFailed?: boolean;
	/** Old-session stop outcome kept separate from kickoff delivery. */
	oldStop?: string;
	stoppedOld?: boolean;
	oldStopError?: string;
	/** `settled` audit of the aborted/ended old turn after a tool-path handoff. */
	aborted?: boolean;
	/** hub 错误体的 `retryable` / `retryAfterMs` 解析结果（Q8）。 */
	retryable?: boolean;
	retryAfterMs?: number;
	/** 本次提交实际尝试次数（含首次）。 */
	attempts?: number;
	/** 失败分支是否已清掉 keepAlive。 */
	clearedKeepAlive?: boolean;
}

/** `goal` 的落库口径（与 hub 侧 `links[<id>].goal` 一致）：trim 后 ≤200 字符，空串 ⇒ 不写。 */
export const AUDIT_GOAL_MAX_CHARS = 200;

export const clampGoal = (goal: unknown): string | undefined => clampText(goal, AUDIT_GOAL_MAX_CHARS);

export function auditPath(stateDir: string): string {
	return path.join(stateDir, "audit.log");
}

/** 追加一条审计。目录不存在就建；写不进去只放弃这一条（返回值只为测试）。 */
export function appendHandoffAudit(stateDir: string, event: HandoffAuditEvent, now: Date = new Date()): boolean {
	// 建目录 + 轮转 + 追加 `ts` 在前的 JSONL 归 kit 的 `appendAuditLine`（失败 false、不抛）；
	// `now` 走 opts 注入，保持既有签名与时间戳口径不变。
	return appendAuditLine(auditPath(stateDir), event, { now });
}
