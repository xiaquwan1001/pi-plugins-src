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
 * 口径：**只测不催也不判训练规则**。上下文/轮次只报原始读数；Astra/GPT 训练会话的轮次上限、
 * 交接线、续做提醒由 `pi-auto` 的模型策略控制。
 *
 * 数据源：`ctx.getContextUsage()`（最近一次 assistant 响应回报的 usage + 尾部消息估算），
 * 这是 pi footer 用的同一个数字。`tokens === null` 表示刚压缩完、还没有新的 LLM 响应，
 * 这时如实报「未知」而不是编一个。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { activeBranchEntries, countSessionTurns, ownSessionEntries } from "pi-session-jsonl";

import { THRESHOLDS, crossed, report, round1, type Snapshot, type TurnStats } from "../src/readout.ts";

const STATUS_KEY = "pi-context-readout";

/** 空参数 schema（工具不接受入参；不引 typebox 依赖，pi 的 TSchema 就是普通 JSON-Schema 对象） */
const EMPTY_PARAMS = { type: "object", properties: {}, additionalProperties: false };

type BranchEntry = { type?: string; message?: { role?: string; nestedCalls?: { calls?: unknown } } };

function branchEntries(ctx: ExtensionContext): BranchEntry[] {
  try {
    const sm = (ctx as any).sessionManager;
    if (!sm) return [];
    if (typeof sm.getBranch === "function") {
      const branch = sm.getBranch();
      if (Array.isArray(branch)) return ownSessionEntries(branch, sm.getHeader?.());
    }
    if (typeof sm.getEntries === "function") {
      const entries = sm.getEntries();
      if (Array.isArray(entries)) return ownSessionEntries(activeBranchEntries(entries), sm.getHeader?.());
    }
  } catch {
    // 读数失败按空会话处理（只测不催；不因为读不到会话而抛错）
  }
  return [];
}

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
  let turns: TurnStats | null = null;
  try {
    const entries = branchEntries(ctx);
    const counts = countSessionTurns(entries);
    // Pi 把嵌套调用记在外层结果上。details 是工具自报，可能重复，不能再加一次。
    let nestedToolCalls = 0;
    for (const entry of entries) {
      if (entry?.type !== "message" || entry.message?.role !== "toolResult") continue;
      const calls = entry.message.nestedCalls?.calls;
      if (Array.isArray(calls)) nestedToolCalls += calls.length;
    }
    turns = { ...counts, nestedToolCalls, allToolCalls: counts.toolCalls + nestedToolCalls };
  } catch {
    turns = null;
  }
  return {
    at: new Date().toISOString(),
    tokens,
    contextWindow,
    percent: percent === null ? null : round1(percent),
    remainingTokens,
    remainingPercent: remainingPercent === null ? null : round1(remainingPercent),
    model,
    known: tokens !== null && percent !== null,
    turns,
  };
}

type ContextMeterOptions = {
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
  const paint = (ctx: ExtensionContext, s = snapshot(ctx)): void => {
    // 原生 footer 已经显示 `已用/窗口 41%/1.0M`，状态条**不再重复当前百分比**（用户 2026-12-05）。
    const active = s.known ? crossed(s.percent, thresholds) : null;
    ctx.ui.setStatus?.(STATUS_KEY, active !== null ? `ctx ≥${active}% ⚠` : undefined);
  };

  pi.registerTool({
    name: "context_usage",
    label: "上下文占用",
    description:
      "当前会话的上下文占用、user 消息、有效助手轮次与工具调用读数（合计顶层与已记录的嵌套调用，排除可识别的 fork 父历史）。",
    // 无参数：给一个合法的空 JSON-Schema（TypeBox schema 就是普通对象，不引依赖）
    parameters: EMPTY_PARAMS,
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const s = snapshot(ctx);
      paint(ctx, s);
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
      paint(ctx, s);
      ctx.ui.notify(report(s, thresholds), "info");
    },
  });

  // 每轮回答结束刷一次底栏读数（只算阈值标记，不注入消息；催办归 pi-auto）。
  pi.on("agent_end", async (_event, ctx) => {
    paint(ctx);
  });

  pi.on("session_start", async (_event, ctx) => {
    pi.events?.emit("subagent:acknowledge-extension", { id: STATUS_KEY });
    paint(ctx);
  });
}
