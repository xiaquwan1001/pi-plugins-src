#!/usr/bin/env node
/**
 * lastreport —— 只读 CLI：打印 pi 会话活跃分支上最后一条正式汇报正文。
 *
 * 退出码：0 成功 / 1 IO 或解析失败 / 2 用法错 / 3 无合格汇报 / 4 会话找不到或前缀歧义。
 */
import fs from "node:fs";
import { readSessionEntries, resolveSession, selectLastReport } from "../src/last-report.mjs";

const USAGE = `用法: lastreport [选项]

选项:
  --session <id|path>       指定会话（uuid 前缀，或 .jsonl / .jsonl.gz 路径）
  --cwd <dir>               按目录 slug 取该目录最新会话（默认当前 cwd 与 git 顶层）
  --pick N                  在合格汇报候选里从后往前取第 N 条（默认 1）
  --json                    输出 JSON（成功与失败都带 ok 字段）
  --max-bytes N             正文最大字节数（默认 65536；0 = 不限）
  --truncate head|tail      超限时保留开头（默认）或末尾
  --strict                  压缩后的旧汇报 / stopReason=length 判为无合格汇报（退出 3）
  --allow-degraded          没有 stop 汇报时允许退而取 toolUse/aborted 等附带正文并标记 degraded
  -h, --help                本帮助
  --version                 版本号

默认 stdout 只输出正文纯文本，警告走 stderr。
退出码: 0 成功 / 1 IO 解析失败 / 2 用法错误 / 3 无合格汇报 / 4 会话找不到或前缀歧义。`;

function parseArgs(argv) {
  const opts = {
    session: undefined,
    cwd: undefined,
    pick: 1,
    json: false,
    maxBytes: 65536,
    truncate: "head",
    strict: false,
    allowDegraded: false,
    help: false,
    version: false,
  };
  const needValue = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`缺少参数值：${flag}`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    let flag = raw;
    let inline;
    if (raw.startsWith("--") && raw.includes("=")) {
      const idx = raw.indexOf("=");
      flag = raw.slice(0, idx);
      inline = raw.slice(idx + 1);
    }
    const take = () => {
      if (inline !== undefined) return inline;
      const val = needValue(i, flag);
      i += 1;
      return val;
    };
    switch (flag) {
      case "--session":
        opts.session = take();
        break;
      case "--cwd":
        opts.cwd = take();
        break;
      case "--pick": {
        const val = take();
        if (!/^\d+$/.test(val) || Number(val) < 1) throw new Error(`--pick 需要正整数：${val}`);
        opts.pick = Number(val);
        break;
      }
      case "--max-bytes": {
        const val = take();
        if (!/^\d+$/.test(val)) throw new Error(`--max-bytes 需要非负整数：${val}`);
        opts.maxBytes = Number(val);
        break;
      }
      case "--truncate": {
        const val = take();
        if (val !== "head" && val !== "tail") throw new Error(`--truncate 只支持 head|tail：${val}`);
        opts.truncate = val;
        break;
      }
      case "--json":
        if (inline !== undefined) throw new Error("--json 不接受参数值");
        opts.json = true;
        break;
      case "--strict":
        if (inline !== undefined) throw new Error("--strict 不接受参数值");
        opts.strict = true;
        break;
      case "--allow-degraded":
        if (inline !== undefined) throw new Error("--allow-degraded 不接受参数值");
        opts.allowDegraded = true;
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--version":
        opts.version = true;
        break;
      default:
        if (flag.startsWith("-")) throw new Error(`未知选项：${raw}`);
        throw new Error(`不接受位置参数：${raw}`);
    }
  }
  return opts;
}

function truncateUtf8(text, maxBytes, mode) {
  if (!maxBytes || maxBytes <= 0) return { text, truncated: false, dropped: 0 };
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false, dropped: 0 };
  if (mode === "tail") {
    let start = buf.length - maxBytes;
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
    const kept = buf.subarray(start).toString("utf8");
    const dropped = start;
    return { text: `…[truncated ${dropped} bytes]\n${kept}`, truncated: true, dropped };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  const kept = buf.subarray(0, end).toString("utf8");
  const dropped = buf.length - end;
  return { text: `${kept}\n…[truncated ${dropped} bytes]`, truncated: true, dropped };
}

function printWarnings(warnings) {
  for (const warning of warnings) process.stderr.write(`lastreport: warning: ${warning}\n`);
}

function outputFailure({ json, code, reason, message, extra = {} }) {
  const payload = { ok: false, reason, ...extra };
  if (json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  if (message) process.stderr.write(`lastreport: ${message}\n`);
  printWarnings(extra.warnings ?? []);
  process.exit(code);
}

let opts;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`lastreport: ${error.message}\n${USAGE}\n`);
  process.exit(2);
}

if (opts.help) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}
if (opts.version) {
  const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  process.stdout.write(`${manifest.version}\n`);
  process.exit(0);
}

const resolved = resolveSession({ session: opts.session, cwd: opts.cwd, env: process.env });
if (!resolved.ok) {
  if (resolved.reason === "session_ambiguous") {
    outputFailure({
      json: opts.json,
      code: 4,
      reason: "session_ambiguous",
      message: `会话前缀命中 ${resolved.candidates.length} 个：\n${resolved.candidates.join("\n")}`,
      extra: { candidates: resolved.candidates },
    });
  }
  outputFailure({
    json: opts.json,
    code: 4,
    reason: "session_not_found",
    message: "找不到会话（可用 --session <id|path> 或 --cwd <dir> 指定）",
  });
}

let parsed;
try {
  parsed = readSessionEntries(resolved.file);
} catch (error) {
  outputFailure({
    json: opts.json,
    code: 1,
    reason: "io_error",
    message: `读取/解析会话失败：${error.message}`,
    extra: { sessionId: resolved.sessionId, sessionFile: resolved.file },
  });
}

const result = selectLastReport(parsed.entries, {
  pick: opts.pick,
  strict: opts.strict,
  allowDegraded: opts.allowDegraded,
});
const warnings = [...(result.warnings ?? [])];
if (parsed.badLines > 0) warnings.push(`badLines=${parsed.badLines}`);

if (!result.ok) {
  const extra = {
    sessionId: resolved.sessionId,
    sessionFile: resolved.file,
    badLines: parsed.badLines,
    warnings,
  };
  if (typeof result.candidates === "number") extra.candidates = result.candidates;
  if (result.compactionAt !== undefined) extra.compactionAt = result.compactionAt;
  if (result.staleAfterCompaction !== undefined) extra.staleAfterCompaction = result.staleAfterCompaction;
  if (result.skippedTail !== undefined) extra.skippedTail = result.skippedTail;
  outputFailure({
    json: opts.json,
    code: 3,
    reason: result.reason,
    message: `无合格汇报（${result.reason}）`,
    extra,
  });
}

const cut = truncateUtf8(result.text, opts.maxBytes, opts.truncate);
const payload = {
  ok: true,
  text: cut.text,
  sessionId: resolved.sessionId,
  sessionFile: resolved.file,
  entryId: result.entryId,
  timestamp: result.timestamp,
  model: result.model,
  provider: result.provider,
  stopReason: result.stopReason,
  turnIndex: result.turnIndex,
  textBytes: result.textBytes,
  truncated: cut.truncated,
  truncatedBytes: cut.dropped,
  truncatedStop: result.truncatedStop,
  staleAfterCompaction: result.staleAfterCompaction,
  compactionAt: result.compactionAt,
  skippedTail: result.skippedTail,
  degraded: result.degraded,
  warnings,
  badLines: parsed.badLines,
};

if (opts.json) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
} else {
  const body = cut.text;
  process.stdout.write(body.endsWith("\n") ? body : `${body}\n`);
}
printWarnings(warnings);
process.exit(0);
