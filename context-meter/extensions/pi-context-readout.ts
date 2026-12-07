/**
 * pi-context-readout — 给 agent 真实上下文读数，替代「靠自己估」。
 *
 * 要解决的问题（2026-11-28 起因）：模型会凭感觉报告「我上下文快满了 / 只剩 1%」，
 * 实测只用了 10–27%（见 `mem deepseek 上下文`）。任何写进 prompt 的阈值都会被复述成
 * 焦虑性结论，所以这里**不在 prompt 里写数字**，而是：
 *
 *   1. 工具 `context_usage()` —— 随时现查：已用/窗口/百分比/剩余 tokens + 判读。
 *   2. 到 40% / 60% / 80% 时**自动往上下文注入一条事实提示**（每条会话只发一次，
 *      压缩后百分比回落会自动重新武装）。提示只说数字和「这意味着什么」，
 *      不催收工、不打断当前回合（`deliverAs:"followUp"`，不 `triggerTurn`）。
 *   3. 命令 `/context` —— 人肉视角看同一组数字 + 阈值状态。
 *
 * 数据源：`ctx.getContextUsage()`（最近一次 assistant 响应回报的 usage + 尾部消息估算），
 * 这是 pi footer 用的同一个数字。`tokens === null` 表示刚压缩完、还没有新的 LLM 响应，
 * 这时如实报「未知」而不是编一个。
 */

import { appendFileSync } from "node:fs";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** 阈值：40% 开始准备交接 / 60% 优先收口 / 80% 立即收口或交接（判读文案可被 `PI_CONTEXT_READOUT_ADVICE` 覆盖）。 */
export const THRESHOLDS = [40, 60, 80] as const;
/** 百分比掉回「已触发阈值 − 这个数」时重新武装（压缩/新会话后能再次提示）。 */
export const REARM_DROP = 10;

/**
 * 自动提示里那句判读的默认文案：中性、可移植，不引用任何本机规范文件。
 * 每档只回答两件事——现在能干什么、什么时候该收口/交接。
 */
export const MEANING: Record<number, string> = {
  40: "40% 是「开始准备交接」的提示线，**不是硬限**：还可以继续做，只是别新开一大片工作范围；把手上的活做到能交接的程度即可。",
  60: "已过半：优先把当前这条线收口到可交接状态，别再开新的支线；需要时带着交接说明换新会话继续。",
  80: "接近压缩区间：建议立刻收口或交接，别再开新工作。数字随时可用 `context_usage` 复查。",
};

/** 自动提示判读文案的开关/覆盖入口：`off`（或 `0`/`false`/`no`）关掉注入，JSON 覆盖单档文案。 */
export const ADVICE_ENV = "PI_CONTEXT_READOUT_ADVICE";

export type Advice = { enabled: true; meaning: Record<number, string> } | { enabled: false };

/**
 * `PI_CONTEXT_READOUT_ADVICE`：
 *   - 未设/空：用 `MEANING`；
 *   - `off`：不自动注入（工具与 `/context` 照旧）；
 *   - JSON（如 `{"40":"…","80":"…"}`）：逐档覆盖，缺的档继续用默认文案。
 * 坏 JSON 按「没设置」处理：一句写错的配置不该让提示静默消失。
 */
export function parseAdvice(raw: string | undefined): Advice {
  const text = raw?.trim();
  if (!text) return { enabled: true, meaning: MEANING };
  if (/^(off|0|false|no)$/i.test(text)) return { enabled: false };
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const meaning: Record<number, string> = { ...MEANING };
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        const threshold = Number(key);
        if (Number.isFinite(threshold) && typeof value === "string" && value.trim()) meaning[threshold] = value;
      }
      return { enabled: true, meaning };
    }
  } catch {
    /* 坏 JSON ⇒ 退回默认文案 */
  }
  return { enabled: true, meaning: MEANING };
}

const STATUS_KEY = "pi-context-readout";

/** 排障用：`PI_CONTEXT_METER_DEBUG=<文件路径>` 时把每次判定的原始读数追加进去。 */
function debug(line: string): void {
  const file = process.env.PI_CONTEXT_METER_DEBUG?.trim();
  if (!file) return;
  try {
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* 排障日志失败不影响主流程 */
  }
}
/** 空参数 schema（工具不接受入参；不引 typebox 依赖，pi 的 TSchema 就是普通 JSON-Schema 对象） */
const EMPTY_PARAMS = { type: "object", properties: {}, additionalProperties: false };
const STATE_KEY = "context-meter";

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

/** 阈值判读：返回「已过的最高阈值」，没到 40% 返回 null。 */
export function crossed(percent: number | null, thresholds: readonly number[] = THRESHOLDS): number | null {
  if (percent === null) return null;
  let hit: number | null = null;
  for (const t of thresholds) if (percent >= t) hit = t;
  return hit;
}

/** 一句话判读（tool/命令/注入共用，避免三处口径漂移）。 */
export function verdict(s: Snapshot): string {
  if (!s.known) {
    return "读数未知（刚压缩完、或还没拿到本轮 assistant 响应）——等下一轮再查，不要据此猜余量。";
  }
  const p = s.percent as number;
  if (p < 40) return "未到 40%：余量充足，按原计划做整块工作即可。";
  if (p < 60) return "已过 40%：可以继续做，但开始准备交接（把手上的活做到可交接）。";
  if (p < 80) return "已过 60%：优先收口当前这条线，别再开新支线。";
  return "已过 80%：立即收口或交接。";
}

/** 给模型看的完整报告（tool 与注入共用正文）。 */
export function report(s: Snapshot): string {
  if (!s.known) {
    return [
      `上下文占用：未知（模型 ${s.model}，窗口 ${fmt(s.contextWindow)} tokens）`,
      "原因：刚压缩完或还没有本轮 assistant 响应回报 usage。下一轮再查；**不要**自行估算替代。",
    ].join("\n");
  }
  const marks = THRESHOLDS.map((t) => `${t}%${(s.percent as number) >= t ? " 已到" : " 未到"}`).join(" / ");
  return [
    `上下文占用（真实读数 ${s.at}）：**${s.percent}%** 已用 = ${fmt(s.tokens as number)} / ${fmt(s.contextWindow)} tokens`,
    `剩余 ${fmt(s.remainingTokens as number)} tokens（${s.remainingPercent}% 可用）；模型 ${s.model}`,
    `阈值：${marks}`,
    `判读：${verdict(s)}`,
    "口径：pi 内置 getContextUsage（最近一次 assistant usage + 尾部估算），与 footer 同一个数。任何「我只剩 x%」的自估都不作数。",
  ].join("\n");
}

/** 自动注入的短提示：只说事实 + 意味着什么，不催、不缩短工作范围。 */
export function notice(s: Snapshot, threshold: number, meaning: Record<number, string> = MEANING): string {
  return [
    `【上下文实测 ${s.percent}%（自动提示，阈值 ${threshold}%）】${fmt(s.tokens as number)} / ${fmt(s.contextWindow)} tokens，`,
    `剩 ${fmt(s.remainingTokens as number)} tokens（${s.remainingPercent}% 可用）。`,
    meaning[threshold] ?? meaning[40] ?? MEANING[40],
    "（要准确数字随时调 `context_usage`；这条是事实通报，不是要求你停手。）",
  ].join("");
}

export type ContextMeterOptions = {
  /** 测试用：覆盖阈值。 */
  thresholds?: readonly number[];
  /** 测试用：覆盖判读文案（优先于 `PI_CONTEXT_READOUT_ADVICE`）。 */
  meaning?: Record<number, string>;
  /** 测试用：直接给这份 advice（默认读 `PI_CONTEXT_READOUT_ADVICE`）。 */
  advice?: Advice;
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
  const advice = options.advice ?? parseAdvice(process.env[ADVICE_ENV]);
  const meaning = options.meaning ?? (advice.enabled ? advice.meaning : MEANING);

  /** 本会话已注入过的阈值（session_start 重置）。 */
  const fired = new Set<number>();
  let lastPercent: number | null = null;

  const reset = (): void => {
    fired.clear();
    lastPercent = null;
  };

  const paint = (ctx: ExtensionContext): void => {
    const s = snapshot(ctx);
    // 原生 footer 已经显示 `已用/窗口 41%/1.0M`，状态条**不再重复当前百分比**（用户 2026-12-05）。
    // 只在「已跨过某条阈值且还没重新武装」时留一个可操作标记；其余情况/未知读数都清掉这一段。
    const active =
      s.known && s.percent !== null
        ? [...fired]
            .filter((t) => (s.percent as number) >= t)
            .sort((a, b) => a - b)
            .pop()
        : undefined;
    ctx.ui.setStatus?.(STATUS_KEY, active === undefined ? undefined : `ctx ≥${active}% ⚠`);
  };

  /**
   * 观测 + 重新武装 + 算「该注入哪条阈值」，但**不改** `fired` 状态。
   * 只有真正发出提示的调用方才能 `claim()`（2026-12-05 审计：settle 只观测不注入，
   * 旧版让它在 `check()` 里标记 fired ⇒ 阈值被静默吃掉，该会话再也不提示）。
   */
  const observe = (ctx: ExtensionContext): { target: number | null; hit: number | null; snap: Snapshot } => {
    const s = snapshot(ctx);
    paint(ctx);
    debug(`check known=${s.known} tokens=${s.tokens} window=${s.contextWindow} pct=${s.percent} fired=[${[...fired]}] thresholds=[${thresholds}]`);
    if (!s.known) return { target: null, hit: null, snap: s };
    const percent = s.percent as number;

    // 压缩/切模型导致百分比回落 ⇒ 重新武装（否则一次会话只会提示一次，压缩后就再也不提示）
    if (lastPercent !== null && percent < lastPercent - REARM_DROP) {
      for (const t of thresholds) if (percent < t - REARM_DROP) fired.delete(t);
    }
    lastPercent = percent;

    const hit = crossed(percent, thresholds);
    const target = hit === null ? null : [...thresholds].filter((t) => t <= hit && !fired.has(t)).pop() ?? null;
    return { target, hit, snap: s };
  };

  /** 标记「这批阈值已提示过」。必须与真正发出提示成对调用。 */
  const claim = (hit: number | null): void => {
    if (hit === null) return;
    // 一次只注入最高那条（跨 40→80 时不必补发中间两条）
    for (const t of thresholds) if (t <= hit) fired.add(t);
  };

  /** 过阈值就注入一条（先 claim 再发；发失败有降级提示，不把额度白烧掉）。返回注入的阈值。 */
  const checkAndInject = (ctx: ExtensionContext): number | null => {
    // `PI_CONTEXT_READOUT_ADVICE=off`：只关自动注入，工具与 `/context` 照旧
    if (!advice.enabled) return null;
    const { target, hit, snap } = observe(ctx);
    if (target === null) return null;
    claim(hit);
    try {
      pi.sendMessage(
        {
          customType: STATE_KEY,
          content: notice(snap, target, meaning),
          display: true,
          details: { threshold: target, percent: snap.percent, tokens: snap.tokens, contextWindow: snap.contextWindow },
        },
        { deliverAs: "followUp" },
      );
      debug(`inject ok threshold=${target} pct=${snap.percent}`);
    } catch (err) {
      debug(`inject FAILED threshold=${target} err=${String(err)}`);
      // sendMessage 在不同宿主版本里可能拒绝空闲态投递：降级成 TUI 提示，绝不抛给 agent
      ctx.ui.notify(notice(snap, target, meaning), "info");
    }
    return target;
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
      return {
        content: [{ type: "text" as const, text: report(s) }],
        details: s,
      };
    },
  });

  pi.registerCommand("context", {
    description: "查看真实上下文占用（同 context_usage 工具）+ 阈值注入状态",
    handler: async (_args, ctx) => {
      const s = snapshot(ctx);
      const firedText = fired.size > 0 ? [...fired].sort((a, b) => a - b).join("%, ") + "%" : "无";
      ctx.ui.notify(`${report(s)}\n已注入过的阈值：${firedText}`, "info");
    },
  });

  // 每个 assistant 回合结束检查一次：过了阈值就注入（不触发新回合）
  pi.on("turn_end", async (_event, ctx) => {
    checkAndInject(ctx);
  });

  // settle 边界再查一次：只走同一条注入路径（不能只 observe —— 那会把阈值标记成已提示却不发）
  pi.on("agent_before_settle", async (_event, ctx) => {
    checkAndInject(ctx);
    return {};
  });

  pi.on("session_start", async (_event, ctx) => {
    reset();
    paint(ctx);
  });

  pi.on("session_shutdown", async () => {
    reset();
  });
}
