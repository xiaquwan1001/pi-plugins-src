/**
 * src/salvage.mjs —— 抢救：分歧点快照（gzip）与「坏行/尾半行」的可救部分。
 *
 * 两种「抢救」都在这里，因为它们的判据是同一件事：**已经写坏了的东西能拿回多少**。
 *   - `checkpointConflict`：冲突那一刻整份文件的 gzip 快照（一次性、幂等，不是镜像）；
 *   - `salvageLine` / `repairTail`：崩溃留下的粘连行能救回哪条、尾半行怎么截。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  FRESH_TAIL_MS,
  conflictDir,
  conflictRoot,
  lastNewlineOffset,
  nowIso,
  readJson,
  readRange,
  repairRoot,
  sessionKey,
  stamp,
  writeJson,
} from "./paths.mjs";

// ---------------------------------------------------------------- 分歧点快照

/**
 * 检测到多写风险时，给**这份文件**留一个一次性快照（gzip），同一批 writer 的同一段冲突只留一次。
 * 这不是每会话镜像：只在冲突发生那一刻写、只写一份，事后由 `cleanConflicts` 清理。
 * @returns {{dir:string, path:string|null, created:boolean, episode:string}}
 */
export function checkpointConflict(file, detection, opts = {}) {
  const dir = conflictDir(file, opts);
  const pids = detection.others.map((row) => row.pid).sort((a, b) => a - b);
  const episode = crypto
    .createHash("sha1")
    .update(`${pids.join(",")}|${detection.reasons.slice().sort().join(",")}`)
    .digest("hex")
    .slice(0, 12);
  const marker = path.join(dir, "episode.json");
  const seen = readJson(marker);
  if (seen?.episode === episode) return { dir, path: seen.snapshot ?? null, created: false, episode };

  fs.mkdirSync(dir, { recursive: true });
  let snapshot = null;
  try {
    const data = fs.readFileSync(detection.sessionFile);
    snapshot = path.join(dir, `${stamp()}-divergence.jsonl.gz`);
    fs.writeFileSync(snapshot, zlib.gzipSync(data, { level: 6 }), { mode: 0o600 });
  } catch {
    snapshot = null; // 读不到就只记事件，不假装有快照
  }
  writeJson(marker, {
    v: 1,
    episode,
    at: nowIso(),
    sessionFile: detection.sessionFile,
    reasons: detection.reasons,
    others: detection.others,
    size: detection.size,
    snapshot,
  });
  return { dir, path: snapshot, created: Boolean(snapshot), episode };
}

/** 盘点分歧点快照库（只读）。 */
export function listConflicts(opts = {}) {
  const root = conflictRoot(opts);
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return { root, sessions: 0, snapshots: 0, bytes: 0, rows: [] };
  }
  let snapshots = 0;
  let bytes = 0;
  const rows = [];
  for (const entry of entries) {
    const dir = path.join(root, entry.name);
    const marker = readJson(path.join(dir, "episode.json"));
    let files = [];
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    let size = 0;
    let shots = 0;
    for (const name of files) {
      const full = path.join(dir, name);
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile()) continue;
        size += stat.size;
        if (name.endsWith(".jsonl.gz")) shots += 1;
      } catch {
        /* 统计不是关键路径 */
      }
    }
    snapshots += shots;
    bytes += size;
    rows.push({
      dir,
      size,
      snapshots: shots,
      at: marker?.at ?? null,
      sessionFile: marker?.sessionFile ?? null,
      reasons: marker?.reasons ?? [],
      others: marker?.others ?? [],
    });
  }
  rows.sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
  return { root, sessions: rows.length, snapshots, bytes, rows };
}

/**
 * 清理分歧点快照：默认只报告；`write:true` 且 `olderThanDays > 0` 才删「事件早于 N 天」的目录。
 */
export function cleanConflicts(opts = {}) {
  const report = listConflicts(opts);
  const days = Number(opts.olderThanDays ?? 14);
  const cut = Date.now() - days * 24 * 60 * 60 * 1000;
  let removed = 0;
  let removedBytes = 0;
  if (opts.write) {
    for (const row of report.rows) {
      const at = Date.parse(row.at ?? "");
      if (!Number.isFinite(at) || at >= cut) continue;
      try {
        fs.rmSync(row.dir, { recursive: true, force: true });
        removed += 1;
        removedBytes += row.size;
      } catch {
        /* 删不掉就留着，下次再报 */
      }
    }
  }
  return { ...report, olderThanDays: days, removed, removedBytes, write: Boolean(opts.write) };
}

// ---------------------------------------------------------------- 坏行抢救

/**
 * 粘连行抢救：崩溃留下的半行会被下一次追加粘成一行，例如
 *   `{"type":"message","id":"half","mess{"type":"thinking_level_change",...}`
 * 半行本身永远补不回来，但**被粘在它后面的那条完整条目**是可救的。
 * 返回可救的条目（优先取最靠后、能解析且带 type 的切点），救不了返回 null。
 */
export function salvageLine(line) {
  if (!line || !line.includes('{"type"')) return null;
  let best = null;
  for (let i = line.indexOf('{"type"'); i !== -1; i = line.indexOf('{"type"', i + 1)) {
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
 * 修掉不完整的尾行：先把孤儿字节落证到 `<stateRoot>/repairs/`，再把文件截到最后一个 `\n`。
 * 只动「最后一条没写完的消息」，不碰任何完整行；文件刚被写过（可能是活进程在追加）一律不动。
 * 这是唯一会改会话文件的操作，且只是去掉半行（不让下一次追加把半行粘成垃圾行）。
 */
export function repairTail(file, opts = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { repaired: false, reason: "missing" };
  }
  if (stat.size === 0) return { repaired: false, reason: "empty" };
  if (readRange(file, stat.size - 1, stat.size)[0] === 10) return { repaired: false, reason: "complete" };
  const ageMs = Date.now() - stat.mtimeMs;
  const minAgeMs = opts.minAgeMs ?? FRESH_TAIL_MS();
  if (ageMs < minAgeMs) return { repaired: false, reason: "fresh", ageMs, minAgeMs };
  const nl = lastNewlineOffset(file);
  if (nl < 0) return { repaired: false, reason: "no-newline" };

  const orphan = readRange(file, nl + 1, stat.size);
  const outDir = repairRoot(opts);
  fs.mkdirSync(outDir, { recursive: true });
  const orphanPath = path.join(outDir, `${stamp()}-${sessionKey(file)}-tail-orphan.bin`);
  fs.writeFileSync(orphanPath, orphan, { mode: 0o600 });
  fs.truncateSync(file, nl + 1);
  return { repaired: true, removedBytes: orphan.length, orphanPath };
}
