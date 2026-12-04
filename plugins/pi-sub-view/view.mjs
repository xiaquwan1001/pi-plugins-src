#!/usr/bin/env node
// pi-sub-view — 只读实时渲染 pi-subagents 子代理会话（session.jsonl），不起 pi 进程。
//
// 为什么不用 `pi --session <child>`：运行中的子会话文件正被 runner 进程 append 写入，
// 另开一个 pi 打开同一会话会撞 canonical-session 写者/lease；而 pi 写会话是
// `appendFileSync`（O_APPEND，一次一条 entry），**只读跟随**不存在冲突。
//
// 用法：
//   pi-sub-view                     # 最近一个子代理会话
//   pi-sub-view <runId前缀|路径>     # 按路径子串/runId 匹配
//   pi-sub-view --list [N]          # 只列最近 N 个（默认 10）
//   pi-sub-view --file <path>       # 直接指定 session.jsonl
//   --once            渲染当前内容后退出（不跟随）
//   --full            不截断工具输出/思考
//   --lines N         每条工具输出保留行数（默认 12）
//   --system          也打印 system 消息（默认跳过）
//   --search <pat> [-i]  高亮命中行（--no-color 时用 '>> ' 前缀）；--once 末尾报 matches: N lines
//   --header          粘性头栏（runId/agent/model/轮数/工具数/tokens/cost/状态），n/p 切换后重印
//   --no-color / --no-title
//
// 键：Ctrl-C 退出（纯输出流，滚动交给终端本身，鼠标滚轮/回滚可用）。

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";

import { SESSIONS_ROOT, listChildSessions, runIdOf, childMeta, siblingsOf } from "./lib/sessions.mjs";
import { listAsyncRuns, resolveAsyncRun } from "./lib/runs.mjs";
import { sendSteer, waitReceipts, readReceipt, DEFAULT_SOURCE } from "./lib/steer.mjs";

// ── 参数 ────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const opts = {
    once: false, full: false, lines: 12, system: false, color: true, title: true,
    list: 0, finished: false, roster: false, json: false,
    file: undefined, target: undefined, run: undefined, dir: undefined,
    send: undefined, mode: undefined, index: undefined, source: undefined, receipts: 0,
    keys: undefined, help: false, search: undefined, ignoreCase: false, header: false,
    noDiff: false, searchRe: undefined,
  };
  const num = (v, name) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${name} needs a non-negative integer`);
    return n;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    switch (a) {
      case "--once": opts.once = true; break;
      case "--full": opts.full = true; break;
      case "--system": opts.system = true; break;
      case "--no-color": opts.color = false; break;
      case "--no-diff": opts.noDiff = true; break;
      case "--no-title": opts.title = false; break;
      case "--no-keys": opts.keys = false; break;
      case "--keys": opts.keys = true; break;
      case "--json": opts.json = true; break;
      case "--header": opts.header = true; break;
      case "-i": case "--ignore-case": opts.ignoreCase = true; break;
      case "--search": {
        const v = argv[++i];
        if (v === undefined) throw new Error("--search needs a pattern");
        opts.search = v;
        break;
      }
      case "--file": opts.file = argv[++i]; break;
      case "--lines": opts.lines = num(argv[++i], "--lines"); break;
      case "--run": opts.run = argv[++i]; break;
      case "--dir": opts.dir = argv[++i]; break;
      case "--send": opts.send = argv[++i]; break;
      case "--mode": opts.mode = argv[++i]; break;
      case "--source": opts.source = argv[++i]; break;
      case "--index": opts.index = num(argv[++i], "--index"); break;
      case "--receipts": {
        const next = argv[i + 1];
        opts.receipts = next && /^\d+$/.test(next) ? num(argv[++i], "--receipts") : 60;
        break;
      }
      case "--roster": opts.roster = true; break;
      case "--list": {
        const next = argv[i + 1];
        opts.list = next && /^\d+$/.test(next) ? num(argv[++i], "--list") : 10;
        break;
      }
      case "--finished": case "--list-finished": {
        opts.finished = true;
        const next = argv[i + 1];
        if (next && /^\d+$/.test(next)) opts.list = num(argv[++i], "--list-finished");
        else if (!opts.list) opts.list = 20;
        break;
      }
      case "-h": case "--help": opts.help = true; break;
      default:
        if (a.startsWith("-")) throw new Error(`unknown option '${a}'`);
        opts.target = a;
    }
  }
  if (!opts.color && process.stdout.isTTY === false) opts.color = false;
  if (!process.stdout.isTTY) { opts.color = false; opts.title = false; }
  if (process.env.NO_COLOR) opts.color = false;
  if (!Number.isInteger(opts.lines) || opts.lines < 1) opts.lines = 12;
  return opts;
}

const HELP = `pi-sub-view — 只读实时渲染子代理会话（session.jsonl）

看：
  pi-sub-view [<runId前缀|路径子串>]      最近/匹配的会话，实时跟随
  pi-sub-view --list [N]                 最近 N 个子会话（--finished 只看已结束）
  pi-sub-view --roster                   当前 target 的同父会话 roster（键 n/p 切换用）
  pi-sub-view --file <session.jsonl>     直接指定
  --once / --full / --lines N / --system / --no-color / --no-title / --json
  --search <pat> [-i]                    命中行整行高亮；--once 末尾报 matches: N lines
  --header                               粘性头栏（runId · agent · model · 轮数/工具 · tok · cost · 状态）
  --keys / --no-keys                     键控切换（默认：stdin 是 TTY 时开）

说（复用 pi-subagents 的 steer 文件通道，source=pi-sub-view）：
  pi-sub-view --send "改做 X" --run <id|前缀> [--mode steer|follow_up|auto] [--index N]
  pi-sub-view --send "..." --file <child session.jsonl>     自动对上 async run
  --receipts [秒]                        等待并打印 steering 回执（status.json 账本）
  面板内按 s 也可以发（Enter 发送 / 空行取消）

  只读跟随：不写会话文件、不占 lease；运行中的子代理也能看。
  例外：--send 只写 <asyncDir>/control/steer-requests/（pi-subagents 的控制通道，不是会话）。`;

// ── 颜色 ────────────────────────────────────────────────────────────────────
function makePaint(enabled) {
  const wrap = (code) => (s) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  return {
    dim: wrap("2"), bold: wrap("1"), red: wrap("31"), green: wrap("32"), yellow: wrap("33"),
    blue: wrap("34"), magenta: wrap("35"), cyan: wrap("36"), grey: wrap("90"),
  };
}

// ── 目标解析 ────────────────────────────────────────────────────────────────
function pickTarget(opts) {
  if (opts.file) {
    const abs = path.resolve(opts.file);
    if (!fs.existsSync(abs)) throw new Error(`no such file: ${abs}`);
    return abs;
  }
  const all = listChildSessions();
  if (all.length === 0) throw new Error(`no child sessions under ${SESSIONS_ROOT}`);
  if (!opts.target) return all[0].file;
  const want = opts.target;
  const hits = all.filter((s) => s.file.includes(want) || s.runId.startsWith(want) || s.runId.includes(want));
  if (hits.length === 0) throw new Error(`no session matching '${want}'`);
  if (hits.length > 1) {
    const same = hits.filter((h) => h.runId === want);
    if (same.length === 1) return same[0].file;
    const msg = hits.slice(0, 10).map((h) => `  ${new Date(h.mtime).toISOString().slice(5, 16).replace("T", " ")}  ${h.runId}  ${h.file}`).join("\n");
    throw new Error(`ambiguous '${want}' (${hits.length} hits):\n${msg}`);
  }
  return hits[0].file;
}

// ── 文本工具 ────────────────────────────────────────────────────────────────
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, "");

function oneLine(text, max = 160) {
  const flat = String(text).replace(/\r/g, "").replace(/\n/g, " ⏎ ").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function clipLines(text, maxLines) {
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length <= maxLines) return { lines, omitted: 0 };
  return { lines: lines.slice(0, maxLines), omitted: lines.length - maxLines };
}

// edit 类工具调用的 (oldText, newText) 对（edit 单个 / multi_edit 的 edits[]）。
function editPairs(args) {
  if (!args || typeof args !== "object") return [];
  const pairs = [];
  if (typeof args.oldText === "string" && typeof args.newText === "string") pairs.push([args.oldText, args.newText]);
  if (Array.isArray(args.edits)) {
    for (const e of args.edits) {
      if (e && typeof e.oldText === "string" && typeof e.newText === "string") pairs.push([e.oldText, e.newText]);
    }
  }
  return pairs;
}

// 行级 LCS（Myers 的等价 DP 形式）：返回 [{t:" "|"-"|"+", s}]。
// 超大编辑块（>1e6 格）不做逐行对齐，整块替换，避免可观的临时内存。
function diffLines(oldText, newText) {
  const a = String(oldText).replace(/\r\n?/g, "\n").split("\n");
  const b = String(newText).replace(/\r\n?/g, "\n").split("\n");
  const n = a.length;
  const m = b.length;
  const rows = [];
  if ((n + 1) * (m + 1) > 1_000_000) {
    for (const s of a) rows.push({ t: "-", s });
    for (const s of b) rows.push({ t: "+", s });
    return rows;
  }
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * w + j] = a[i] === b[j]
        ? dp[(i + 1) * w + j + 1] + 1
        : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { rows.push({ t: " ", s: a[i] }); i += 1; j += 1; }
    else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { rows.push({ t: "-", s: a[i] }); i += 1; }
    else { rows.push({ t: "+", s: b[j] }); j += 1; }
  }
  while (i < n) { rows.push({ t: "-", s: a[i] }); i += 1; }
  while (j < m) { rows.push({ t: "+", s: b[j] }); j += 1; }
  return rows;
}

// 保留变更行 ±2 行上下文，中间被跳过的上下文压成一条省略行。
function diffWithContext(rows, context = 2) {
  const keep = new Array(rows.length).fill(false);
  rows.forEach((r, idx) => {
    if (r.t === " ") return;
    const lo = Math.max(0, idx - context);
    const hi = Math.min(rows.length - 1, idx + context);
    for (let k = lo; k <= hi; k += 1) keep[k] = true;
  });
  const out = [];
  let skipped = 0;
  for (let idx = 0; idx < rows.length; idx += 1) {
    if (keep[idx]) {
      if (skipped > 0) { out.push({ t: "⋯", s: `${skipped} lines` }); skipped = 0; }
      out.push(rows[idx]);
    } else {
      skipped += 1;
    }
  }
  if (skipped > 0) out.push({ t: "⋯", s: `${skipped} lines` });
  return out;
}

function fmtTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m${String(s).padStart(2, "0")}s`;
}

function fmtAge(ms) {
  if (!Number.isFinite(ms)) return "?";
  if (ms < 2000) return "just now";
  return `${fmtDuration(ms)} ago`;
}

function summarizeArgs(name, args) {
  if (args === undefined || args === null) return "";
  if (typeof args !== "object") return oneLine(args, 140);
  for (const key of ["command", "file_path", "path", "pattern", "query", "url", "prompt", "task", "description", "agent"]) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) return oneLine(v, 140);
  }
  try { return oneLine(JSON.stringify(args), 140); } catch { return ""; }
}

// ── 渲染 ────────────────────────────────────────────────────────────────────
function createRenderer(paint, opts) {
  const state = { assistantTurns: 0, toolCalls: 0, toolResults: 0, totalTokens: 0, totalCost: 0, entries: 0, searchHits: 0, lastEntryAt: 0, startedAt: Date.now(), firstTimestamp: undefined };
  let lastModel;
  // --search：命中行整行高亮；--no-color 退化为 " >> " 前缀（可观测且可 grep）。
  // 已有 ANSI 重置会清除底色，所以在每个重置后重贴背景色。
  const markHit = (s) => {
    if (!opts.searchRe) return s;
    if (!opts.searchRe.test(stripAnsi(s))) return s;
    state.searchHits += 1;
    if (!opts.color) return `>> ${s}`;
    return `\x1b[43m${String(s).replace(/\x1b\[0m/g, "\x1b[0m\x1b[43m")}\x1b[0m`;
  };
  const line = (s) => process.stdout.write(`${markHit(s)}\n`);

  // edit 类 toolCall：统一格式逐行 diff（- 红 / + 绿 / 上下文 2 行），按 --lines 截断。
  function renderDiff(oldText, newText) {
    const rows = diffWithContext(diffLines(oldText, newText), 2);
    const limit = opts.full ? rows.length : opts.lines;
    const shown = rows.slice(0, limit);
    for (const r of shown) {
      if (r.t === "-") line(paint.red(`    - ${r.s}`));
      else if (r.t === "+") line(paint.green(`    + ${r.s}`));
      else if (r.t === "⋯") line(paint.dim(`    ⋯ ${r.s}`));
      else line(paint.dim(`      ${r.s}`));
    }
    const omitted = rows.length - shown.length;
    if (omitted > 0) line(paint.dim(`    … +${omitted} lines`));
  }

  function renderMessage(entry) {
    const msg = entry.message || {};
    const role = msg.role;
    const at = entry.timestamp ? Date.parse(entry.timestamp) : undefined;
    if (at && !Number.isNaN(at)) {
      state.lastEntryAt = at;
      if (state.firstTimestamp === undefined) state.firstTimestamp = at;
    }

    if (role === "system") {
      if (!opts.system) return;
      const text = typeof msg.content === "string" ? msg.content : contentText(msg.content);
      const { lines, omitted } = clipLines(text, opts.full ? Infinity : 6);
      line("");
      line(paint.dim("┄ system"));
      for (const l of lines) line(paint.dim(`  ${l}`));
      if (omitted) line(paint.dim(`  … +${omitted} lines`));
      return;
    }

    if (role === "user") {
      const text = typeof msg.content === "string" ? msg.content : contentText(msg.content);
      const { lines, omitted } = clipLines(text, opts.full ? Infinity : 400);
      line("");
      line(paint.cyan(paint.bold("▌ user")));
      for (const l of lines) line(paint.cyan(`  ${l}`));
      if (omitted) line(paint.dim(`  … +${omitted} lines`));
      return;
    }

    if (role === "assistant") {
      state.assistantTurns += 1;
      const usage = msg.usage || {};
      state.totalTokens += Number(usage.totalTokens || 0) + Number(usage.reasoning || 0) * 0;
      state.totalCost += Number(usage?.cost?.total ?? usage?.cost?.input ?? 0);
      const bits = [];
      const modelLabel = msg.model ? `${msg.provider ?? ""}/${msg.model}`.replace(/^\//, "") : undefined;
      if (modelLabel && modelLabel !== lastModel) { bits.push(modelLabel); lastModel = modelLabel; }
      if (usage.input || usage.output) bits.push(`↑${fmtTokens(usage.input)} ↓${fmtTokens(usage.output)}`);
      const cost = Number(usage?.cost?.total ?? 0);
      if (cost > 0) bits.push(`$${cost.toFixed(4)}`);
      line("");
      line(`${paint.green("●")} ${paint.bold("assistant")}${bits.length ? "  " + paint.dim("· " + bits.join(" · ")) : ""}`);
      for (const block of normalizeBlocks(msg.content)) {
        if (block.type === "text") {
          const text = String(block.text ?? "");
          if (!text.trim()) continue;
          const { lines, omitted } = clipLines(text, opts.full ? Infinity : 400);
          for (const l of lines) line(`  ${l}`);
          if (omitted) line(paint.dim(`  … +${omitted} lines`));
        } else if (block.type === "thinking") {
          const { lines, omitted } = clipLines(String(block.thinking ?? ""), opts.full ? Infinity : 4);
          line(paint.dim("  ✳ thinking"));
          for (const l of lines) line(paint.dim(`    ${l}`));
          if (omitted) line(paint.dim(`    … +${omitted} lines (--full)`));
        } else if (block.type === "toolCall") {
          state.toolCalls += 1;
          const args = summarizeArgs(block.name, block.arguments);
          line(`  ${paint.yellow("▸ " + block.name)}${args ? "  " + paint.dim(args) : ""}`);
          const pairs = editPairs(block.arguments);
          if (!opts.noDiff && (block.name === "edit" || block.name === "multi_edit" || pairs.length > 0)) {
            for (const [oldText, newText] of pairs) renderDiff(oldText, newText);
          }
        }
      }
      return;
    }

    if (role === "toolResult") {
      state.toolResults += 1;
      const text = typeof msg.content === "string" ? msg.content : contentText(msg.content);
      const { lines, omitted } = clipLines(text, opts.full ? Infinity : opts.lines);
      const meta = [];
      if (msg.toolName) meta.push(String(msg.toolName));
      if (Number.isFinite(msg.durationMs)) meta.push(fmtDuration(msg.durationMs));
      if (omitted) meta.push(`+${omitted} lines`);
      const marker = msg.isError ? paint.red("⎿ !") : paint.dim("⎿");
      const head = meta.length ? " " + paint.dim(meta.join(" · ")) : "";
      const body = msg.isError ? paint.red : (s) => s;
      line(`  ${marker}${head}`);
      for (const l of lines) line(`    ${body(l)}`);
      return;
    }

    // 其他 role（极少见）：原样一行
    line(paint.dim(`· ${role}: ${oneLine(JSON.stringify(msg))}`));
  }

  function renderEntry(entry) {
    state.entries += 1;
    switch (entry.type) {
      case "session":
        return;
      case "model_change":
        line(paint.dim(`· model ${entry.provider ?? "?"}/${entry.modelId ?? "?"}`));
        return;
      case "thinking_level_change":
        return;
      case "session_info":
        line(paint.dim(`· name ${entry.name ?? "?"}`));
        return;
      case "message":
        renderMessage(entry);
        return;
      case "label":
        line(paint.dim(`· label ${entry.label ?? ""} → ${entry.targetId ?? ""}`));
        return;
      case "compaction":
        line("");
        line(paint.magenta("┄ compaction"));
        return;
      default:
        // 未知 entry 类型：只报类型，保持前向兼容
        line(paint.dim(`· ${entry.type}`));
    }
  }

  function title(runId, liveness) {
    if (!opts.title) return;
    const parts = [`sub:${String(runId).slice(0, 8)}`, liveness];
    if (state.assistantTurns) parts.push(`${state.assistantTurns}t`);
    if (state.toolCalls) parts.push(`${state.toolCalls}▸`);
    if (state.totalTokens) parts.push(fmtTokens(state.totalTokens));
    process.stdout.write(`\x1b]0;${parts.join(" · ")}\x07`);
  }

  return { state, renderEntry, title, line };
}

// --header 粘性头栏：runId8 · agent · model · 轮数/工具数 · tokens · cost · 状态
function buildHeader(renderer, file, paint) {
  const meta = childMeta(file);
  const run = runsIndexByFile().get(path.resolve(file));
  let status = run?.state;
  if (!status) {
    try {
      const age = Date.now() - fs.statSync(file).mtimeMs;
      status = age < 60_000 ? "recent" : "idle";
    } catch { status = "?"; }
  }
  const s = renderer.state;
  const sep = paint.dim(" · ");
  const parts = [
    `${paint.bold("▸ run")} ${String(runIdOf(file)).slice(0, 8)}`,
    `agent ${meta.agent ?? "-"}`,
    `model ${meta.model ?? "-"}`,
  ];
  // 计数只在有数时出现：跟随模式开头 stats 还是 0，打 "0 轮/0 工具" 会误导（--once 在末尾打，是准的）。
  if (s.assistantTurns || s.toolCalls) parts.push(`${s.assistantTurns} 轮/${s.toolCalls} 工具`);
  if (s.totalTokens > 0) parts.push(`${fmtTokens(s.totalTokens)} tok`);
  if (s.totalCost > 0) parts.push(`$${s.totalCost.toFixed(4)}`);
  parts.push(String(status));
  return parts.join(sep);
}

function normalizeBlocks(content) {
  if (Array.isArray(content)) return content.filter((b) => b && typeof b === "object");
  if (typeof content === "string") return [{ type: "text", text: content }];
  return [];
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b && b.type === "text" ? String(b.text ?? "") : "")).filter(Boolean).join("\n");
}

// ── 跟随循环 ────────────────────────────────────────────────────────────────
async function follow(initialFile, renderer, opts) {
  const paint = renderer.paint;
  let file = initialFile;
  let offset = 0;
  let pending = "";
  let ino = -1;
  let lastSize = -1;
  let lastMtime = -1;
  let retryLine = "";
  const startedAt = Date.now();

  const reset = (why) => {
    offset = 0;
    pending = "";
    retryLine = "";
    if (why) renderer.line(paint.dim(`── ${why}，从头重放 ──`));
  };

  // 读固定位置的一小段字节（用于会话头指纹与增量读）。
  const readAt = async (position, length) => {
    const buf = Buffer.allocUnsafe(length);
    const fd = await fsp.open(file, "r");
    try {
      const res = await fd.read(buf, 0, length, position);
      return buf.subarray(0, res.bytesRead);
    } finally {
      await fd.close();
    }
  };

  // pi 的 compaction/fork 会整文件重写（openSync "w"），而重写后文件可能**比原来更大**，
  // 所以不能只看 size 回退：每次文件有变化时比对首块字节（会话头 id 在里面）。
  let headerSample = "";
  const headerProbe = async () => (await readAt(0, 256)).toString("utf8");

  const readNew = async () => {
    let st;
    try { st = await fsp.stat(file); } catch { return false; }
    if (ino !== -1 && st.ino !== ino) reset("会话文件被替换");
    if (st.size < offset) reset("会话文件被重写（compaction/fork）");
    ino = st.ino;
    const changed = st.size !== lastSize || st.mtimeMs !== lastMtime;
    lastSize = st.size;
    lastMtime = st.mtimeMs;
    if (changed && offset > 0) {
      const sample = await headerProbe();
      if (headerSample && sample !== headerSample) reset("会话文件被重写（compaction/fork）");
      headerSample = sample;
    } else if (!headerSample) {
      headerSample = await headerProbe();
    }
    if (st.size === offset) return false;
    const len = st.size - offset;
    const buf = await readAt(offset, len);
    const read = buf.length;
    if (read <= 0) return false;
    offset += read;
    const text = pending + buf.toString("utf8");
    const parts = text.split("\n");
    pending = parts.pop() ?? "";
    let any = false;
    for (const raw of parts) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      let entry;
      try { entry = JSON.parse(trimmed); } catch { continue; }
      renderer.renderEntry(entry);
      any = true;
    }
    // 末行没有换行：可能是写入中间的半条，也可能是历史遗留的半行。
    if (pending.length > 4_000_000) pending = "";
    retryLine = pending;
    return any;
  };

  await readNew();
  renderer.title(renderer.currentRunId, "跟随中");
  if (opts.once) return;

  let idleNoted = false;
  let lastActivity = Date.now();
  let timer;

  const stop = (sig) => {
    clearInterval(timer);
    if (opts.title && process.stdout.isTTY) process.stdout.write("\x1b]0;\x07");
    if (keysOn) { try { process.stdin.setRawMode(false); } catch { /* ignore */ } }
    const s = renderer.state;
    renderer.line(paint.dim(`── 结束（${sig}）· ${s.assistantTurns} 轮 · ${s.toolCalls} 次工具 · ${fmtTokens(s.totalTokens) || "0"} tok · ${fmtDuration(Date.now() - startedAt)} 跟随 ──`));
    process.exit(0);
  };
  process.on("SIGINT", () => stop("Ctrl-C"));
  process.on("SIGTERM", () => stop("SIGTERM"));

  // ── 键控（n/p 切子代理 · s 发 steer · q 退出）────────────────────────────
  const switchTo = (nextFile, why) => {
    file = nextFile;
    offset = 0;
    pending = "";
    retryLine = "";
    ino = -1;
    lastSize = -1;
    lastMtime = -1;
    headerSample = "";
    renderer.currentRunId = runIdOf(file);
    renderer.currentFile = file;
    const meta = children.find((c) => c.file === file) ?? { file };
    renderer.line("");
    renderer.line(paint.dim(`── ${why} → ${runIdOf(file).slice(0, 8)}${meta.meta?.agent ? ` · ${meta.meta.agent}` : ""} ──`));
    renderer.line(paint.dim(`   ${file}`));
    if (opts.header) renderer.printHeader();
  };

  let children = [];
  let index = 0;
  const loadRoster = () => {
    children = siblingsOf(file)
      .sort((a, b) => a.mtime - b.mtime)
      .map((c) => ({ file: c.file, meta: childMeta(c.file), mtime: c.mtime }));
    index = Math.max(0, children.findIndex((c) => c.file === file));
    return children;
  };
  const step = (delta) => {
    if (children.length === 0) loadRoster();
    if (children.length <= 1) { renderer.line(paint.dim("── 当前父会话下没有其他子代理 ──")); return; }
    index = (index + delta + children.length) % children.length;
    switchTo(children[index].file, delta > 0 ? "下一个子代理" : "上一个子代理");
  };

  const askSteer = () => {
    let asyncDir;
    try {
      asyncDir = resolveAsyncRun({ sessionFile: file }).asyncDir;
    } catch (cause) {
      renderer.line(paint.yellow(`[viewer] 不能 steer：${cause instanceof Error ? cause.message : String(cause)}`));
      return;
    }
    clearInterval(timer);
    try { process.stdin.setRawMode(false); } catch { /* ignore */ }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question("\n[viewer steer] 发给该子代理（Enter 发送 / 空行取消）> ", (answer) => {
      rl.close();
      const text = String(answer ?? "").trim();
      if (text) {
        try {
          const { id } = sendSteer(asyncDir, { message: text, source: opts.source ?? DEFAULT_SOURCE });
          renderer.line(`${paint.cyan("[viewer]")} steer 已排队 ${paint.dim(id)} · source=${paint.bold(opts.source ?? DEFAULT_SOURCE)}`);
          waitReceipts(asyncDir, id, {
            timeoutMs: 60_000,
            onUpdate: (r) => renderer.line(`${paint.dim("[viewer] receipt")} ${r.targets.map((t) => `#${t.index}=${t.state}`).join(" ")}`),
          }).then((r) => {
            if (!r) return;
            const ok = r.states.every((st) => st === "delivered" || st === "late" || st === "recovered");
            renderer.line(`${ok ? paint.green("[viewer] 已送达") : paint.yellow("[viewer] 未送达")} · ${r.states.join(",")}`);
          }).catch(() => { /* ignore */ });
        } catch (cause) {
          renderer.line(paint.red(`[viewer] steer 失败：${cause instanceof Error ? cause.message : String(cause)}`));
        }
      }
      try { process.stdin.setRawMode(true); } catch { /* ignore */ }
      timer = setInterval(pump, 300);
    });
  };

  async function pump() {
    let grew = false;
    try { grew = await readNew(); } catch { /* 文件暂不可读，下一拍再试 */ }
    if (grew) { lastActivity = Date.now(); idleNoted = false; }
    let mtimeAge = Infinity;
    try { mtimeAge = Date.now() - (await fsp.stat(file)).mtimeMs; } catch { /* ignore */ }
    const liveness = mtimeAge < 10_000 ? "运行中" : `静默 ${fmtAge(mtimeAge)}`;
    renderer.title(renderer.currentRunId, liveness);
    if (!grew && !idleNoted && Date.now() - lastActivity > 120_000) {
      idleNoted = true;
      renderer.line(paint.dim(`── 已 2 分钟无新条目（run 可能已结束；文件仍在跟随，Ctrl-C 退出）──`));
    }
  }

  timer = setInterval(pump, 300);

  const keysOn = opts.keys !== false && Boolean(process.stdin.isTTY);
  if (keysOn) {
    loadRoster();
    try { process.stdin.setRawMode(true); } catch { /* ignore */ }
    process.stdin.resume();
    process.stdin.on("data", (buf) => {
      const key = buf.toString("utf8");
      if (key === "q" || key === "\u0003") return stop("q");
      if (key === "n" || key === "]" || key === "\t") return step(1);
      if (key === "p" || key === "[" ) return step(-1);
      if (key === "s") return askSteer();
      if (key === "r") { loadRoster(); renderer.line(paint.dim(`── roster：${children.length} 个子代理（n/p 切换）──`)); return; }
      return undefined;
    });
  }

  await new Promise(() => { /* 保持跟随，直到信号 */ });
}

// ── main ────────────────────────────────────────────────────────────────────
function stateOfSession(entry, runsByFile) {
  const run = runsByFile.get(path.resolve(entry.file));
  if (run) return run.state;
  const age = Date.now() - entry.mtime;
  if (age < 60_000) return "recent";
  return "idle";
}

function runsIndexByFile() {
  const map = new Map();
  for (const run of listAsyncRuns()) {
    for (const file of [run.sessionFile, ...run.steps.map((s) => s?.sessionFile)]) {
      if (typeof file === "string" && file) map.set(path.resolve(file), run);
    }
  }
  return map;
}

function printTable(opts, paint, rows, { showPath = true, mark = undefined } = {}) {
  const runsByFile = runsIndexByFile();
  const out = [];
  for (const entry of rows) {
    const meta = childMeta(entry.file);
    const state = stateOfSession(entry, runsByFile);
    const cursor = mark && mark(entry) ? "▶" : " ";
    out.push({
      age: fmtAge(Date.now() - entry.mtime),
      run: entry.runId.slice(0, 8),
      agent: meta.agent ?? "-",
      state,
      model: meta.model ?? "-",
      size: `${(entry.size / 1024).toFixed(0)}KB`,
      file: entry.file,
      cursor,
    });
  }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return;
  }
  for (const row of out) {
    const head = `${row.cursor} ${paint.dim(row.age.padStart(12))}  ${paint.bold(row.run)}  ${row.agent.padEnd(12).slice(0, 12)}  ${paint.dim(row.state.padEnd(7))}  ${paint.dim(row.model.padEnd(28).slice(0, 28))}  ${row.size.padStart(6)}`;
    console.log(showPath ? `${head}  ${paint.dim(row.file)}` : head);
  }
}

function selectFinished(rows, limit) {
  const runsByFile = runsIndexByFile();
  const finished = rows.filter((entry) => {
    const run = runsByFile.get(path.resolve(entry.file));
    if (run) return run.state !== "running" && run.state !== "queued";
    return Date.now() - entry.mtime > 60_000;
  });
  return finished.slice(0, limit);
}

async function doSend(opts, paint) {
  let sessionFile;
  if (opts.file) {
    sessionFile = path.resolve(opts.file);
    if (!fs.existsSync(sessionFile)) throw new Error(`no such file: ${sessionFile}`);
  } else if (opts.target && !opts.run) {
    sessionFile = pickTarget(opts);
  }
  const { asyncDir, status } = resolveAsyncRun({ runId: opts.run, sessionFile, asyncDir: opts.dir });
  const { id, path: requestPath } = sendSteer(asyncDir, {
    message: opts.send,
    mode: opts.mode,
    targetIndex: opts.index,
    source: opts.source ?? DEFAULT_SOURCE,
  });
  const where = `run ${String(status?.runId ?? "?").slice(0, 8)}（state=${status?.state ?? "?"}）`;
  console.log(`${paint.cyan("[viewer]")} steer 已排队 ${paint.dim(id)} · source=${paint.bold(opts.source ?? DEFAULT_SOURCE)} · ${where}`);
  console.log(paint.dim(`   request: ${requestPath}`));
  if (!opts.receipts) return;
  console.log(paint.dim(`   等待回执（≤${opts.receipts}s；Ctrl-C 退出不影响已投递的请求）…`));
  const receipt = await waitReceipts(asyncDir, id, {
    timeoutMs: opts.receipts * 1000,
    onUpdate: (r) => {
      const states = r.targets.map((t) => `#${t.index}=${t.state}${t.reason ? `(${t.reason})` : ""}`).join(" ");
      console.log(`${paint.dim("[viewer] receipt")} ${states}`);
    },
  });
  const final = receipt ?? readReceipt(asyncDir, id);
  if (!final) {
    console.log(`${paint.yellow("[viewer]")} 未拿到回执（run 可能已结束；请求仍在 inbox 里等待消费）`);
    return;
  }
  const ok = final.states.every((s) => s === "delivered" || s === "late" || s === "recovered");
  console.log(`${ok ? paint.green("[viewer] 已送达") : paint.yellow("[viewer] 未送达")} · source=${final.source ?? "-"} · ${final.states.join(",")}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(HELP); return; }
  if (opts.search !== undefined) {
    if (!opts.search) throw new Error("--search needs a non-empty pattern");
    try {
      opts.searchRe = new RegExp(opts.search, opts.ignoreCase ? "i" : "");
    } catch (cause) {
      throw new Error(`invalid --search regex '${opts.search}': ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  const paint = makePaint(opts.color);

  if (opts.finished) {
    const rows = selectFinished(listChildSessions(), opts.list || 20);
    printTable(opts, paint, rows);
    return;
  }
  if (opts.list) {
    printTable(opts, paint, listChildSessions().slice(0, opts.list));
    return;
  }
  if (opts.roster) {
    const file = pickTarget(opts);
    const rows = siblingsOf(file).sort((a, b) => a.mtime - b.mtime);
    printTable(opts, paint, rows, { mark: (entry) => entry.file === file });
    return;
  }
  if (opts.send !== undefined) {
    await doSend(opts, paint);
    return;
  }

  const file = pickTarget(opts);
  const renderer = createRenderer(paint, opts);
  renderer.paint = paint;
  renderer.currentRunId = runIdOf(file);
  renderer.currentFile = file;
  renderer.printHeader = () => renderer.line(buildHeader(renderer, renderer.currentFile, paint));

  renderer.line(paint.dim(`── pi-sub-view · run ${runIdOf(file).slice(0, 8)} · 只读跟随（不写会话、不占 lease）──`));
  renderer.line(paint.dim(`   ${file}`));
  // --once 时 stats 只有在渲染完成后才准（头栏放末尾）；跟随模式先打一行，live 计数看标题栏。
  if (opts.header && !opts.once) renderer.printHeader();
  if (!opts.once) {
    const keysHint = opts.keys === false ? "" : " · 键：n/p 切子代理 · s 发 steer · q 退出";
    renderer.line(paint.dim(`   Ctrl-C 退出 · 滚动交给终端（鼠标滚轮回滚）· --full 展开工具输出${keysHint}`));
  }
  await follow(file, renderer, opts);

  const s = renderer.state;
  if (opts.header && opts.once) renderer.printHeader();
  renderer.line(paint.dim(`── 渲染完毕 · ${s.assistantTurns} 轮 · ${s.toolCalls} 次工具调用 · ${fmtTokens(s.totalTokens) || "0"} tok ──`));
  if (opts.once && opts.searchRe) process.stdout.write(`${paint.dim(`matches: ${s.searchHits} lines`)}\n`);
}

main().catch((err) => {
  process.stderr.write(`pi-sub-view: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
