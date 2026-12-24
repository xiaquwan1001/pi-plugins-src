/**
 * src/inspect.mjs —— 只读体检：单个会话文件、整个会话库、0.3.0 遗留影子库。
 *
 * 这一层**不改文件**（唯一改文件的是 src/salvage.mjs 的 `repairTail`），也不做多写判定
 * （那在 src/owner.mjs）；它只回答「这份/这批会话文件现在什么样」。
 */
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_SCAN_CAP,
  FRESH_TAIL_MS,
  TAIL_WINDOW,
  envValue,
  legacyHistoryRoot,
  readJson,
  readRange,
  resolveAgentDir,
  sessionKey,
} from "./paths.mjs";
import { salvageLine } from "./salvage.mjs";

// ---------------------------------------------------------------- 会话文件体检

/**
 * 检查一个会话文件：NUL 空洞、不可解析行、尾行是否完整。只读。
 * @returns {{missing:true}|{missing:false,size:number,mtimeMs:number,scanned:number,truncatedScan:boolean,
 *            lines:number,badLines:number,salvageable:number,nulLines:number,nulOffsets:number[],
 *            tailPartial:boolean,tailFresh:boolean,tailBytes:number,lastWriteMs:number}}
 */
export function inspect(file, opts = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { missing: true };
  }
  const scanCap = opts.maxScanBytes ?? DEFAULT_SCAN_CAP;
  const scanned = scanCap > 0 ? Math.min(stat.size, scanCap) : stat.size;
  const head = scanned > 0 ? readRange(file, 0, scanned) : Buffer.alloc(0);

  const nulOffsets = [];
  for (let i = head.indexOf(0); i !== -1; i = head.indexOf(0, i + 1)) {
    if (nulOffsets.length < 10) nulOffsets.push(i);
  }

  const tailStart = Math.max(0, stat.size - TAIL_WINDOW);
  const tail =
    tailStart === 0 ? head.subarray(Math.max(0, head.length - TAIL_WINDOW)) : readRange(file, tailStart, stat.size);
  const lastNl = tail.lastIndexOf(10);
  const tailPartial = tail.length > 0 && lastNl !== tail.length - 1;
  const tailBytes = tailPartial ? tail.length - 1 - lastNl : 0;

  // 行级统计（只统计扫描窗口内；窗口末尾的半行由 tailPartial 单独表达，不重复算坏行）
  let lines = 0;
  let badLines = 0;
  let salvageable = 0;
  let nulLines = 0;
  if (head.length) {
    const parts = head.toString("utf8").split("\n");
    const dropLast = tailPartial || scanned < stat.size;
    for (let i = 0; i < parts.length; i += 1) {
      const line = parts[i];
      if (!line) continue;
      if (i === parts.length - 1 && dropLast) break;
      lines += 1;
      if (line.includes("\u0000")) nulLines += 1;
      else {
        try {
          JSON.parse(line);
        } catch {
          badLines += 1;
          if (salvageLine(line)) salvageable += 1;
        }
      }
    }
  }

  return {
    missing: false,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    scanned,
    truncatedScan: scanned < stat.size,
    lines,
    badLines,
    salvageable,
    nulLines,
    nulOffsets,
    tailPartial,
    tailFresh: tailPartial && Date.now() - stat.mtimeMs < FRESH_TAIL_MS(),
    tailBytes,
    lastWriteMs: Date.now() - stat.mtimeMs,
  };
}

// ---------------------------------------------------------------- 会话库盘点

/** 列出会话根目录下的会话文件（默认 `<agentDir>/sessions`；跳过 subagent-artifacts 里的 transcript）。 */
export function listSessionFiles(root, opts = {}) {
  const maxDepth = opts.maxDepth ?? 4;
  const files = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth && entry.name !== "subagent-artifacts") walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(full);
      }
    }
  };
  walk(root, 0);
  if (opts.allJsonl) return files;
  // 只认首行是会话头的文件（转写/导出的 jsonl 不是会话）
  return files.filter((file) => {
    try {
      const head = readRange(file, 0, Math.min(4096, fs.statSync(file).size));
      return head.toString("utf8").slice(0, 200).includes('"type":"session"');
    } catch {
      return false;
    }
  });
}

/**
 * 扫一个会话根目录，出「损坏行」清单（只读、纯信息；不再对应任何恢复副本）。
 * `writing` = 尾半行且刚被写过（可能是活进程正在追加，不算损坏）。
 */
export function auditSessions(opts = {}) {
  const root = opts.root ?? path.join(resolveAgentDir(opts.agentDir), "sessions");
  const candidates = listSessionFiles(root, opts);
  const rows = [];
  let scanned = 0;
  let damaged = 0;
  let writing = 0;
  let bytesScanned = 0;
  for (const file of candidates) {
    scanned += 1;
    const info = inspect(file, { maxScanBytes: opts.maxScanBytes ?? DEFAULT_SCAN_CAP });
    if (info.missing) continue;
    bytesScanned += info.size ?? 0;
    const isWriting = Boolean(info.tailPartial && info.tailFresh);
    const bad = (info.tailPartial && !isWriting) || info.nulLines > 0 || info.badLines > 0;
    if (!bad && !isWriting) continue;
    if (bad) damaged += 1;
    else writing += 1;
    rows.push({
      file,
      size: info.size,
      nulLines: info.nulLines,
      badLines: info.badLines,
      salvageable: info.salvageable,
      tailPartial: info.tailPartial,
      tailFresh: info.tailFresh ?? false,
      writing: isWriting,
      tailBytes: info.tailBytes,
    });
  }
  return { root, scanned, damaged, writing, rows, bytesScanned };
}

// ---------------------------------------------------------------- 旧影子库（只读 / 显式清理）

/**
 * 旧版（0.3.0）实例是不是**刚刚**同步过这份会话。
 *
 * 0.4.x 迁移期桥接：还在跑的 0.3.0 进程没有 claim 心跳，但它们仍在写
 * `<agentDir>/session-history/<key>/meta.json`（每 30 s / 轮次边界一次）。这份 meta 刚刚被更新过，
 * 就等价于「另一个活着的 pi 进程正在写这个会话文件」——用它是为了在迁移窗口里也不漏判。
 * 旧库删干净后这个信号自然消失。
 * @returns {{dir:string, ageMs:number, active:boolean, updatedAt:string|null, sessionFile:string|null}|null}
 */
export function legacyShadowActivity(file, opts = {}) {
  const dir = path.join(legacyHistoryRoot(opts), sessionKey(file));
  const metaFile = path.join(dir, "meta.json");
  const meta = readJson(metaFile);
  if (!meta) return null;
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(metaFile).mtimeMs;
  } catch {
    /* 用 meta.updatedAt 兜底 */
  }
  const parsed = Date.parse(meta.updatedAt ?? "");
  const last = Math.max(Number.isFinite(parsed) ? parsed : 0, mtimeMs);
  const ageMs = Date.now() - last;
  const ttl = Number(opts.legacyTtlMs ?? envValue("LEGACY_TTL_MS", 120_000));
  return {
    dir,
    ageMs,
    active: Number.isFinite(ageMs) && ageMs <= ttl,
    updatedAt: meta.updatedAt ?? null,
    sessionFile: meta.sessionFile ?? null,
  };
}

/**
 * 盘点 0.3.0 及以前留下的 `session-history/` 全库镜像（本版本只读，不再写）。
 * @returns {{root:string, exists:boolean, dirs:number, bytes:number}}
 */
export function legacyHistory(opts = {}) {
  const root = legacyHistoryRoot(opts);
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return { root, exists: false, dirs: 0, bytes: 0 };
  }
  let bytes = 0;
  for (const entry of entries) {
    const walk = (dir) => {
      let names;
      try {
        names = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of names) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) walk(full);
        else {
          try {
            bytes += fs.statSync(full).size;
          } catch {
            /* 统计不是关键路径 */
          }
        }
      }
    };
    walk(path.join(root, entry.name));
  }
  return { root, exists: true, dirs: entries.length, bytes };
}

/** 删掉旧影子库。**默认 dry-run**；只有 `write:true` 才真删（删了不可恢复）。 */
export function purgeLegacyHistory(opts = {}) {
  const report = legacyHistory(opts);
  if (!opts.write) return { ...report, write: false, removed: false };
  try {
    fs.rmSync(report.root, { recursive: true, force: true });
    return { ...report, write: true, removed: true };
  } catch (error) {
    return { ...report, write: true, removed: false, error: String(error) };
  }
}
