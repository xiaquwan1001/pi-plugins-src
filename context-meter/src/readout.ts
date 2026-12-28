/**
 * pi-context-readout 的纯读数判据：阈值、读数快照形状、判读与报告正文。
 *
 * 为什么单独成模块：扩展入口只负责装配宿主事件/工具/命令；阈值与文案是纯函数，
 * 用例直接 import 这里，发布入口只保留插件 `default`（2026-12-16 收窄）。
 */

/** 阈值：40% 开始准备交接 / 60% 优先收口 / 80% 立即收口或交接（只用于判读与底栏标记）。 */
export const THRESHOLDS = [40, 60, 80] as const;

/**
 * 会话轮次/工具调用口径（与 pi-session-jsonl.countSessionTurns 的计数对齐）。
 * 只做中性读数与阈值判读；是否注入提醒/自动交接由消费方（pi-astra-guard / pi-auto）决定。
 */
export const TURN_LIMITS = {
  minUserTurns: 2,
  minAssistantTurns: 15,
  minToolCalls: 1,
  handoffAssistantTurns: 78,
  handoffToolCalls: 78,
  maxAssistantTurns: 100,
  maxToolCalls: 100,
} as const;

export type TurnStats = {
  userTurns: number;
  assistantTurns: number;
  validAssistantTurns: number;
  toolCalls: number;
  totalCalls: number;
  modelIds?: string[];
  lastModel?: string | null;
  lastProvider?: string | null;
};

export type Snapshot = {
  at: string;
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
  remainingTokens: number | null;
  remainingPercent: number | null;
  model: string;
  known: boolean;
  turns?: TurnStats | null;
};

export const round1 = (n: number): number => Math.round(n * 10) / 10;
const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");

/** 阈值判读：返回「已过的最高阈值」，一档都没过（低于最低阈值）返回 null。 */
export function crossed(percent: number | null, thresholds: readonly number[] = THRESHOLDS): number | null {
  if (percent === null) return null;
  let hit: number | null = null;
  for (const t of thresholds) if (percent >= t) hit = t;
  return hit;
}

/**
 * 一句话判读（tool 与命令共用，避免两处口径漂移）。
 *
 * 档位按 `thresholds` 现算（`crossed`），不写死 40/60/80：`PI_CONTEXT_METER_THRESHOLDS=1` 时
 * 报告必须说「已过 1%」，否则排障通路自相矛盾。文案按「离最高一档还差几档」选：最后一档立即收口，
 * 倒数第二档优先收口，更低的档都只是「开始准备交接」——默认 3 档时与旧文案逐字一致。
 */
export function verdict(s: Snapshot, thresholds: readonly number[] = THRESHOLDS): string {
  if (!s.known) {
    return "读数未知（刚压缩完、或还没拿到本轮 assistant 响应）：下一轮再查一次。";
  }
  const hit = crossed(s.percent, thresholds);
  if (hit === null) return `未到 ${thresholds[0]}%：余量充足，按原计划做整块工作即可。`;
  const above = thresholds.length - 1 - thresholds.indexOf(hit);
  if (above === 0) return `已过 ${hit}%：立即收口或交接。`;
  if (above === 1) return `已过 ${hit}%：优先收口当前这条线。`;
  return `已过 ${hit}%：可以继续做，但开始准备交接（把手上的活做到可交接）。`;
}

/** 轮次/工具调用判读（中性解释，不构成注入催办）。 */
export function turnVerdict(t: TurnStats): string {
  if (
    t.toolCalls >= TURN_LIMITS.maxToolCalls ||
    t.assistantTurns >= TURN_LIMITS.maxAssistantTurns
  ) {
    return `已达单会话上限保护线（助手 ${TURN_LIMITS.maxAssistantTurns} 轮 / 工具调用 ${TURN_LIMITS.maxToolCalls} 次）：立即收口并交接。`;
  }
  if (
    t.assistantTurns >= TURN_LIMITS.handoffAssistantTurns ||
    t.toolCalls >= TURN_LIMITS.handoffToolCalls
  ) {
    return `已到 ${TURN_LIMITS.handoffAssistantTurns}~80 轮安全交接点：收尾到可编译/可定位状态并交接（主会话优先用 session_handoff；子代理只回报派发方）。`;
  }
  if (
    t.validAssistantTurns < TURN_LIMITS.minAssistantTurns ||
    t.userTurns < TURN_LIMITS.minUserTurns ||
    t.toolCalls < TURN_LIMITS.minToolCalls
  ) {
    return `未达本地参考线（user 消息 ≥${TURN_LIMITS.minUserTurns} 轮、有效助手 ≥${TURN_LIMITS.minAssistantTurns} 轮、工具调用 ≥${TURN_LIMITS.minToolCalls}）：在当前会话继续完成真实任务，勿单开短会话或机械重复凑轮数。`;
  }
  return `已满足本地数量参考线，不代表上游通过；继续保持真实编码/验证，接近 ${TURN_LIMITS.handoffAssistantTurns}~80 轮或上下文交接线前提前交接。`;
}

/** 轮次/工具调用报告正文。 */
export function turnReport(t: TurnStats): string {
  return [
    `会话轮次（本会话活跃分支）：user 消息 ${t.userTurns} 条（参考 ${TURN_LIMITS.minUserTurns}） / 助手 ${t.assistantTurns} 轮（有效 ${t.validAssistantTurns}，最低 ${TURN_LIMITS.minAssistantTurns}，上限 ${TURN_LIMITS.maxAssistantTurns}） / 工具调用 ${t.toolCalls} 次（上限 ${TURN_LIMITS.maxToolCalls}）`,
    `轮次判读：${turnVerdict(t)}`,
    "user 是本地角色计数，可含派单或扩展输入，不代表真人发言；插件 custom_message 不计入。",
  ].join("\n");
}

/** 底栏轮次摘要：只在有会话内容时显示；接近/达到交接或上限带 ⚠。 */
export function turnStatus(t: TurnStats | null | undefined): string | null {
  if (!t || (t.userTurns === 0 && t.assistantTurns === 0 && t.toolCalls === 0)) return null;
  const warn =
    t.assistantTurns >= TURN_LIMITS.handoffAssistantTurns ||
    t.toolCalls >= TURN_LIMITS.handoffToolCalls ||
    t.assistantTurns >= TURN_LIMITS.maxAssistantTurns ||
    t.toolCalls >= TURN_LIMITS.maxToolCalls;
  return `轮 ${t.assistantTurns}/${TURN_LIMITS.maxAssistantTurns} 工 ${t.toolCalls}/${TURN_LIMITS.maxToolCalls} 用 ${t.userTurns}${warn ? " ⚠" : ""}`;
}

/** 给模型看的完整报告（tool 与命令共用正文）。 */
export function report(s: Snapshot, thresholds: readonly number[] = THRESHOLDS): string {
  const turnLines = s.turns ? turnReport(s.turns).split("\n") : [];
  if (!s.known) {
    return [
      `上下文占用：未知（模型 ${s.model}，窗口 ${fmt(s.contextWindow)} tokens）`,
      "原因：刚压缩完或还没有本轮 assistant 响应回报 usage；下一轮再查一次即可。",
      ...turnLines,
    ].join("\n");
  }
  const marks = thresholds.map((t) => `${t}%${(s.percent as number) >= t ? " 已到" : " 未到"}`).join(" / ");
  return [
    `上下文占用（真实读数 ${s.at}）：**${s.percent}%** 已用 = ${fmt(s.tokens as number)} / ${fmt(s.contextWindow)} tokens`,
    `剩余 ${fmt(s.remainingTokens as number)} tokens（${s.remainingPercent}% 可用）；模型 ${s.model}`,
    `阈值：${marks}`,
    `判读：${verdict(s, thresholds)}`,
    ...turnLines,
    "口径：pi 内置 getContextUsage（最近一次 assistant usage + 尾部估算），与 footer 同源；轮次来自当前活跃分支消息计数。",
  ].join("\n");
}
