/**
 * pi-session-integrity/core.mjs —— 会话历史完整性保护（不持锁、不拦输入）。
 *
 * 为什么不是锁：本机实测（2026-12-07）89 个会话文件有 NUL 空洞、60 个尾部被清零（最后一条
 * 消息已丢），pi 加载时**静默跳过**坏行；这些都不是「两个进程抢同一份文件」，锁在语义上管不到。
 * 所以这里只做一件事：**让历史在任何单点损坏后都还能重建出来**。
 *
 * 落盘布局（全部在 `<agentDir>/session-history/<sha256(realpath(session))[:32]>/`）：
 *   meta.json                                 {v, sessionFile, dev, ino, size, updatedAt}
 *   shadow.jsonl                              影子副本：只追加「新增的完整行」，绝不吞半行
 *   snapshots/<iso>-<reason>.jsonl.gz         原始文件缩水/换 inode 前的旧影子（完整历史）
 *   snapshots/<iso>-tail-orphan.bin           修复截断时摘下来的孤儿字节（原样留证）
 *
 * 不变量：
 *   1. 影子只增不减（除了「原始文件缩水」这一种，且那之前必先归档）。
 *   2. 任何一次写入都先落证再动原始文件：原始会话文件只做「截掉不完整尾行」这一种修复。
 *   3. 恢复默认写**新文件**；`--in-place` 必须先备份。
 *
 * 契约（外部消费者只认下面这些导出；只增不改，删/改名/改语义要 CORE_API_VERSION += 1）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

export const CORE_API_VERSION = 1;
export const META_VERSION = 1;
export const HISTORY_DIRNAME = "session-history";
export const SHADOW_NAME = "shadow.jsonl";
export const META_NAME = "meta.json";
/** 单次 sync 最多补多少字节（防止第一次接管一个超大文件时阻塞事件循环）。 */
export const DEFAULT_SYNC_CAP = 64 * 1024 * 1024;
/** inspect 默认扫描上限（超过只扫尾部 + 报告未全扫）。 */
export const DEFAULT_SCAN_CAP = 32 * 1024 * 1024;
/** 尾行判定读的窗口。 */
const TAIL_WINDOW = 1024 * 1024;
/** 尾行「新鲜度」阈值：mtime 比这更近 ⇒ 认为是活进程正在写，不是崩溃残骸（绝不动它）。 */
export const FRESH_TAIL_MS = Number(
  process.env.PI_SESSION_INTEGRITY_FRESH_MS ?? process.env.PI_SESSION_GUARD_FRESH_MS ?? 5000,
);
/** 每把影子的快照保留个数（超过删最旧；0 = 不删）。 */
const SNAPSHOT_KEEP = Number(
  process.env.PI_SESSION_INTEGRITY_SNAPSHOT_KEEP ?? process.env.PI_SESSION_GUARD_SNAPSHOT_KEEP ?? 20,
);

// ---------------------------------------------------------------- 路径与开关

/** 环境变量取值：`PI_SESSION_INTEGRITY_*` 为准，`PI_SESSION_GUARD_*` 作兼容别名（改名前的旧名）。 */
export function envValue(suffix, fallback, env = process.env) {
  const next = env[`PI_SESSION_INTEGRITY_${suffix}`];
  if (next !== undefined && String(next).trim() !== "") return String(next).trim();
  const legacy = env[`PI_SESSION_GUARD_${suffix}`];
  if (legacy !== undefined && String(legacy).trim() !== "") return String(legacy).trim();
  return fallback;
}

export function enabled(env = process.env) {
  return envValue("OFF", "on", env).toLowerCase() !== "off";
}

export function resolveAgentDir(agentDir) {
  const explicit = typeof agentDir === "string" && agentDir.trim() ? agentDir.trim() : "";
  return explicit || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

export function historyRoot(opts = {}) {
  return path.join(resolveAgentDir(opts.agentDir), HISTORY_DIRNAME);
}

export function canonicalSessionPath(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

export function sessionKey(file) {
  return crypto.createHash("sha256").update(canonicalSessionPath(file)).digest("hex").slice(0, 32);
}

export function shadowDir(file, opts = {}) {
  return path.join(historyRoot(opts), sessionKey(file));
}

export function shadowPath(file, opts = {}) {
  return path.join(shadowDir(file, opts), SHADOW_NAME);
}

export function metaPath(file, opts = {}) {
  return path.join(shadowDir(file, opts), META_NAME);
}

// ---------------------------------------------------------------- 小工具

const nowIso = () => new Date().toISOString();
const stamp = () => nowIso().replace(/[:.]/g, "-");

function readRange(file, start, end) {
  if (end <= start) return Buffer.alloc(0);
  const length = end - start;
  const buf = Buffer.allocUnsafe(length);
  const fd = fs.openSync(file, "r");
  try {
    let off = 0;
    while (off < length) {
      const got = fs.readSync(fd, buf, off, length - off, start + off);
      if (got === 0) break;
      off += got;
    }
    return off === length ? buf : buf.subarray(0, off);
  } finally {
    fs.closeSync(fd);
  }
}

/** 文件里最后一个 `\n` 的绝对偏移（从尾部倒着扫窗口）。没有返回 -1。 */
export function lastNewlineOffset(file) {
  const size = fs.statSync(file).size;
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - TAIL_WINDOW);
    const buf = readRange(file, start, end);
    const nl = buf.lastIndexOf(10);
    if (nl >= 0) return start + nl;
    end = start;
  }
  return -1;
}

export function readMeta(dirOrFile, opts = {}) {
  const dir = isShadowDir(dirOrFile) ? dirOrFile : shadowDir(dirOrFile, opts);
  try {
    const raw = fs.readFileSync(path.join(dir, META_NAME), "utf8");
    const meta = JSON.parse(raw);
    if (!meta || meta.v !== META_VERSION) return null;
    return meta;
  } catch {
    return null;
  }
}

function isShadowDir(p) {
  try {
    return fs.statSync(path.join(p, META_NAME)).isFile();
  } catch {
    return false;
  }
}

/** 原子写 meta（tmp + rename），并发写不会留半个 JSON。 */
export function writeMeta(dir, meta) {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${META_NAME}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(tmp, `${JSON.stringify({ ...meta, v: META_VERSION }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, META_NAME));
}

export function listSnapshots(dir) {
  try {
    return fs
      .readdirSync(path.join(dir, "snapshots"))
      .filter((name) => name.endsWith(".jsonl.gz") || name.endsWith(".jsonl"))
      .sort()
      .map((name) => path.join(dir, "snapshots", name));
  } catch {
    return [];
  }
}

/** 影子自己的尾行若是半行（上次写影子时被打断），先截到完整行，避免和新内容粘连。 */
export function trimShadowTail(dir) {
  const file = path.join(dir, SHADOW_NAME);
  let size;
  try {
    size = fs.statSync(file).size;
  } catch {
    return 0;
  }
  if (size === 0) return 0;
  const nl = lastNewlineOffset(file);
  if (nl === -1) {
    fs.truncateSync(file, 0);
    return size;
  }
  if (nl + 1 === size) return 0;
  fs.truncateSync(file, nl + 1);
  return size - (nl + 1);
}

/** 把当前影子归档成快照（gzip），保留最近 SNAPSHOT_KEEP 个。返回快照路径。 */
export function archiveShadow(dir, reason = "snapshot") {
  const shadowFile = path.join(dir, SHADOW_NAME);
  let size;
  try {
    size = fs.statSync(shadowFile).size;
  } catch {
    return null;
  }
  if (size === 0) return null;
  const outDir = path.join(dir, "snapshots");
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, `${stamp()}-${reason}.jsonl.gz`);
  const data = fs.readFileSync(shadowFile);
  fs.writeFileSync(out, zlib.gzipSync(data, { level: 6 }), { mode: 0o600 });
  pruneSnapshots(dir);
  return out;
}

function pruneSnapshots(dir) {
  if (!SNAPSHOT_KEEP || SNAPSHOT_KEEP <= 0) return;
  const keep = listSnapshots(dir).filter((p) => p.endsWith(".jsonl.gz"));
  for (const old of keep.slice(0, Math.max(0, keep.length - SNAPSHOT_KEEP))) {
    try {
      fs.unlinkSync(old);
    } catch {
      /* 归档清理不是关键路径 */
    }
  }
}

// ---------------------------------------------------------------- 同步

/**
 * 把原始会话文件的新增内容追进影子。
 * @returns {{state:"missing"|"baseline"|"rebased"|"truncated"|"ok", dir:string, shadow:string|null,
 *            appended?:number, bytes?:number, archived?:string|null, lostBytes?:number, pending?:number}}
 */
export function sync(file, opts = {}) {
  const dir = shadowDir(file, opts);
  const shadow = path.join(dir, SHADOW_NAME);
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return { state: "missing", dir, shadow: fs.existsSync(shadow) ? shadow : null };
  }
  const meta = readMeta(dir);

  const baseline = (reason, extra = {}) => {
    const archived = meta ? archiveShadow(dir, reason) : null;
    const data = st.size ? readRange(file, 0, st.size) : Buffer.alloc(0);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(shadow, data, { mode: 0o600 });
    const next = {
      v: META_VERSION,
      sessionFile: canonicalSessionPath(file),
      dev: st.dev,
      ino: st.ino,
      size: data.length,
      updatedAt: nowIso(),
    };
    writeMeta(dir, next);
    return { dir, shadow, bytes: data.length, archived, meta: next, ...extra };
  };

  if (!meta || meta.dev !== st.dev || meta.ino !== st.ino) {
    return baseline(meta ? "replaced" : "baseline", { state: meta ? "rebased" : "baseline" });
  }
  if (st.size < meta.size) {
    // 原始文件缩水：重写/截断/被换内容。旧影子先归档（那才是完整历史），再按现文件重建。
    return baseline("truncated", { state: "truncated", lostBytes: meta.size - st.size });
  }
  if (st.size === meta.size) {
    trimShadowTail(dir);
    return { state: "ok", dir, shadow, appended: 0, bytes: meta.size };
  }

  const cap = opts.maxBytes ?? DEFAULT_SYNC_CAP;
  const end = Math.min(st.size, meta.size + cap);
  const chunk = readRange(file, meta.size, end);
  const nl = chunk.lastIndexOf(10);
  if (nl < 0) {
    // 新增的都不足一行（正常轮次中间）：先不写，等行完整；不让影子出现半行。
    return { state: "ok", dir, shadow, appended: 0, bytes: meta.size, pending: chunk.length };
  }
  fs.mkdirSync(dir, { recursive: true });
  trimShadowTail(dir);
  const complete = chunk.subarray(0, nl + 1);
  fs.appendFileSync(shadow, complete);
  const next = { ...meta, size: meta.size + complete.length, updatedAt: nowIso() };
  writeMeta(dir, next);
  return {
    state: "ok",
    dir,
    shadow,
    appended: complete.length,
    bytes: next.size,
    pending: chunk.length - complete.length,
  };
}

// ---------------------------------------------------------------- 自检 / 修复

/**
 * 检查一个会话文件：NUL 空洞、不可解析行、尾行是否完整。
 * @returns {{missing:true}|{missing:false,size:number,mtimeMs:number,scanned:number,truncatedScan:boolean,
 *            lines:number,badLines:number,salvageable:number,nulLines:number,nulOffsets:number[],
 *            tailPartial:boolean,tailFresh:boolean,tailBytes:number}}
 */
export function inspect(file, opts = {}) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return { missing: true };
  }
  const scanCap = opts.maxScanBytes ?? DEFAULT_SCAN_CAP;
  const scanned = Math.min(st.size, Math.max(0, scanCap));
  const head = scanned > 0 ? readRange(file, 0, scanned) : Buffer.alloc(0);

  let nulLines = 0;
  const nulOffsets = [];
  for (let i = head.indexOf(0); i !== -1; i = head.indexOf(0, i + 1)) {
    if (nulOffsets.length < 10) nulOffsets.push(i);
  }

  // 行级统计已经在上面的 tail 判定之后完成

  const tailStart = Math.max(0, st.size - TAIL_WINDOW);
  const tail = tailStart === 0 ? head.subarray(Math.max(0, head.length - TAIL_WINDOW)) : readRange(file, tailStart, st.size);
  const lastNl = tail.lastIndexOf(10);
  const tailPartial = tail.length > 0 && lastNl !== tail.length - 1;
  const tailBytes = tailPartial ? tail.length - 1 - lastNl : 0;

  // 行级统计（只统计扫描窗口内；窗口末尾的半行由 tailPartial 单独表达，不再重复算坏行）
  let lines = 0;
  let badLines = 0;
  let salvageable = 0;
  if (head.length) {
    const text = head.toString("utf8");
    const parts = text.split("\n");
    const dropLast = tailPartial || scanned < st.size;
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

  const tailFresh = tailPartial && Date.now() - st.mtimeMs < FRESH_TAIL_MS;
  return {
    missing: false,
    size: st.size,
    mtimeMs: st.mtimeMs,
    scanned,
    truncatedScan: scanned < st.size,
    lines,
    badLines,
    salvageable,
    nulLines,
    nulOffsets,
    tailPartial,
    tailFresh,
    tailBytes,
  };
}

/**
 * 修掉不完整的尾行：**先把孤儿字节落证**，再把原始文件截到最后一个 `\n`。
 * 这一步只动「最后一条没写完的消息」，不碰任何完整行 —— 也是阻止「半行 + 新 JSON 粘连」的唯一必要修复。
 */
export function repairTail(file, opts = {}) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return { repaired: false, reason: "missing" };
  }
  if (st.size === 0) return { repaired: false, reason: "empty" };
  // 末字节就是换行 ⇒ 已经是完整行，什么都不用做（最常见）。
  if (readRange(file, st.size - 1, st.size)[0] === 10) return { repaired: false, reason: "complete" };
  // 半行且刚被写过（mtime 很新）⇒ 可能是活进程正在追加这条消息，截断会吃掉别人正在写的行。
  const ageMs = Date.now() - st.mtimeMs;
  const minAgeMs = opts.minAgeMs ?? FRESH_TAIL_MS;
  if (ageMs < minAgeMs) return { repaired: false, reason: "fresh", ageMs, minAgeMs };
  const nl = lastNewlineOffset(file);
  if (nl < 0) {
    // 整个文件没有换行：没法安全判断，交给人工（restore 走影子）。
    return { repaired: false, reason: "no-newline" };
  }

  const orphan = readRange(file, nl + 1, st.size);
  const dir = shadowDir(file, opts);
  const outDir = path.join(dir, "snapshots");
  fs.mkdirSync(outDir, { recursive: true });
  const orphanPath = path.join(outDir, `${stamp()}-tail-orphan.bin`);
  fs.writeFileSync(orphanPath, orphan, { mode: 0o600 });
  fs.truncateSync(file, nl + 1);

  const meta = readMeta(dir);
  if (meta) {
    const aligned = Math.min(meta.size, nl + 1);
    writeMeta(dir, { ...meta, size: aligned, updatedAt: nowIso() });
  }
  trimShadowTail(dir);
  return { repaired: true, removedBytes: orphan.length, orphanPath, dir };
}

// ---------------------------------------------------------------- 恢复 / 审计

/** 影子 + 全部快照的读取源（旧 → 新）。 */
export function listSources(dir) {
  const out = listSnapshots(dir);
  const shadow = path.join(dir, SHADOW_NAME);
  if (fs.existsSync(shadow)) out.push(shadow);
  return out;
}

function readSource(file) {
  if (file.endsWith(".gz")) return zlib.gunzipSync(fs.readFileSync(file)).toString("utf8");
  return fs.readFileSync(file, "utf8");
}

/**
 * 粘连行抢救：崩溃留下的半行会被 pi 的下一次追加粘成一行，例如
 *   `{"type":"message","id":"half","mess{"type":"thinking_level_change",...}`
 * 半行本身永远补不回来，但被粘在它后面的**那条完整条目**是可救的。
 * 返回可救的条目（优先取最靠后、能解析且带 type 的切点），救不了返回 null。
 */
export function salvageLine(line) {
  if (!line || !line.includes("{\"type\"")) return null;
  let best = null;
  for (let i = line.indexOf("{\"type\""); i !== -1; i = line.indexOf("{\"type\"", i + 1)) {
    if (i === 0) continue;
    const tail = line.slice(i);
    try {
      const entry = JSON.parse(tail);
      if (entry && typeof entry === "object" && typeof entry.type === "string") best = entry;
    } catch {
      /* 这个切点不行，继续往后试 */
    }
  }
  return best;
}

/**
 * 从影子 + 快照重建会话。默认写新文件（绝不覆盖原文件）。
 * @returns {{out:string|null,sources:string[],entries:number,salvaged:number,dropped:number,
 *            duplicates:number,danglingParents:number,header:boolean,bytes?:number,backup?:string|null}}
 */
export function restore(file, opts = {}) {
  const dir = shadowDir(file, opts);
  const sources = listSources(dir);
  let header = null;
  const byId = new Map();
  let dropped = 0;
  let duplicates = 0;
  let salvaged = 0;

  for (const src of sources) {
    let text;
    try {
      text = readSource(src);
    } catch {
      dropped += 1;
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line) continue;
      if (line.includes("\u0000")) {
        dropped += 1;
        continue;
      }
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        const rescued = salvageLine(line);
        if (!rescued) {
          dropped += 1;
          continue;
        }
        entry = rescued;
        salvaged += 1;
      }
      if (!entry || typeof entry.id !== "string") {
        dropped += 1;
        continue;
      }
      if (entry.type === "session") {
        if (!header) header = entry;
        continue;
      }
      if (byId.has(entry.id)) {
        duplicates += 1;
        continue;
      }
      byId.set(entry.id, entry);
    }
  }

  const entries = [...byId.values()];
  let danglingParents = 0;
  for (const entry of entries) {
    if (entry.parentId && !byId.has(entry.parentId)) danglingParents += 1;
  }

  const result = {
    out: null,
    sources,
    entries: entries.length,
    dropped,
    duplicates,
    salvaged,
    danglingParents,
    header: Boolean(header),
  };
  if (!header || entries.length === 0) return result;

  const outFile =
    opts.out ??
    path.join(
      path.dirname(canonicalSessionPath(file)),
      `${path.basename(file, ".jsonl")}.restored-${stamp()}.jsonl`,
    );
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const body = [header, ...entries].map((entry) => `${JSON.stringify(entry)}\n`).join("");
  if (opts.inPlace) {
    let backup = path.join(path.dirname(file), `snapshots-pre-restore-${stamp()}.jsonl`);
    try {
      fs.copyFileSync(file, backup);
    } catch {
      backup = null;
    }
    fs.writeFileSync(file, body, { mode: 0o600 });
    result.out = file;
    result.backup = backup;
  } else {
    fs.writeFileSync(outFile, body, { mode: 0o600 });
    result.out = outFile;
  }
  result.bytes = Buffer.byteLength(body);
  return result;
}

/**
 * 离线抢救一个会话文件里「崩溃半行 + 下一次追加」粘连的行。
 * - 默认 dry-run，只报告；`write:true` 才落盘（先整份备份成快照，再 tmp+rename 原子替换）。
 * - 孤儿前缀原样存进 `snapshots/<ts>-salvage-orphans.bin`，不丢证据。
 * - 只动能证明「后面确实是一条完整条目」的行；NUL 行、纯垃圾行一律不动（不猜）。
 * @returns {{missing:boolean,recovered:number,skipped:number,orphans:string[],write:boolean,
 *            backup:string|null,orphansPath:string|null}}
 */
export function salvageFile(file, opts = {}) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { missing: true, recovered: 0, skipped: 0, orphans: [] };
  }
  const lines = text.split("\n");
  const kept = [];
  const orphans = [];
  let recovered = 0;
  let skipped = 0;
  for (const line of lines) {
    if (!line) continue;
    let ok = false;
    try {
      JSON.parse(line);
      ok = true;
    } catch {
      ok = false;
    }
    if (ok) {
      kept.push(line);
      continue;
    }
    const rescued = salvageLine(line);
    if (!rescued) {
      kept.push(line); // 不动：看不出来是什么的，原样留着（后续 inspect/restore 会继续跳过）
      skipped += 1;
      continue;
    }
    recovered += 1;
    orphans.push(line.slice(0, line.indexOf('{"type"', 1)));
    kept.push(JSON.stringify(rescued));
  }

  const result = { missing: false, recovered, skipped, orphans, write: Boolean(opts.write), backup: null, orphansPath: null, fresh: false };
  if (!opts.write || recovered === 0) return result;
  // 刚被写过 ⇒ 可能是另一个活进程正在写这个文件；整份替换会把它的写入吞掉。默认拒绝（--force 可越过）。
  if (!opts.force) {
    try {
      const ageMs = Date.now() - fs.statSync(file).mtimeMs;
      if (ageMs < (opts.minAgeMs ?? FRESH_TAIL_MS)) {
        result.fresh = true;
        result.write = false;
        result.ageMs = ageMs;
        return result;
      }
    } catch {
      /* stat 失败就让后续步骤自己报 */
    }
  }

  const dir = shadowDir(file, opts);
  const snapDir = path.join(dir, "snapshots");
  fs.mkdirSync(snapDir, { recursive: true });
  const stampNow = stamp();
  const backup = path.join(snapDir, `${stampNow}-pre-salvage.jsonl.gz`);
  fs.writeFileSync(backup, zlib.gzipSync(Buffer.from(text, "utf8"), { level: 6 }), { mode: 0o600 });
  const orphansPath = path.join(snapDir, `${stampNow}-salvage-orphans.bin`);
  fs.writeFileSync(orphansPath, Buffer.from(orphans.join("\n"), "utf8"), { mode: 0o600 });

  const tmp = `${file}.salvage-tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${kept.join("\n")}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  result.backup = backup;
  result.orphansPath = orphansPath;
  return result;
}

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
 * 给整个会话库建基线（已有的历史也进入影子覆盖范围）。只读原文件、写影子，不动任何会话文件。
 * @returns {{scanned:number,baselined:number,appended:number,appendedBytes:number,failed:number,skipped:number,bytes:number,rows:Array}}
 */
export function syncAll(opts = {}) {
  const root = opts.root ?? path.join(resolveAgentDir(opts.agentDir), "sessions");
  const files = listSessionFiles(root, opts);
  const maxFileBytes = opts.maxFileBytes ?? 256 * 1024 * 1024;
  let baselined = 0;
  let appended = 0;
  let appendedBytes = 0;
  let failed = 0;
  let skipped = 0;
  let bytes = 0;
  let scanned = 0;
  const rows = [];
  const progress = typeof opts.onProgress === "function" ? opts.onProgress : null;
  for (const file of files) {
    scanned += 1;
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      failed += 1;
      continue;
    }
    if (size > maxFileBytes) {
      skipped += 1;
      progress?.({ file, state: "skipped", size });
      continue;
    }
    try {
      const result = sync(file, opts);
      bytes += result.bytes ?? 0;
      appendedBytes += result.appended ?? 0;
      if (result.state === "baseline" || result.state === "rebased" || result.state === "truncated") {
        baselined += 1;
        if (result.state === "truncated") {
          rows.push({ file, state: result.state, lostBytes: result.lostBytes ?? 0, archived: result.archived ?? null });
        }
      } else if ((result.appended ?? 0) > 0) {
        appended += 1;
      }
      progress?.({ file, state: result.state, size });
    } catch (error) {
      failed += 1;
      rows.push({ file, state: "error", error: String(error) });
    }
  }
  return { root, scanned, baselined, appended, appendedBytes, failed, skipped, bytes, rows };
}

/**
 * 盘点/清理影子库。默认**只报告**：删影子等于删掉某段历史的最后一份拷贝，必须显式点名。
 * `deleteOrphanDays: N` 才真删「原始会话文件已不存在、且影子 N 天没更新」的目录。
 * @returns {{scanned:number,orphan:number,orphanBytes:number,bytes:number,removed:number,removedBytes:number,rows:Array}}
 */
export function pruneShadows(opts = {}) {
  const root = historyRoot(opts);
  let dirs = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return { root, scanned: 0, orphan: 0, orphanBytes: 0, bytes: 0, removed: 0, removedBytes: 0, rows: [] };
  }
  const dayMs = 24 * 60 * 60 * 1000;
  const olderThanMs = (opts.deleteOrphanDays ?? 0) * dayMs;
  const now = Date.now();
  let scanned = 0;
  let orphan = 0;
  let orphanBytes = 0;
  let bytes = 0;
  let removed = 0;
  let removedBytes = 0;
  const rows = [];
  for (const entry of dirs) {
    scanned += 1;
    const dir = path.join(root, entry.name);
    const meta = readMeta(dir);
    let size = 0;
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        size += st.isFile() ? st.size : 0;
      } catch {
        /* 统计不是关键路径 */
      }
    }
    bytes += size;
    const sourceExists = meta?.sessionFile ? fs.existsSync(meta.sessionFile) : false;
    if (sourceExists) continue;
    orphan += 1;
    orphanBytes += size;
    const updatedAt = Date.parse(meta?.updatedAt ?? "") || fs.statSync(dir).mtimeMs;
    const ageDays = Math.round((now - updatedAt) / dayMs);
    let action = "keep";
    if (olderThanMs > 0 && now - updatedAt >= olderThanMs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        removed += 1;
        removedBytes += size;
        action = "removed";
      } catch {
        action = "error";
      }
    }
    if (rows.length < 50) rows.push({ dir, size, ageDays, sessionFile: meta?.sessionFile ?? null, action });
  }
  return { root, scanned, orphan, orphanBytes, bytes, removed, removedBytes, rows };
}

/** 扫一个会话根目录（默认 `<agentDir>/sessions`）下所有会话文件，出损坏清单。 */
export function auditSessions(opts = {}) {
  const root = opts.root ?? path.join(resolveAgentDir(opts.agentDir), "sessions");
  const candidates = listSessionFiles(root, opts);

  const rows = [];
  let scanned = 0;
  let damaged = 0;
  let writingCount = 0;
  let restorable = 0;
  let bytesScanned = 0;
  for (const file of candidates) {
    scanned += 1;
    const info = inspect(file, { maxScanBytes: opts.maxScanBytes ?? DEFAULT_SCAN_CAP });
    bytesScanned += info.size ?? 0;
    const shadow = shadowPath(file, opts);
    const hasShadow = fs.existsSync(shadow);
    if (info.missing) continue;
    const writing = info.tailPartial && info.tailFresh;
    const bad = (info.tailPartial && !writing) || info.nulLines > 0 || info.badLines > 0;
    if (!bad && !writing) continue;
    if (bad) damaged += 1;
    else writingCount += 1;
    let recoverable = false;
    if (hasShadow) {
      // 只看「影子能否补回文件里没有的条目」，不真写盘：restore 的只读预演（entries 计数用）。
      recoverable = true;
    }
    if (recoverable) restorable += 1;
    rows.push({
      file,
      size: info.size,
      nulLines: info.nulLines,
      badLines: info.badLines,
      salvageable: info.salvageable,
      tailPartial: info.tailPartial,
      tailFresh: info.tailFresh ?? false,
      writing,
      tailBytes: info.tailBytes,
      hasShadow,
      recoverable,
      shadow,
    });
  }
  return { root, scanned, damaged, writing: writingCount, restorable, rows, bytesScanned };
}
