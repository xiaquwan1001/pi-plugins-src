// D3 is NOT a publisher. The only target capability is a live B2 instance in
// the isolated sandbox. Keep it running while restarting the rehearsal runner.
// The caller retains D1's private directory, a separate project receipt directory
// and the independently reviewed confirmationDigest until the exercise ends.
import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { compareVersions } from "./baseline.mjs";
import { freezeBatch, verifyFrozenBatch } from "./freeze.mjs";
import { digest } from "./plan.mjs";
import { createJson, initializeJournal, openJournal, readJson, requireMatch } from "./receipt.mjs";
import { inspectMaterial, registryInfo, sha512Sri } from "./registry/index.mjs";
import { sealValidatedBatch } from "./validate-batch.mjs";

function target(handle, registry) {
  requireMatch(typeof registry === "string" && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(registry),
    "仅允许 B2 回环演练目标");
  const info = registryInfo(handle);
  requireMatch(info.running && info.url === registry.replace(/\/$/, ""), "B2 实例或目标不匹配");
  requireMatch(Object.values(os.networkInterfaces()).flat().every(i => i.internal), "需要断网回环沙盒", 77);
  return path.join(info.instanceRoot, "rehearsal.json");
}

function verify(bundle, confirmationDigest, registry) {
  const { candidate, acceptance, batch, baseline } = bundle;
  const regenerated = freezeBatch({ candidate, candidateId: acceptance.candidateId, baseline, acceptance, confirmationDigest });
  requireMatch(digest(regenerated) === digest(batch), "D2 报告与封存批次不一致");
  const checked = verifyFrozenBatch({ batch, baseline, confirmationDigest, snapshotDir: candidate.snapshotDir });
  for (const p of Object.values(batch.packages)) {
    const old = baseline.packages[p.name];
    requireMatch(p.registry === registry && p.tag === "latest" && old?.registry === registry && old.tag === p.tag &&
      compareVersions(p.version, old.version) === 1 && !p.name.includes("/"), `${p.name} 目标或基线不符`);
  }
  return checked;
}

// One immutable handoff per destination. A lookalike D2 report cannot initialize
// a run: sealValidatedBatch checks the live measured result, not its JSON shape.
export function beginRehearsal({ handle, registry, directory, result, candidate, baseline, confirmationDigest }) {
  const pin = target(handle, registry);
  const sealed = sealValidatedBatch(result, confirmationDigest);
  requireMatch(candidate.snapshotDir === sealed.snapshot.snapshotDir, "不是 D2 原快照目录");
  const bundle = { candidate, baseline, batch: sealed.batch, acceptance: result.acceptance };
  verify(bundle, confirmationDigest, registry);
  requireMatch(path.isAbsolute(directory) && fs.realpathSync(path.dirname(directory)) === path.dirname(directory) &&
    !fs.existsSync(pin), "需要新的独立演练目录和 B2 实例");
  fs.mkdirSync(directory, { mode: 0o700 });
  createJson(path.join(directory, "frozen.json"), bundle);
  initializeJournal(directory, sealed.batch, baseline);
  createJson(pin, { directory, binding: digest(bundle) });
  return sealed.batch.batchId;
}

// B2's general material importer follows redirects; its installation verifier
// downloads the tarball. Neither behavior is permitted here. Use only the B2
// packument endpoint, no npm config, redirects, retries of PUT or URL from dist.
function request(handle, pkg, body) {
  target(handle, pkg.registry);
  return fetch(`${handle.url}/${encodeURIComponent(pkg.name)}`, {
    method: body ? "PUT" : "GET", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(5000),
    ...(body && { headers: { "content-type": "application/json" }, body }),
  });
}

function uploadBody(handle, pkg, file) {
  const { name, version, sri, tag } = pkg;
  const material = inspectMaterial({ name, version, sri, tarball: file, kind: "candidate" });
  requireMatch(material.ok, `${name} 原件不符`);
  const bytes = fs.readFileSync(file);
  requireMatch(sha512Sri(bytes) === sri, `${name} 上传字节漂移`);
  const filename = `${name}-${version}.tgz`;
  const dist = { integrity: sri, shasum: material.shasum, tarball: `${handle.url}/${name}/-/${filename}` };
  return JSON.stringify({ _id: name, name, "dist-tags": { [tag]: version }, readme: "",
    versions: { [version]: { ...material.packageJson, _id: `${name}@${version}`, dist } },
    _attachments: { [filename]: { content_type: "application/octet-stream", data: bytes.toString("base64"), length: bytes.length } } });
}

const pending = "pending-verification";
const unknown = { result: pending, reason: "metadata-unavailable" };
const absent = { result: pending, reason: "not-visible" };

async function metadata(handle, pkg, old) {
  let doc;
  try {
    const response = await request(handle, pkg);
    if (response.status !== 200) {
      await response.body?.cancel();
      return response.status === 404 ? absent : unknown;
    }
    doc = await response.json();
  } catch {
    return unknown;
  }
  const { name, version, tag } = pkg;
  const tagVersion = doc?.["dist-tags"]?.[tag];
  const versions = doc?.versions;
  if (doc?.name !== name || !versions || typeof versions !== "object" || Array.isArray(versions)) return unknown;
  if (!Object.hasOwn(versions, version)) {
    // The sandbox may be empty or contain the exact pre-release baseline.
    if (tagVersion === old.version && versions[old.version]?.dist?.integrity === old.sri) return absent;
    return unknown;
  }
  const item = versions[version];
  const sri = item?.dist?.integrity;
  if (item?.name !== name || item.version !== version || typeof sri !== "string") return unknown;
  if (sri !== pkg.sri) return { result: "conflict", reason: "different-integrity", sri, tagVersion };
  if (typeof tagVersion !== "string") return unknown;
  if (tagVersion !== version) return { result: "conflict", reason: "wrong-tag", tagVersion };
  return { result: "confirmed", reason: "verified-integrity-and-tag", tagVersion };
}

// B2 handles are process-local. Leave the real network capability in the
// owner; restart the receipt/approval executor in a clean process each time.
// IPC only accepts a verb + package key, never a URL, path, body or callback.
function frozen({ pin, directory }) {
  requireMatch(directory === pin.directory, "非原演练目录");
  const bundle = readJson(path.join(directory, "frozen.json"));
  requireMatch(pin.binding === digest(bundle), "D2 原始输入漂移");
  return bundle;
}

async function serve(handle, input, { method, name }) {
  const bundle = frozen(input);
  requireMatch(Object.hasOwn(bundle.batch.packages, name), "请求不在本批");
  const pkg = bundle.batch.packages[name];
  if (method === "GET") return metadata(handle, pkg, bundle.baseline.packages[name]);
  requireMatch(method === "PUT" && input.approve.includes(name), "未经模拟审批");
  // Reopen after waits and pin the exact bytes before transmission.
  const { artifacts } = verify(bundle, input.confirmationDigest, input.registry);
  const body = uploadBody(handle, pkg, artifacts.find(p => p.name === name).file);
  try {
    const response = await request(handle, pkg, body);
    await response.text();
    if (response.ok) return "put-accepted";
    if (response.status === 403) return "put-refused";
  } catch { /* A lost response does not prove that no bytes arrived. */ }
  return "put-unknown";
}

async function exchange(method, name) {
  const response = once(process, "message");
  process.send({ method, name });
  const [reply] = await response;
  if (reply.error) throw new Error(reply.error);
  return reply.value;
}

async function run(input) {
  const { registry, directory, confirmationDigest, approve } = input;
  const bundle = frozen(input);
  const { baseline: sourceBaseline } = bundle;
  const { batch, snapshot, artifacts } = verify(bundle, confirmationDigest, registry);
  const journal = openJournal(directory, { batch, snapshot: snapshot.manifest, sourceBaseline });
  const { append, exposed, conflicts } = journal;
  requireMatch(Array.isArray(approve) && approve.every(n => typeof n === "string" && Object.hasOwn(batch.packages, n)),
    "模拟审批范围不在本批");
  const confirmed = new Set(); // Previous receipts never substitute for a live observation.

  async function observe(pkg, allowPut = false) {
    for (let attempt = 0; ; attempt++) {
      const obs = await exchange("GET", pkg.name);
      if (obs.reason === absent.reason && allowPut && !exposed.has(pkg.name)) return "upload";
      if (obs.result !== pending || attempt === 2) {
        append(pkg, obs.result, obs.reason, obs);
        return obs.result;
      }
      await delay(25 * (attempt + 1));
    }
  }

  // Recheck the live dependency closure immediately before releasing a consumer,
  // not merely at the beginning of a possibly interrupted batch.
  async function dependenciesReady(pkg, checked = new Set()) {
    for (const name of pkg.dependsOn) {
      if (checked.has(name)) continue;
      const dep = batch.packages[name];
      if (!confirmed.has(name) || !await dependenciesReady(dep, checked) || await observe(dep) !== "confirmed") {
        confirmed.delete(name);
        return false;
      }
      checked.add(name);
    }
    return true;
  }

  for (const { name } of artifacts) {
    const pkg = batch.packages[name];
    if (conflicts.has(name)) continue; // Never auto-repair a conflict or move a tag.
    if (pkg.dependsOn.some(dep => !confirmed.has(dep))) {
      append(pkg, pending, "dependency-not-confirmed");
      continue;
    }
    const approved = approve.includes(name);
    if (!approved && !exposed.has(name)) {
      append(pkg, "awaiting-approval", "simulated-review");
      continue;
    }
    if (!await dependenciesReady(pkg)) {
      append(pkg, pending, "dependency-not-confirmed");
      continue;
    }
    const result = await observe(pkg, approved);
    if (result === "confirmed") confirmed.add(name);
    if (result !== "upload") continue;
    if (!await dependenciesReady(pkg)) {
      append(pkg, pending, "dependency-not-confirmed");
      continue;
    }
    append(pkg, pending, "put-intent");
    append(pkg, pending, await exchange("PUT", name));
    if (await observe(pkg) === "confirmed") confirmed.add(name);
  }
  return { runnerPid: process.pid, exitCode: confirmed.size === artifacts.length ? 0 : 1, ...journal.result() };
}

if (import.meta.main && process.send) {
  const [input] = await once(process, "message");
  try { process.send({ result: await run(input) }); }
  catch (error) { process.send({ error: error.message }); }
  process.disconnect();
}

async function startRunner(handle, input) {
  const child = fork(new URL(import.meta.url), [], { env: {}, execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
  let reply, inFlight;
  child.on("message", message => {
    if (!message.method) { reply = message; return; }
    inFlight = serve(handle, input, message).then(value => ({ value }), e => ({ error: e.message }))
      .then(answer => { if (child.connected) child.send(answer, () => {}); });
  });
  const closed = once(child, "close");
  child.send(input);
  const [code] = await closed;
  await inFlight; // Do not drop the writer lock with an outstanding PUT on crash.
  requireMatch(code === 0 && reply?.result, reply?.error ?? "演练进程中断，须从回执复核");
  return reply.result;
}

// Approval simulator: explicitly list names for which a new PUT is allowed.
// Omission never authorizes transmission. A read-only retry can still reconcile
// a previous intent. Only an all-confirmed run returns exitCode 0.
export async function rehearse({ handle, registry, directory, confirmationDigest, approve = [], ...extra }) {
  try {
    requireMatch(!Object.keys(extra).length, "不接受额外上传或审批输入");
    const lock = `${target(handle, registry)}.lock`;
    try { fs.mkdirSync(lock); } catch (error) {
      if (error.code === "EEXIST") throw new Error("演练正在执行，拒绝并发重入");
      throw error;
    }
    try {
      const pin = readJson(target(handle, registry));
      return await startRunner(handle, { pin, registry, directory, confirmationDigest, approve: structuredClone(approve) });
    } finally { fs.rmdirSync(lock); }
  } catch (error) {
    throw Object.assign(new Error(error.message), { exitCode: error.exitCode === 77 ? 77 : 1 });
  }
}
