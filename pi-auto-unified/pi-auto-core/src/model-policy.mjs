/** Pure session limits and request inspection. No host, file access or model-specific defaults. */
import { MAX_TIMEOUT_MS } from "./duration.mjs";
import { maskTextBlocks, maskUserinfo } from "./url-userinfo.mjs";

const flags = ["enabled", "blockCompaction", "blockModelSwitch", "redactSecrets", "blockDuplicateDispatch", "autoHandoff"];
const limits = ["minUserTurns", "minAssistantTurns", "minToolCalls", "handoffAssistantTurns",
  "handoffContextTokens", "maxAssistantTurns", "maxAutoContinue"];
// Tool budgets are independent opt-ins, not a proxy for upstream turns.
const optionalLimits = ["handoffToolCalls", "maxToolCalls"];
const texts = ["steerOnUserInput"];
const fields = new Set(["schemaVersion", "label", "models", "guidelines", ...flags, ...limits, ...optionalLimits,
  ...texts, "profiles"]);
// A profile changes notifications and budgets, never the installation-wide safety switches.
const profileFields = new Set(["id", "label", "models", "guidelines", "enabled", "autoHandoff", ...limits,
  ...optionalLimits, ...texts, "idleNudge", "errorNudge"]);
const validName = value => typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,31}$/i.test(value);
const validLimit = (key, n) => Number.isSafeInteger(n) && n >= (key === "maxAutoContinue" ? 0 : 1);
const validDelay = n => Number.isSafeInteger(n) && n >= 0 && n <= MAX_TIMEOUT_MS;

function validNudge(value, idle) {
  const keys = idle ? ["initialDelayMs", "backoffMs", "maxPerSession", "maxPerDay"] : ["delayMs", "maxAttempts", "attemptBudget"];
  if (!value || typeof value.enabled !== "boolean" || typeof value.text !== "string" || !value.text.trim() || value.text.length > 2000 ||
      Object.keys(value).some(k => k !== "enabled" && k !== "text" && !keys.includes(k))) return false;
  if (idle) return validDelay(value.initialDelayMs) && Array.isArray(value.backoffMs) && value.backoffMs.length > 0 &&
    value.backoffMs.every(validDelay) && Number.isSafeInteger(value.maxPerSession) && value.maxPerSession > 0 &&
    Number.isSafeInteger(value.maxPerDay) && value.maxPerDay > 0;
  return validDelay(value.delayMs) && Number.isSafeInteger(value.maxAttempts) && value.maxAttempts >= 0 &&
    Number.isSafeInteger(value.attemptBudget) && value.attemptBudget >= 0;
}

function validProfiles(profiles) {
  if (profiles === undefined) return true;
  if (!Array.isArray(profiles)) return false;
  const ids = new Set(), targets = new Set();
  return profiles.every(p => {
    if (!p || Object.keys(p).some(k => !profileFields.has(k)) || !validName(p.id) || ids.has(p.id) || !validName(p.label) ||
        !Array.isArray(p.models) || !p.models.length) return false;
    ids.add(p.id);
    for (const model of p.models) {
      if (typeof model !== "string" || !/^[^\s,*/]+(?:\/[^\s,*/]+)+$/.test(model) || targets.has(model)) return false;
      targets.add(model);
    }
    return ["enabled", "autoHandoff"].every(k => p[k] === undefined || typeof p[k] === "boolean") &&
      [...limits, ...optionalLimits].every(k => p[k] === undefined || validLimit(k, p[k])) &&
      (p.guidelines === undefined || (Array.isArray(p.guidelines) && p.guidelines.every(line => typeof line === "string"))) &&
      (p.steerOnUserInput === undefined || (typeof p.steerOnUserInput === "string" && p.steerOnUserInput.length <= 2000)) &&
      (p.idleNudge === undefined || validNudge(p.idleNudge, true)) &&
      (p.errorNudge === undefined || validNudge(p.errorNudge, false));
  });
}

/** Validate the entire resolved resource. Never echo untrusted keys, values or file contents. */
export function parseModelPolicy(value) {
  if (!value || value.schemaVersion !== 1 || Object.keys(value).some(key => !fields.has(key)) ||
      !validName(value.label) ||
      !Array.isArray(value.guidelines) || !value.guidelines.every(line => typeof line === "string") ||
      !Array.isArray(value.models) || !value.models.length ||
      !value.models.every(m => typeof m === "string" && m.length && /^[^\s*,]*\*?$/.test(m) && m.split("/").every(Boolean)) ||
      !flags.every(key => typeof value[key] === "boolean") ||
      !texts.every(key => typeof value[key] === "string" && value[key].length <= 2000) ||
      !optionalLimits.every(key => !Object.hasOwn(value, key) || (Number.isSafeInteger(value[key]) && value[key] > 0)) ||
      !limits.every(key => validLimit(key, value[key])) ||
      !validProfiles(value.profiles)) {
    throw new TypeError("Invalid model policy v1");
  }
  return structuredClone(value);
}

function qualifiedId(model) {
  if (typeof model === "string") return model;
  return model?.provider && model.id ? model.provider + "/" + model.id : "";
}

/** Profiles are opt-in by exact provider/id only; never infer a provider from a bare id. */
export function modelProfile(model, config) {
  if (!config.enabled || !model || !config.profiles?.length) return null;
  const target = qualifiedId(model);
  return config.profiles.find(p => p.enabled !== false && p.models.includes(target)) ?? null;
}

/** Resolve once for the current target, without modifying the installation's base policy. */
export function resolveModelPolicy(model, config) {
  const profile = modelProfile(model, config);
  if (!profile) return config;
  const { id, ...patch } = profile;
  const { profiles, ...base } = config;
  return { ...base, ...patch, profileId: id };
}

/** Base rules retain their bare-id and trailing-wildcard semantics. */
export function matchesModel(model, config) {
  if (!config.enabled || !model) return false;
  const id = typeof model === "string" ? model : String(model.id ?? "");
  if (!id) return false;
  const qualified = qualifiedId(model);
  return config.models.some(rule => {
    const candidate = rule.includes("/") ? qualified || id : id;
    return rule === candidate || (rule.endsWith("*") && candidate.startsWith(rule.slice(0, -1)));
  }) || !!modelProfile(model, config);
}

/**
 * 评估当前会话状态（纯函数）。
 * counts 形状来自 pi-session-jsonl.countSessionTurns()。
 */
export function assessSession({ counts, model, contextTokens = null, config }) {
  const effective = resolveModelPolicy(model, config);
  const c = counts ?? {};
  const userTurns = Number(c.userTurns ?? 0);
  const assistantTurns = Number(c.assistantTurns ?? 0);
  const validAssistantTurns = Number(c.validAssistantTurns ?? assistantTurns);
  const toolCalls = Number(c.toolCalls ?? 0);
  const modelIds = Array.isArray(c.modelIds) ? c.modelIds : [];
  const active = matchesModel(model, config) || modelIds.some((id) => matchesModel(id, config));

  const handoffReasons = [];
  if (assistantTurns >= effective.handoffAssistantTurns) handoffReasons.push("assistant_turns");
  if (effective.handoffToolCalls !== undefined && toolCalls >= effective.handoffToolCalls) handoffReasons.push("tool_calls");
  if (typeof contextTokens === "number" && contextTokens >= effective.handoffContextTokens) handoffReasons.push("context_tokens");
  // 预警配置过晚时也要给最后一次阶段报告留出空间。
  if (assistantTurns + 1 >= effective.maxAssistantTurns && !handoffReasons.includes("assistant_turns")) handoffReasons.push("assistant_turns");
  if (effective.maxToolCalls !== undefined && toolCalls + 1 >= effective.maxToolCalls && !handoffReasons.includes("tool_calls")) handoffReasons.push("tool_calls");
  const needsHandoff = active && handoffReasons.length > 0;

  const capReasons = [];
  if (assistantTurns >= effective.maxAssistantTurns) capReasons.push("assistant_turns");
  if (effective.maxToolCalls !== undefined && toolCalls >= effective.maxToolCalls) capReasons.push("tool_calls");
  const atHardCap = active && capReasons.length > 0;

  const shortReasons = [];
  if (active && !needsHandoff) {
    if (userTurns < effective.minUserTurns) shortReasons.push("user_turns");
    if (validAssistantTurns < effective.minAssistantTurns) shortReasons.push("assistant_turns");
    if (toolCalls < effective.minToolCalls) shortReasons.push("tool_calls");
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
  // 连字符缩写/slug（如 no-network-test-fixture）不算高置信结构；仍需数字或 . _ + / = 等符号。
  if (text.length >= 12 && !/\s/.test(text) && /[a-z]/i.test(text) && /[\d._+/=]/.test(text)) return 2;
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

// An untrusted result can be a sparse array or a small DAG that would take
// exponential work to expand. Budget visits, not string length or URL length.
const maxOutputNodes = 250_000;

/** 仅在内存构建副本。tool 模式隔离不兼容媒体；请求中不删除媒体后代发。
 * URL-only: { tool: true, urlUserinfo: true, credentials: false, modalities: null }. */
export function inspectContent(value, { secrets = [], modalities = ["text"], tool = false, credentials = true, urlUserinfo = tool && credentials } = {}) {
  const counts = { exact: 0, structure: 0, candidate: 0, media: 0, unchecked: 0, urlUserinfo: 0 };
  const known = credentials ? secrets.filter(s => typeof s === "string" && s.length >= 8 && s !== isolated) : [];
  const ancestors = new Set();
  let remaining = maxOutputNodes;
  function clean(text, field = "", masked) {
    if (urlUserinfo) text = masked ?? maskUserinfo([text], counts)[0];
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
    return r.text.replace(assignment, (_, prefix, raw) => {
      // 仅文本赋值中的裸环境变量引用；引号内的字面量和结构化字段仍按原规则检查。
      // 已知值和明确凭据格式已由 redactText 优先处理。
      if (!/["']$/.test(prefix) && /^(?:process\.)?env\.[A-Z_][A-Z0-9_]*$/.test(raw)) {
        counts.candidate++;
        return prefix + raw;
      }
      return prefix + check(raw);
    });
  }
  function visit(node, field, depth, blockText) {
    if (urlUserinfo && --remaining < 0) throw new RangeError();
    if (typeof node === "string") return clean(node, field);
    if (urlUserinfo && ["function", "symbol", "bigint"].includes(typeof node)) throw new TypeError();
    if (node === null || typeof node !== "object") return node;
    if (ancestors.has(node) || depth > 128) { counts.unchecked++; return isolated; }
    const array = Array.isArray(node);
    // Reject dynamic serialization: the value checked here must be the one
    // subsequently returned to the host, not a second getter/toJSON result.
    if (urlUserinfo) {
      if (array && node.length > remaining) throw new RangeError();
      if (typeof node.toJSON === "function" || (!array && ![Object.prototype, null].includes(Object.getPrototypeOf(node)))) throw new TypeError();
    }
    if (!array && modalities) {
      const kind = mediaKind(node, field === "content" || field === "input" || field === "images");
      if (kind && !modalities.includes(kind)) {
        counts.media++;
        if (tool) return { type: "text", text: "[已隔离不兼容媒体，未做视觉或附件分析。]" };
      }
    }
    ancestors.add(node);
    const runs = array && urlUserinfo && node.length > 1 ? maskTextBlocks(node, counts) : undefined;
    const copy = array ? [] : {};
    let changed = false, collision = 0;
    for (const key of Object.keys(node)) {
      if (urlUserinfo && !Object.hasOwn(Object.getOwnPropertyDescriptor(node, key), "value")) throw new TypeError();
      const val = node[key];
      const base = array ? key : clean(key);
      let name = base;
      if (name !== key) while (Object.hasOwn(node, name) || Object.hasOwn(copy, name)) name = `${base}_${++collision}`;
      const next = key === "text" && blockText !== undefined ? clean(val, key, blockText)
        : visit(val, array ? field : key, depth + 1, runs?.get(key));
      changed ||= name !== key || next !== val;
      Object.defineProperty(copy, name, { value: next, enumerable: true, writable: true, configurable: true });
    }
    ancestors.delete(node);
    return changed ? copy : node;
  }
  let copy;
  try { copy = visit(value, "", 0); }
  catch { counts.unchecked++; copy = undefined; }
  counts.structure += counts.urlUserinfo;
  const category = counts.exact || counts.structure || counts.unchecked ? "credential_risk" : counts.media ? "unsupported_modality" : null;
  const action = category ? (tool ? "isolate" : "stop") : counts.candidate ? "review" : "allow";
  return { value: copy, changed: copy !== value, decision: { action, category, counts } };
}

// ---------------------------------------------------------------- 重复派发判据

export function normalizeDispatchText(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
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
