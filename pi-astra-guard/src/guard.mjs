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

export const HANDOFF_TYPE = "pi-astra-guard:handoff";
export const CONTINUE_TYPE = "pi-astra-guard:continue";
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
  return Number.isInteger(n) && (n > 0 || (key === "PI_ASTRA_GUARD_MAX_CONTINUE" && n === 0)) ? n : fallback;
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
  const qualified = typeof model === "object" && model.provider ? model.provider + "/" + id : "";
  return models.some((m) => {
    const candidate = m.includes("/") && qualified ? qualified : id;
    return m === candidate || (m.endsWith("*") && candidate.startsWith(m.slice(0, -1)));
  });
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
  // 预警配置过晚时也要给最后一次阶段报告留出空间。
  if (assistantTurns + 1 >= config.maxAssistantTurns && !handoffReasons.includes("assistant_turns")) handoffReasons.push("assistant_turns");
  if (toolCalls + 1 >= config.maxToolCalls && !handoffReasons.includes("tool_calls")) handoffReasons.push("tool_calls");
  const needsHandoff = active && handoffReasons.length > 0;

  const capReasons = [];
  if (assistantTurns >= config.maxAssistantTurns) capReasons.push("assistant_turns");
  if (toolCalls >= config.maxToolCalls) capReasons.push("tool_calls");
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
    contextTokens: Number.isFinite(contextTokens) && contextTokens >= 0 ? contextTokens : null,
    needsHandoff,
    handoffReasons,
    atHardCap,
    capReasons,
    short,
    shortReasons,
  };
}

export function formatGuardStatus(a, config = GUARD_DEFAULTS) {
  if (!a?.active) return null;
  const c = a.counts;
  const warn = a.needsHandoff || a.atHardCap;
  const shortTag = a.short ? " · 短" : "";
  const maxRounds = config.maxAssistantTurns ?? GUARD_DEFAULTS.maxAssistantTurns;
  const maxTools = config.maxToolCalls ?? GUARD_DEFAULTS.maxToolCalls;
  return `astra 轮 ${c.assistantTurns}/${maxRounds} 工 ${c.toolCalls}/${maxTools} 用 ${c.userTurns}${warn ? " ⚠" : ""}${shortTag}`;
}

const labels = { assistant_turns: "助手轮次到线", tool_calls: "工具调用到线", context_tokens: "上下文接近交接线" };

/** 扩展提醒不是新的用户授权；特别是只缺用户发言时不能靠自动续做弥补。 */
export function continueInstruction(a, config = GUARD_DEFAULTS) {
  const c = a.counts;
  return [
    `${CONTINUE_MARKER} 本地统计：有效助手 ${c.validAssistantTurns}/${config.minAssistantTurns} 轮，工具调用 ${c.toolCalls}/${config.minToolCalls} 次。此为插件提醒，不是用户发言。`,
    "只在原任务仍有未完成的改动、测试或验证时继续；遵守原有只读和权限边界。若已完成、被阻塞或需要用户决策，直接报告并停止。不要机械重复提问、复述或空转凑轮数。",
  ].join("\n");
}

/** 交接只选一种路径。主会话由 pi-agent-handoff 归档并派发，子代理只能回报。 */
export function handoffInstruction(a, route = "tool") {
  const c = a.counts;
  const tokenPart = a.contextTokens != null ? ` / 上下文约 ${a.contextTokens} tokens` : "";
  const header = `${HANDOFF_MARKER} 已到安全交接点（${a.handoffReasons.map((r) => labels[r]).join("、")}；助手 ${c.assistantTurns} 轮 / 工具调用 ${c.toolCalls} 次 / user 消息 ${c.userTurns} 条${tokenPart}）。`;
  if (route === "report") {
    return [header, "只向派发方报告已完成改动、实际验证证据、缺口与副作用，按原输出约定收尾。不要换会话、写共享交接文件或继续派发；不得泄露凭据。"].join("\n");
  }
  const tool = route === "tool";
  return [
    header,
    "若工作已完成、需人工决定或没有授权，直接回报并停止，不要交接。仅在仍有已授权的后续任务时按以下步骤办理：",
    tool
      ? "单独调用 pi-agent-handoff 的 session_handoff({goal, brief, acceptance}) 工具，不要只回复文字、手写交接文件或与别的工具并行。goal 写一句话目标，acceptance 给出可执行命令和期望结果。brief 自包含（40 字符至 32 KiB），包含以下五节："
      : "自动交接关闭、预算不足或工具不可用。直接回复以下五节完整内容并停止；不要另写 HANDOFF.md。",
    "1. 当前总目标与验收标准。",
    "2. 已完成改动清单（绝对路径、关键符号与改动要点）。",
    "3. 已运行验证与真实结果（命令、通过项、失败摘要）。",
    "4. 未完成事项与下一步第一条指令（1~3 步）。",
    "5. 关键约束与已排雷结论。",
    ...(tool ? ["提交成功即停止，不能据此认定已换手。若被拒绝或失败，提示核查交接记录，不复述原错误或强行重试。"] : []),
    "交接内容、回复和日志严禁包含真实凭据、密钥或私有代码。",
  ].join("\n");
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

// 对象键也属于待发送内容；准入判定和副本隔离共享同一遍遍历。
const namedField = /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|authorization|token|secret|private[_-]?key)$/i;
const assignment = /((?:^|[\s"'{,])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|authorization|token|secret|private[_-]?key)["']?\s*[:=]\s*["']?)([^\s"'\],};]+)/gi;
const isolated = "[REDACTED]";
function confidence(raw) {
  const text = raw.trim();
  if (!text || /^(?:\[REDACTED|\*+|\$|<|\{|\[|null$|true$|false$|string$|undefined$)/i.test(text)) return 0;
  if (text.length >= 12 && !/\s/.test(text) && /[a-z]/i.test(text) && /[\d._+/=-]/.test(text)) return 2;
  return text.length >= 6 && !/\s/.test(text) ? 1 : 0;
}

function mediaKind(node, content) {
  if (typeof node.type !== "string") return;
  // 只认结构化内容块；不能把工具 schema、普通文字或附件描述当作附件。
  if (!content && !["data", "image_url", "file_data", "file_id", "input_audio", "source", "url", "file", "image", "audio", "mimeType"].some(k => Object.hasOwn(node, k))) return;
  switch (node.type) {
    case "image": case "input_image": case "image_url": case "output_image": return "image";
    case "audio": case "input_audio": case "output_audio": return "audio";
    case "file": case "input_file": case "document": return "file";
    case "video": case "input_video": case "video_url": return "video";
  }
}

/** 仅在内存构建副本。tool 模式隔离不兼容媒体；请求中不删除媒体后代发。 */
export function inspectContent(value, { secrets = [], modalities = ["text"], tool = false, credentials = true } = {}) {
  const counts = { exact: 0, structure: 0, candidate: 0, media: 0, unchecked: 0 };
  const known = credentials ? secrets.filter(s => typeof s === "string" && s.length >= 8 && s !== isolated) : [];
  const ancestors = new Set();
  function clean(text, field = "") {
    if (!credentials) return text;
    const exact = known.some(s => text.includes(s));
    const r = redactText(text, known);
    if (r.changed) counts[exact ? "exact" : "structure"] += r.hits;
    function check(raw) {
      const level = confidence(raw);
      if (level === 2) { counts.structure++; return isolated; }
      if (level === 1) counts.candidate++;
      return raw;
    }
    if (namedField.test(field)) return check(r.text);
    return r.text.replace(assignment, (_, prefix, raw) => prefix + check(raw));
  }
  function visit(node, field, depth) {
    if (typeof node === "string") return clean(node, field);
    if (node === null || typeof node !== "object") return node;
    if (ancestors.has(node) || depth > 128) { counts.unchecked++; return isolated; }
    const array = Array.isArray(node);
    if (!array) {
      const kind = mediaKind(node, field === "content" || field === "input" || field === "images");
      if (kind && !modalities.includes(kind)) {
        counts.media++;
        if (tool) return { type: "text", text: "[pi-astra-guard：已隔离不兼容媒体，未做视觉或附件分析。]" };
      }
    }
    ancestors.add(node);
    const copy = array ? [] : {};
    let changed = false;
    for (const [key, val] of Object.entries(node)) {
      let name = array ? key : clean(key);
      if (name !== key) while (Object.hasOwn(node, name) || Object.hasOwn(copy, name)) name += "_";
      const next = visit(val, array ? field : key, depth + 1);
      changed ||= name !== key || next !== val;
      Object.defineProperty(copy, name, { value: next, enumerable: true, writable: true, configurable: true });
    }
    ancestors.delete(node);
    return changed ? copy : node;
  }
  let copy;
  try { copy = visit(value, "", 0); }
  catch { counts.unchecked++; copy = undefined; }
  const category = counts.exact || counts.structure || counts.unchecked ? "credential_risk" : counts.media ? "unsupported_modality" : null;
  const action = category ? (tool ? "isolate" : "stop") : counts.candidate ? "review" : "allow";
  return { value: copy, changed: copy !== value, decision: { action, category, counts } };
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

/** 每条路径的提示在同一工具配置下保持稳定，不拼计数。 */
export function guardSystemSection(route, config = GUARD_DEFAULTS, meter = true) {
  const child = route === "report";
  return [
    "本站训练端点会话规则（pi-astra-guard）：",
    "- 只完成当前授权的真实任务。插件提醒、派单和 fork 历史不代表用户新发言；禁止凑轮数。完成后直接停止。",
    `- 不压缩、不切换到非本站模型。助手 ${config.handoffAssistantTurns} 轮、工具 ${config.handoffToolCalls} 次或上下文 ${config.handoffContextTokens} tokens 任一到线即收尾。`,
    child
      ? "- 受派任务只在授权范围内工作，遵守只读/输出约定；到线立即回报已完成、证据、缺口与副作用。不要换会话、写共享交接文件或自行派发。"
      : route === "tool"
        ? "- 到线收尾后仅在仍有授权工作、未完成且有预算时单独调用 session_handoff({goal, brief, acceptance})；brief 包含目标、改动路径、真实验证、下一步和约束，交接插件负责归档和启动新会话。"
        : "- 到线时直接回复五节内容并停止，不另写 HANDOFF.md。",
    "- 不重复派发。子任务未确认守卫回执及实际命中时明确预算与检查点；在途等待，完成验收，失败先核查，已交接不重复派发。保护密钥与私有代码。",
    ...(meter ? ["- context_usage 可查看本会话上下文与轮次；本地读数不代表上游判定。"] : []),
  ].join("\n");
}
