/**
 * pi-astra-guard —— free.pirten.com（gpt-6.3-astra / gpt-6.2-sol）规则的纯判据层。
 *
 * 只做纯计算：模型匹配、轮次评估（最低线/交接线/上限）、注入文案、密钥脱敏、重复派发判据。
 * 读文件/事件/注入/状态都在 `extensions/pi-astra-guard.ts`；本模块零宿主 import。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const GUARD_API_VERSION = 1;

export const HANDOFF_MARKER = "【pi-astra-guard 自动交接】";
export const CONTINUE_MARKER = "【pi-astra-guard 短会话续做】";

export const DEFAULT_MODELS = ["gpt-6.3-astra", "gpt-6.2-sol"];

export const GUARD_DEFAULTS = {
  enabled: true,
  models: DEFAULT_MODELS,
  minUserTurns: 2,
  minAssistantTurns: 15,
  minToolCalls: 1,
  handoffAssistantTurns: 78,
  handoffToolCalls: 78,
  handoffContextTokens: 180000,
  maxAssistantTurns: 100,
  maxToolCalls: 100,
  maxAutoContinue: 3,
  blockCompaction: true,
  redactSecrets: true,
  blockDuplicateDispatch: true,
  autoHandoff: true,
};

function envBool(env, key, fallback) {
  const raw = env?.[key];
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const text = String(raw).trim().toLowerCase();
  if (["0", "false", "off", "no"].includes(text)) return false;
  if (["1", "true", "on", "yes"].includes(text)) return true;
  return fallback;
}

function envInt(env, key, fallback) {
  const raw = env?.[key];
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** 从 env 解析配置（未知/非法值回落默认，不抛）。 */
export function resolveConfig(env = process.env) {
  const rawModels = env?.PI_ASTRA_GUARD_MODELS;
  const models =
    typeof rawModels === "string" && rawModels.trim()
      ? rawModels
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : DEFAULT_MODELS.slice();
  return {
    enabled: envBool(env, "PI_ASTRA_GUARD_ENABLE", GUARD_DEFAULTS.enabled),
    models,
    minUserTurns: envInt(env, "PI_ASTRA_GUARD_MIN_USER_TURNS", GUARD_DEFAULTS.minUserTurns),
    minAssistantTurns: envInt(env, "PI_ASTRA_GUARD_MIN_ASSISTANT_TURNS", GUARD_DEFAULTS.minAssistantTurns),
    minToolCalls: envInt(env, "PI_ASTRA_GUARD_MIN_TOOL_CALLS", GUARD_DEFAULTS.minToolCalls),
    handoffAssistantTurns: envInt(env, "PI_ASTRA_GUARD_HANDOFF_ROUNDS", GUARD_DEFAULTS.handoffAssistantTurns),
    handoffToolCalls: envInt(env, "PI_ASTRA_GUARD_HANDOFF_TOOL_CALLS", GUARD_DEFAULTS.handoffToolCalls),
    handoffContextTokens: envInt(env, "PI_ASTRA_GUARD_HANDOFF_TOKENS", GUARD_DEFAULTS.handoffContextTokens),
    maxAssistantTurns: envInt(env, "PI_ASTRA_GUARD_MAX_ROUNDS", GUARD_DEFAULTS.maxAssistantTurns),
    maxToolCalls: envInt(env, "PI_ASTRA_GUARD_MAX_TOOL_CALLS", GUARD_DEFAULTS.maxToolCalls),
    maxAutoContinue: envInt(env, "PI_ASTRA_GUARD_MAX_CONTINUE", GUARD_DEFAULTS.maxAutoContinue),
    blockCompaction: envBool(env, "PI_ASTRA_GUARD_BLOCK_COMPACT", GUARD_DEFAULTS.blockCompaction),
    redactSecrets: envBool(env, "PI_ASTRA_GUARD_REDACT", GUARD_DEFAULTS.redactSecrets),
    blockDuplicateDispatch: envBool(env, "PI_ASTRA_GUARD_DEDUPE_DISPATCH", GUARD_DEFAULTS.blockDuplicateDispatch),
    autoHandoff: envBool(env, "PI_ASTRA_GUARD_AUTO_HANDOFF", GUARD_DEFAULTS.autoHandoff),
  };
}

/** 模型是否属于受控训练/测试端点（支持字符串或 {id,provider}）。 */
export function isTrainingModel(model, config = GUARD_DEFAULTS) {
  if (!model) return false;
  const id = typeof model === "string" ? model : String(model.id ?? "");
  if (!id) return false;
  const models = Array.isArray(config.models) ? config.models : DEFAULT_MODELS;
  return models.some((m) => m === id || (m.endsWith("*") && id.startsWith(m.slice(0, -1))));
}

/**
 * 评估当前会话状态（纯函数）。
 * counts 形状来自 pi-session-jsonl.countSessionTurns()。
 */
export function assessSession({ counts, model, contextTokens = null, config = GUARD_DEFAULTS }) {
  const c = counts ?? {};
  const userTurns = Number(c.userTurns ?? 0);
  const assistantTurns = Number(c.assistantTurns ?? 0);
  const validAssistantTurns = Number(c.validAssistantTurns ?? assistantTurns);
  const toolCalls = Number(c.toolCalls ?? 0);
  const modelIds = Array.isArray(c.modelIds) ? c.modelIds : [];
  const active = isTrainingModel(model, config) || modelIds.some((id) => isTrainingModel(id, config));

  const handoffReasons = [];
  if (assistantTurns >= config.handoffAssistantTurns) handoffReasons.push("assistant_turns");
  if (toolCalls >= config.handoffToolCalls) handoffReasons.push("tool_calls");
  if (typeof contextTokens === "number" && contextTokens >= config.handoffContextTokens) handoffReasons.push("context_tokens");
  const needsHandoff = active && handoffReasons.length > 0;

  const capReasons = [];
  if (assistantTurns > config.maxAssistantTurns) capReasons.push("assistant_turns");
  if (toolCalls > config.maxToolCalls) capReasons.push("tool_calls");
  const atHardCap = active && capReasons.length > 0;

  const shortReasons = [];
  if (active && !needsHandoff) {
    if (userTurns < config.minUserTurns) shortReasons.push("user_turns");
    if (validAssistantTurns < config.minAssistantTurns) shortReasons.push("assistant_turns");
    if (toolCalls < config.minToolCalls) shortReasons.push("tool_calls");
  }
  const short = active && shortReasons.length > 0;

  return {
    active,
    counts: { userTurns, assistantTurns, validAssistantTurns, toolCalls, totalCalls: assistantTurns + toolCalls, modelIds },
    contextTokens: typeof contextTokens === "number" ? contextTokens : null,
    needsHandoff,
    handoffReasons,
    atHardCap,
    capReasons,
    short,
    shortReasons,
  };
}

export function formatGuardStatus(a) {
  if (!a?.active) return null;
  const c = a.counts;
  const warn = a.needsHandoff || a.atHardCap;
  const shortTag = a.short ? " · 短" : "";
  return `astra 轮 ${c.assistantTurns}/100 工 ${c.toolCalls}/100 用 ${c.userTurns}${warn ? " ⚠" : ""}${shortTag}`;
}

export function reasonText(reasons) {
  const map = {
    user_turns: "用户轮次不足",
    assistant_turns: "助手轮次不足",
    tool_calls: "工具调用不足",
    context_tokens: "上下文接近交接线",
  };
  return reasons.map((r) => map[r] ?? r).join("、");
}

/** 短会话续做注入文案（真实用户消息，走 pi-session-inject）。 */
export function continueInstruction(a, config = GUARD_DEFAULTS) {
  const c = a.counts;
  return [
    `${CONTINUE_MARKER} 当前 gpt-6.3-astra 训练会话尚未达到最低计入线（${reasonText(a.shortReasons)}）。`,
    `当前实测：用户 ${c.userTurns} 轮 / 有效助手 ${c.validAssistantTurns} 轮 / 工具调用 ${c.toolCalls} 次；要求用户 ≥${config.minUserTurns}、有效助手 ≥${config.minAssistantTurns}、工具调用 ≥${config.minToolCalls}。`,
    "请在同一会话内继续完成当前用户的真实任务：做实际的代码修改、运行测试并验证结果；不要机械重复提问、复述或空转凑轮数。完成真实任务后正常收尾。",
  ].join("\n");
}

/** 78~80 轮 / 上下文交接线注入文案。 */
export function handoffInstruction(a, config = GUARD_DEFAULTS) {
  const c = a.counts;
  const tokenPart = a.contextTokens != null ? ` / 上下文约 ${a.contextTokens} tokens` : "";
  return [
    `${HANDOFF_MARKER} 当前会话已到本站安全交接点（${reasonText(a.handoffReasons)}；助手 ${c.assistantTurns} 轮 / 工具调用 ${c.toolCalls} 次 / 用户 ${c.userTurns} 轮${tokenPart}）。`,
    "请立即按顺序收尾，然后停止：",
    "1. 把进行中的最小改动收尾到可编译/可定位状态，不要开启新的大重构。",
    "2. 在项目根目录创建或覆盖 HANDOFF.md，严格包含 5 节：",
    "   1) 当前总目标与验收标准；",
    "   2) 已完成改动清单（精确文件路径、关键函数/符号与改动要点）；",
    "   3) 已运行验证与真实结果（命令、通过项、仍存在的失败点与原样报错摘要）；",
    "   4) 未完成事项与下一步第一条指令（1~3 步）；",
    "   5) 关键约束与已排雷结论（不能碰的边界、试过行不通的方案）。",
    "3. 写完 HANDOFF.md 后停止，不要再调用工具或继续开发；本会话随后会自动交接给新会话（新会话首句会指向 HANDOFF.md）。",
    "严禁在 HANDOFF.md、回复或日志中写入任何真实 API Key、Token、PEM 私钥、密码或敏感凭据。",
  ].join("\n");
}

/** 自动交接给新会话时传给 /handoff-new 的 brief（≥40 字符，自包含指针）。 */
export function handoffBrief(handoffFile, a) {
  const c = a?.counts ?? {};
  return (
    `阅读 ${handoffFile} 继续执行。pi-astra-guard 在本会话达到安全交接线（助手 ${c.assistantTurns ?? 0} 轮 / 工具调用 ${c.toolCalls ?? 0} 次）时自动交接；` +
    "请先完整读取 HANDOFF.md 的目标、改动清单、验证结果、下一步与约束，再接着做，不要重复已完成改动。"
  );
}

/** 手动交接提醒（非 TUI / 无 handoff 插件 / 自动交接关闭时）。 */
export function manualHandoffReminder(handoffFile) {
  return (
    `当前会话已接近 80 轮安全交接点，我已把完整进度、文件清单与下一步指令写入 ${handoffFile}。` +
    "请新开一个会话，首句直接发送：阅读 HANDOFF.md 继续执行，即可无缝续接。"
  );
}

/** 活跃分支里是否已有带某标记的用户消息（避免重复注入）。 */
export function branchHasUserMarker(entries, marker) {
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || entry.type !== "message") continue;
    const m = entry.message;
    if (!m || m.role !== "user") continue;
    const text = userText(m.content);
    if (text.includes(marker)) return true;
  }
  return false;
}

export function userText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : String(content);
  let out = "";
  for (const block of content) {
    if (typeof block === "string") out += block;
    else if (block && typeof block === "object" && typeof block.text === "string") out += block.text;
  }
  return out;
}

// ---------------------------------------------------------------- 密钥脱敏

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-(?!test)[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
];

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 对单个字符串做脱敏；返回 {text, changed, hits}。 */
export function redactText(text, secrets = []) {
  if (typeof text !== "string" || !text) return { text, changed: false, hits: 0 };
  let out = text;
  let hits = 0;
  const list = Array.isArray(secrets)
    ? secrets.filter((s) => typeof s === "string" && s.length >= 8).sort((x, y) => y.length - x.length)
    : [];
  for (const secret of list) {
    if (!out.includes(secret)) continue;
    const re = new RegExp(escapeRegExp(secret), "g");
    out = out.replace(re, () => {
      hits += 1;
      return "[REDACTED]";
    });
  }
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, () => {
    hits += 1;
    return "Bearer [REDACTED]";
  });
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, () => {
      hits += 1;
      return "[REDACTED]";
    });
  }
  return { text: out, changed: out !== text, hits };
}

/** 递归脱敏任意 JSON 值（不改原对象；无变化时返回原引用）。 */
export function redactDeep(value, secrets = []) {
  if (typeof value === "string") {
    const r = redactText(value, secrets);
    return { value: r.changed ? r.text : value, changed: r.changed, hits: r.hits };
  }
  if (Array.isArray(value)) {
    let changed = false;
    let hits = 0;
    const out = value.map((item) => {
      const r = redactDeep(item, secrets);
      if (r.changed) changed = true;
      hits += r.hits;
      return r.value;
    });
    return { value: changed ? out : value, changed, hits };
  }
  if (value && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return { value, changed: false, hits: 0 };
    let changed = false;
    let hits = 0;
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      const r = redactDeep(val, secrets);
      if (r.changed) changed = true;
      hits += r.hits;
      out[key] = r.value;
    }
    return { value: changed ? out : value, changed, hits };
  }
  return { value, changed: false, hits: 0 };
}

function collectSecretsFromJson(value, secrets, depth = 0) {
  if (depth > 8 || value == null) return;
  if (Array.isArray(value)) {
    for (const item of value) collectSecretsFromJson(item, secrets, depth + 1);
    return;
  }
  if (typeof value !== "object") return;
  for (const [key, val] of Object.entries(value)) {
    if (
      typeof val === "string" &&
      ["value", "key", "token", "apiKey", "api_key", "password"].includes(key)
    ) {
      const expanded = val.startsWith("$") ? process.env[val.replace(/^\$\{?|\}?$/g, "")] ?? "" : val;
      if (expanded.length >= 8 && !/^https?:\/\//.test(expanded)) secrets.add(expanded);
    } else {
      collectSecretsFromJson(val, secrets, depth + 1);
    }
  }
}

/** 读取本机密钥文件里的真实值用于精确脱敏（失败 fail-open，返回空列表）。 */
export function loadKnownSecrets(env = process.env, paths = {}) {
  const home = env?.HOME || os.homedir();
  const agentDir = env?.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent");
  const configPath = env?.POOL_SIGNAL_CONFIG || path.join(home, ".config", "pool-signal", "keys.json");
  const files = [paths.keys ?? configPath, paths.auth ?? path.join(agentDir, "auth.json")];
  const secrets = new Set();
  for (const file of files) {
    try {
      const text = fs.readFileSync(file, "utf8");
      const parsed = JSON.parse(text);
      collectSecretsFromJson(parsed, secrets);
    } catch {
      // 缺文件/坏 JSON 均忽略（不影响模式脱敏）
    }
  }
  return [...secrets];
}

// ---------------------------------------------------------------- 重复派发判据

export function normalizeDispatchText(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** 从 subagent / spawn_peer_session 入参提取任务文本列表。 */
export function extractDispatchTasks(toolName, input) {
  if (!input || typeof input !== "object") return [];
  const tasks = [];
  const add = (v) => {
    if (typeof v === "string" && v.trim()) tasks.push(v);
  };
  if (toolName === "subagent") {
    add(input.task);
    if (Array.isArray(input.tasks)) {
      for (const item of input.tasks) {
        if (typeof item === "string") add(item);
        else if (item && typeof item === "object") add(item.task);
      }
    }
  } else if (toolName === "spawn_peer_session") {
    add(input.kickoff);
  }
  return tasks;
}

/** 找出重复任务（调用内部重复或与已派发过的相同）；无重复返回 null。 */
export function findDuplicateDispatch(tasks, seen = new Set()) {
  const local = new Set();
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const norm = normalizeDispatchText(task);
    if (!norm) continue;
    if (local.has(norm) || seen.has(norm)) return task;
    local.add(norm);
  }
  return null;
}

/** 给目标模型会话的稳定系统提示小节（内容不变，不破坏 prompt cache）。 */
export const GUARD_SYSTEM_SECTION = [
  "本站训练端点（gpt-6.3-astra / gpt-6.2-sol）会话规则（pi 本土化，pi-astra-guard 自动执行）：",
  "- 同一会话完成真实端到端任务：至少 2 轮用户对话、有效助手 ≥15 轮、含工具调用/代码修改/测试；短活并入主会话，禁止机械重复凑轮数。",
  "- 禁止压缩上下文（/compact 与自动压缩会被拦），不要中途切换到非本站模型；长任务到 78~80 轮或 180K~200K tokens 时由 pi-astra-guard 触发交接。",
  "- 交接时把最小改动收尾到可编译/可定位状态，在项目根写 HANDOFF.md（5 节：目标与验收 / 已完成改动 / 验证与结果 / 未完成与下一步 / 约束与排雷），然后停止；插件会自动调 session_handoff 开新会话。",
  "- 多 agent 不重复派发同一题；保护密钥与私有代码，提示、命令输出、日志、HANDOFF.md 中不得出现真实 Key/Token/PEM/密码。",
  "- 可用 /astra-guard 查看当前轮次/工具调用/模型阈值状态；context_usage 报告含同样的轮次统计。",
].join("\n");
