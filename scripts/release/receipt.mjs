// D3 journal: one A0 receipt per observation. The current A1 baseline is a
// projection, NOT the source baseline of the frozen batch. Commit both together.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { advanceBaselineFromReceipt } from "./baseline.mjs";
import { digest } from "./plan.mjs";
import { FORMAT_VERSION, RECORD_FORMAT, validateRecordSet } from "./records.mjs";

export function requireMatch(ok, message, exitCode = 1) {
  if (!ok) throw Object.assign(new Error(message), { exitCode });
}

export function readJson(file) {
  const stat = fs.lstatSync(file);
  requireMatch(stat.isFile() && stat.nlink === 1 && fs.realpathSync(file) === file, "非独立回执文件");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function createJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data) + "\n", { flag: "wx", mode: 0o600, flush: true });
}

function replace(file, data) {
  const tmp = `${file}.${randomUUID()}`;
  createJson(tmp, data);
  fs.renameSync(tmp, file);
  const dir = fs.openSync(path.dirname(file), "r");
  try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
}

function entryOf(receipt) {
  const entries = Object.values(receipt.packages);
  requireMatch(entries.length === 1, "回执必须逐包记录");
  return entries[0];
}

function project(baseline, receipt, proof) {
  if (entryOf(receipt).result !== "confirmed") return baseline;
  const next = advanceBaselineFromReceipt(baseline, receipt, { ...proof, now: new Date(receipt.createdAt) });
  requireMatch(!next.conflicts.length && (next.writes === false) &&
    (next.advanced.length === 1 || next.skipped[0]?.reason === "already-current"), "回执无法推进原基线");
  return next.baseline;
}

function encode(batchId, baseline, receipts) {
  const data = { version: 1, batchId, baseline, receipts };
  return { ...data, checksum: digest(data) };
}

export function initializeJournal(directory, batch, baseline) {
  createJson(path.join(directory, "journal.json"), encode(batch.batchId, baseline, []));
}

// Only called inside the per-registry writer lock. Missing/corrupt state is
// never interpreted as a fresh batch. Replay checks even non-confirming receipts.
export function openJournal(directory, { batch, snapshot, sourceBaseline }) {
  const file = path.join(directory, "journal.json");
  const saved = readJson(file);
  const receipts = saved.receipts;
  requireMatch(Array.isArray(receipts) && saved.version === 1 && saved.batchId === batch.batchId &&
    saved.checksum === encode(batch.batchId, saved.baseline, receipts).checksum, "回执日志漂移");
  const proof = { batch, snapshot, sourceBaseline };
  const records = [sourceBaseline, snapshot, batch];
  validateRecordSet([...records, ...receipts]);
  let baseline = sourceBaseline;
  const latest = new Map(), exposed = new Set(), conflicts = new Set();
  function apply(receipt) {
    requireMatch(receipt.kind === "receipt", "无效回执");
    const entry = entryOf(receipt);
    baseline = project(baseline, receipt, proof);
    latest.set(entry.name, entry);
    // Intent is durable BEFORE the first byte goes out. Only a definite refusal
    // before acceptance can clear it. A subsequent 404 is NOT proof of failure.
    if (entry.reason === "put-intent" || entry.result === "confirmed") exposed.add(entry.name);
    if (entry.reason === "put-refused") exposed.delete(entry.name);
    if (entry.result === "conflict") conflicts.add(entry.name);
  }
  for (const receipt of receipts) apply(receipt);
  requireMatch(digest(baseline) === digest(saved.baseline), "回执与推进基线不符");

  function append(pkg, result, reason, observed = {}) {
    const { name, version, registry, tag, sri } = pkg;
    const verifiedAt = new Date().toISOString();
    // A0 requires the pinned SRI on unverified entries. Observed tag values
    // and (for a conflict) the actual different SRI are not approval evidence.
    const entry = { name, version, registry, tag, verifiedAt, result, reason,
      sri: result === "conflict" && observed.sri ? observed.sri : sri,
      ...(observed.tagVersion && { notes: `observed ${tag}=${observed.tagVersion}` }) };
    const receipt = { format: RECORD_FORMAT, formatVersion: FORMAT_VERSION, kind: "receipt",
      receiptId: `receipt-${randomUUID()}`, batchId: batch.batchId, createdAt: verifiedAt,
      packages: { [name]: entry } };
    validateRecordSet([...records, receipt]);
    apply(receipt);
    receipts.push(receipt);
    replace(file, encode(batch.batchId, baseline, receipts));
    return result === "confirmed";
  }
  return { append, latest, exposed, conflicts, result: () => ({ baseline, receipts, packages: Object.fromEntries(latest) }) };
}
