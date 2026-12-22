/**
 * `/handoff-new` 的**落盘**审计（`<state>/agent-handoff/audit.log`，JSONL 追加）。
 *
 * 为什么要有它：这条命令的所有拒收/取消/异常路径此前只 `ctx.ui.notify` 一句 —— TUI 滚掉就没了，
 * pi 的扩展命令错误也只走 UI 监听器（`dist/core/extensions/runner.js: emitError` → 无日志）。
 * 结果是「agent 调了 `auto_switch handoff`、pi-auto 也记了 `renew-handoff`，但会话根本没换手」这类
 * 事故事后无法归因（2026-12-08/09 两次，只能靠排除法猜）。写盘口径与 pi-auto 的 `audit.log` 一致：
 * 一条一行 JSON、`ts` 在前，任何事件都不抛（审计失败不许阻断交接）。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { appendAuditLine, clampText } from "pi-plugin-kit";

import type { HandoffModelRef, HandoffThinkingLevel, HandoffTargetConfig } from "./target-config.ts";

export interface HandoffAuditEvent {
	/** `dispatch`（收到/发起一次派发：命令、工具记录、`agent_settled` 自动派发）| `refuse`（拒收/取消/异常，必带 `reason`）| `swapped`（真换了会话）| `deferred`（本 settle 周期的派发权被别的插件拿走，pending 留下个周期重试，见 `dispatch-arbitration`）| `config-applied`（替换会话上目标配置 model+thinking 应用并验证通过，带 `target` 与每维 provenance）| `config-clamped`（ticket 04 / spec §6.3 唯一放宽行：「显式 model 覆盖 + 继承 thinking」且生效电平被**向下**钳 —— 带 `target`（含 provenance）与 `actual`（生效电平），交接照常推进、kickoff 照常入队）| `config-apply-failed`（目标配置应用失败：替换侧宣告自己的失败，或旧侧宣告 readback 漂移 / apply 超时 —— 带 `target`-vs-`actual` 与 `reason`，见 §7 扣下编排）。 */
	event: "dispatch" | "refuse" | "swapped" | "deferred" | "config-applied" | "config-clamped" | "config-apply-failed";
	/**
	 * 来源：`command`（`/handoff-new` 被打字/被 pi-auto 派发）| `tool`（`session_handoff` 记下 brief 那一刻）|
	 * `auto`（`agent_settled` 自动派发那次，以及 `session_start` 回读 `last-handoff.json` 确认换手成功）。
	 */
	via: "command" | "tool" | "auto";
	/**
	 * `refuse` 的原因：`bad-args`（`/handoff-new` typed 命令的 flag 文法拒收：未知 flag / 缺值 / 非法枚举，ticket 05）/
	 * `no-brief` / `brief-too-short` / `brief-too-large` / `debounce` / `same-session` / `not-tui` / `config-unavailable`（目标配置的 model 或 thinking 在 submit 时捕获不全，绝不退化成 Pi 默认值）/ `switch-cancelled` /
	 * `timeout`（`waitForIdle`/`newSession` 超过 `PI_AGENT_HANDOFF_WAIT_MS`，见 `src/wait.ts`）/ `error`。
	 * `config-apply-failed` 行上的原因：`model-unresolvable` / `set-model-failed` / `thinking-mismatch`（替换侧宣告）|
	 * `readback-mismatch`（旧侧 §6.3 验证矩阵漂移宣告）/ `apply-timeout`（上界到点而应用未达终态，spec §6.2.1）。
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
	 * 配置 verdict 行（`config-applied` / `config-apply-failed`）也带它：按 `(cwd, fromSessionId)`
	 * 作用域到一次交接尝试 —— 生产里旧侧与替换侧是两个扩展实例，审计文件是唯一的跨实例通道
	 * （`readConfigVerdict` 读侧，ticket 03）。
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
	/** hub 错误体的 `retryable` / `retryAfterMs` 解析结果（Q8）。 */
	retryable?: boolean;
	retryAfterMs?: number;
	/** 本次提交实际尝试次数（含首次）。 */
	attempts?: number;
	/** 失败分支是否已清掉 keepAlive。 */
	clearedKeepAlive?: boolean;
	/**
	 * `config-applied` / `config-clamped` 携带的**目标配置**（model provider+id + thinking + 每维 provenance `inherit`/`explicit`）；
	 * `config-apply-failed` 也带它（target-vs-actual 对账的 target 半边）。
	 * 替换侧据此知道「生效的是哪套配置、从哪来」。
	 */
	target?: HandoffTargetConfig;
	/**
	 * `config-apply-failed` 的 **actual**（§7.1 target-vs-actual 明细）：替换会话的实况读回
	 * （model provider+id + 生效 thinking）。`apply-timeout` 形状下替换侧从未完成 `session_start`，
	 * 旧侧没有读回可比 ⇒ 缺省（不猜）。
	 */
	actual?: { model?: HandoffModelRef; thinking?: HandoffThinkingLevel };
}

/** `goal` 的落库口径（与 hub 侧 `links[<id>].goal` 一致）：trim 后 ≤200 字符，空串 ⇒ 不写。 */
export const AUDIT_GOAL_MAX_CHARS = 200;

/** 一次交接尝试的配置终态 verdict（单向）：`verified` = 应用并读回通过；`failed` = 任一侧宣告应用失败。 */
export type ConfigVerdict = "verified" | "failed";

/**
 * 同步读回全部合法审计行。审计是追加式 JSONL：单行坏就跳过那一行，不废掉整个文件；
 * 文件不存在 / 读不了 ⇒ `[]`。永不抛 —— 审计读失败不许挡交接（最坏是安全拒收）。
 */
export function readHandoffAudit(stateDir: string): HandoffAuditEvent[] {
	let raw: string;
	try {
		raw = readFileSync(auditPath(stateDir), "utf8");
	} catch {
		return [];
	}
	const events: HandoffAuditEvent[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as HandoffAuditEvent;
			if (parsed && typeof parsed === "object") events.push(parsed);
		} catch {
			/* 坏行：跳过，不拖垮其余行 */
		}
	}
	return events;
}

/**
 * 读一次交接尝试的配置终态 verdict（ticket 03 审计 verdict 通道）。verdict 行按
 * `(cwd, fromSessionId)` 作用域 —— `fromSessionId` 是被交棒的会话，替换侧与旧侧写的
 * verdict 行都带它（生产里两侧是不同扩展实例，审计文件是唯一跨实例通道，spec §6.2.1）。
 * `config-apply-failed` 优先于 `config-applied`（failed 是终态，`failed → verified` 永不发生）；
 * 没有 verdict 行 ⇒ `undefined`（未决 ⇒ 旧侧扣下 kickoff —— 审计写失败最多造成安全拒收，
 * 绝不阻断交接本身）。
 */
export function readConfigVerdict(stateDir: string, cwd: string, fromSessionId: string): ConfigVerdict | undefined {
	let failed = false;
	let applied = false;
	for (const event of readHandoffAudit(stateDir)) {
		if (event.cwd !== cwd || event.fromSessionId !== fromSessionId) continue;
		if (event.event === "config-apply-failed") failed = true;
		else if (event.event === "config-applied") applied = true;
	}
	if (failed) return "failed";
	if (applied) return "verified";
	return undefined;
}

/**
 * 换手是否已被替换侧的 `session_start` 确认（`recordSwapOnStart` 回读 `last-handoff.json`
 * 写下带 `fromPid`/`fromSessionId` 的 `swapped`）。旧侧据此认出「换手已落地、但应用未达
 * 终态」的 apply-timeout 竞态形状（spec §6.2.1）：确认行就是现场证据，作用域同上。
 */
export function readSwapConfirmation(stateDir: string, cwd: string, fromSessionId: string): boolean {
	return readHandoffAudit(stateDir).some(
		(event) => event.event === "swapped" && event.cwd === cwd && event.fromSessionId === fromSessionId,
	);
}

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
