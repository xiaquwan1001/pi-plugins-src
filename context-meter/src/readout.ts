/**
 * pi-context-readout 的纯读数判据：阈值、读数快照形状、判读与报告正文。
 *
 * 只提供中性的上下文/会话读数，不持有任何训练端点（gpt-6.3-astra / gpt-6.2-sol）的
 * 轮次上限、交接线或催办规则；那些策略归 pi-auto 的模型策略资源。
 *
 * 为什么单独成模块：扩展入口只负责装配宿主事件/工具/命令；阈值与文案是纯函数，
 * 用例直接 import 这里，发布入口只保留插件 `default`（2026-12-16 收窄）。
 */

import type { SessionActivityCounts } from "pi-session-jsonl";

/** 展示阈值，不是交接线。 */
export const THRESHOLDS = [40, 60, 80] as const;

export type TurnStats = SessionActivityCounts;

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

/** 仅显示已达到的最高阈值，与底栏一致。 */
export function report(s: Snapshot, thresholds: readonly number[] = THRESHOLDS): string {
  const hit = s.known ? crossed(s.percent, thresholds) : null;
  const window = s.contextWindow > 0 ? fmt(s.contextWindow) : "未知";
  const usage = s.known && s.tokens !== null && s.percent !== null && s.remainingTokens !== null
    ? `上下文 ${round1(s.percent)}% · ${fmt(s.tokens)} / ${window} tokens · 剩余 ${fmt(s.remainingTokens)}${hit === null ? "" : ` · ≥${hit}%`}`
    : `上下文未知 · 窗口 ${window}`;
  const t = s.turns;
  if (t === null) return `${usage}\n轮次与工具拟调用数未知`;
  if (!t) return usage;
  const split = t.nestedToolCalls ? `（顶层 ${t.toolCalls} + 嵌套 ${t.nestedToolCalls}）` : "";
  return `${usage}\nuser ${t.userTurns} · 助手 ${t.assistantTurns}（有效 ${t.validAssistantTurns}）· 工具拟调用 ${t.allToolCalls}${split}`;
}
