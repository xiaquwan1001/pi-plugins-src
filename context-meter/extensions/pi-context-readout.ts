/**
 * pi-context-readout — 给 agent 真实上下文读数，替代「靠自己估」。
 *
 * 要解决的问题（2026-11-28 起因）：模型会凭感觉报告「我上下文快满了 / 只剩 1%」，
 * 实测只用了 10–27%（见 `mem deepseek 上下文`）。任何写进 prompt 的阈值都会被复述成
 * 焦虑性结论，所以这里**不在 prompt 里写数字**，也**不往上下文注入任何消息**：
 *
 *   1. 工具 `context_usage()` —— 随时现查：已用/窗口/百分比/剩余 tokens + 判读。
 *   2. 命令 `/context` —— 人肉视角看同一组数字 + 阈值状态。
 *   3. 底栏状态段 —— 只标「已过哪条阈值」，按当前读数现算，不持久化。
 *
 * 口径：**只测不催**。催办（交接线、收口提醒）只有 `pi-auto` 一个主人；两套阈值并存会给
 * 模型互相矛盾的口径（2026-12-08 审计 §1.3）。
 *
 * 数据源：`ctx.getContextUsage()`（最近一次 assistant 响应回报的 usage + 尾部消息估算），
 * 这是 pi footer 用的同一个数字。`tokens === null` 表示刚压缩完、还没有新的 LLM 响应，
 * 这时如实报「未知」而不是编一个。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** 阈值：40% 开始准备交接 / 60% 优先收口 / 80% 立即收口或交接（只用于判读与底栏标记）。 */
export const THRESHOLDS = [40, 60, 80] as const;

const STATUS_KEY = "pi-context-readout";

/** 空参数 schema（工具不接受入参；不引 typebox 依赖，pi 的 TSchema 就是普通 JSON-Schema 对象） */
const EMPTY_PARAMS = { type: "object", properties: {}, additionalProperties: false };

export type Snapshot = {
  at: string;
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
  remainingTokens: number | null;
  remainingPercent: number | null;
  model: string;
  known: boolean;
};

function snapshot(ctx: ExtensionContext): Snapshot {
  let usage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  try {
    usage = ctx.getContextUsage();
  } catch {
    usage = undefined;
  }
  const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown";
  const tokens = usage?.tokens ?? null;
  // 窗口一律跟随 provider 配置（~/.pi/agent/models.json 的 contextWindow，2026-12-05 起为原生格式）：
  // 先用 ctx.getContextUsage() 报的窗口，缺失/为 0 时退回当前 model 的 contextWindow。
  // 插件自己**不持有**任何窗口常量，改窗口只改 provider 那一处。
  const contextWindow = usage?.contextWindow || ctx.model?.contextWindow || 0;
  const percent =
    usage?.percent ?? (tokens !== null && contextWindow > 0 ? (tokens / contextWindow) * 100 : null);
  const remainingTokens = tokens !== null && contextWindow > 0 ? Math.max(0, contextWindow - tokens) : null;
  const remainingPercent = percent !== null ? Math.max(0, 100 - percent) : null;
  return {
    at: new Date().toISOString(),
    tokens,
    contextWindow,
    percent: percent === null ? null : round1(percent),
    remainingTokens,
    remainingPercent: remainingPercent === null ? null : round1(remainingPercent),
    model,
    known: tokens !== null && percent !== null,
  };
}

const round1 = (n: number): number => Math.round(n * 10) / 10;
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
    return "读数未知（刚压缩完、或还没拿到本轮 assistant 响应）——等下一轮再查，不要据此猜余量。";
  }
  const hit = crossed(s.percent, thresholds);
  if (hit === null) return `未到 ${thresholds[0]}%：余量充足，按原计划做整块工作即可。`;
  const above = thresholds.length - 1 - thresholds.indexOf(hit);
  if (above === 0) return `已过 ${hit}%：立即收口或交接。`;
  if (above === 1) return `已过 ${hit}%：优先收口当前这条线，别再开新支线。`;
  return `已过 ${hit}%：可以继续做，但开始准备交接（把手上的活做到可交接）。`;
}

/** 给模型看的完整报告（tool 与命令共用正文）。 */
export function report(s: Snapshot, thresholds: readonly number[] = THRESHOLDS): string {
  if (!s.known) {
    return [
      `上下文占用：未知（模型 ${s.model}，窗口 ${fmt(s.contextWindow)} tokens）`,
      "原因：刚压缩完或还没有本轮 assistant 响应回报 usage。下一轮再查；**不要**自行估算替代。",
    ].join("\n");
  }
  const marks = thresholds.map((t) => `${t}%${(s.percent as number) >= t ? " 已到" : " 未到"}`).join(" / ");
  return [
    `上下文占用（真实读数 ${s.at}）：**${s.percent}%** 已用 = ${fmt(s.tokens as number)} / ${fmt(s.contextWindow)} tokens`,
    `剩余 ${fmt(s.remainingTokens as number)} tokens（${s.remainingPercent}% 可用）；模型 ${s.model}`,
    `阈值：${marks}`,
    `判读：${verdict(s, thresholds)}`,
    "口径：pi 内置 getContextUsage（最近一次 assistant usage + 尾部估算），与 footer 同一个数。任何「我只剩 x%」的自估都不作数。",
  ].join("\n");
}

export type ContextMeterOptions = {
  /** 测试用：覆盖阈值。 */
  thresholds?: readonly number[];
};

/** 环境变量覆盖阈值（按逗号分隔的百分比，升序；用于冒烟测试与临时调参）。 */
function envThresholds(): number[] | null {
  const raw = process.env.PI_CONTEXT_METER_THRESHOLDS?.trim();
  if (!raw) return null;
  const parsed = raw
    .split(",")
    .map((x) => Number(x.trim()))
    .filter((x) => Number.isFinite(x) && x > 0 && x <= 100)
    .sort((a, b) => a - b);
  return parsed.length > 0 ? parsed : null;
}

export default function contextReadoutExtension(pi: ExtensionAPI, options: ContextMeterOptions = {}): void {
  const thresholds = options.thresholds ?? envThresholds() ?? THRESHOLDS;

  /**
   * 刷底栏状态段：按**当前读数**现算已过的最高阈值（`s.percent >= t`），不记「已提示过」的集合，
   * 因此压缩/切模型把百分比打下去时标记会自动消失。只写 UI 状态，不发任何消息。
   */
  const paint = (ctx: ExtensionContext): void => {
    const s = snapshot(ctx);
    // 原生 footer 已经显示 `已用/窗口 41%/1.0M`，状态条**不再重复当前百分比**（用户 2026-12-05）。
    const active = s.known ? crossed(s.percent, thresholds) : null;
    ctx.ui.setStatus?.(STATUS_KEY, active === null ? undefined : `ctx ≥${active}% ⚠`);
  };

  pi.registerTool({
    name: "context_usage",
    label: "上下文占用",
    description:
      "当前会话的真实上下文占用：已用 tokens / 窗口 / 百分比 / 剩余。" +
      "任何关于「上下文快满了 / 只剩 x%」的判断都必须先调这个，不要靠估算或凭感觉。",
    promptSnippet: "查真实上下文占用（tokens/百分比/剩余）",
    promptGuidelines: [
      "需要判断上下文余量（是否该交接、还能不能继续）时调 `context_usage` 取实测数字；不要自行估算百分比。",
    ],
    // 无参数：给一个合法的空 JSON-Schema（TypeBox schema 就是普通对象，不引依赖）
    parameters: EMPTY_PARAMS,
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const s = snapshot(ctx);
      paint(ctx);
      return {
        content: [{ type: "text" as const, text: report(s, thresholds) }],
        details: s,
      };
    },
  });

  pi.registerCommand("context", {
    description: "查看真实上下文占用（同 context_usage 工具）",
    handler: async (_args, ctx) => {
      const s = snapshot(ctx);
      paint(ctx);
      ctx.ui.notify(report(s, thresholds), "info");
    },
  });

  // 每轮回答结束刷一次底栏读数（只算阈值标记，不注入消息；催办归 pi-auto）。
  pi.on("agent_end", async (_event, ctx) => {
    paint(ctx);
  });

  pi.on("session_start", async (_event, ctx) => {
    paint(ctx);
  });
}
