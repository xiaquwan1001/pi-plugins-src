/**
 * pi-context-readout 的纯读数判据：阈值、读数快照形状、判读与报告正文。
 *
 * 只提供中性的上下文/会话读数，不持有任何训练端点（gpt-6.3-astra / gpt-6.2-sol）的
 * 轮次上限、交接线或催办规则；那些策略归 pi-astra-guard。
 *
 * 为什么单独成模块：扩展入口只负责装配宿主事件/工具/命令；阈值与文案是纯函数，
 * 用例直接 import 这里，发布入口只保留插件 `default`（2026-12-16 收窄）。
 */

/** 阈值：40% 开始准备交接 / 60% 优先收口 / 80% 立即收口或交接（只用于判读与底栏标记）。 */
export const THRESHOLDS = [40, 60, 80] as const;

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

/** 轮次/工具调用原始计数（只报读数，不含门槛/上限/判读；训练规则由 pi-astra-guard 负责）。 */
export function turnReport(t: TurnStats): string {
  return [
    `会话轮次（本会话活跃分支原始计数）：user 消息 ${t.userTurns} 条 / 助手 ${t.assistantTurns} 轮（有效 ${t.validAssistantTurns}）/ 工具调用 ${t.toolCalls} 次`,
    "user 是本地角色计数，可含派单或扩展输入，不代表真人发言；插件 custom_message 不计入。",
  ].join("\n");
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
