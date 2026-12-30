import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { importBaseline } from "../../scripts/release/baseline.mjs";
import { prepareCandidate, FINAL_CHECKS } from "../../scripts/release/freeze.mjs";
import { buildPlan } from "../../scripts/release/plan.mjs";
import { validateRecordSet } from "../../scripts/release/records.mjs";
import { activeChildProcesses, registryInfo, sha512Sri, startRegistry, stopRegistry } from "../../scripts/release/registry/index.mjs";
import { beginRehearsal, rehearse } from "../../scripts/release/rehearse.mjs";
import { buildSnapshot } from "../../scripts/release/snapshot.mjs";
import { validateBatch } from "../../scripts/release/validate-batch.mjs";

const kit = "sample-kit", app = "sample-app", outside = "outside-reader";
const both = [kit, app], version = "1.0.0", next = "1.0.1";
const baselineId = "baseline-rehearsal";
const legacy = "export const legacy = n => 'item:' + n;";
const source = (dep, method) => `import {${method} as call} from '${dep}'; export const format = n => call(n);`;
const pkg = (name, dep) => ({ name, version, type: "module", exports: "./index.mjs",
  ...(dep && { dependencies: { [dep]: `>=${version}` } }) });
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));

function repo(base, id) {
  const root = path.join(base, id);
  fs.mkdirSync(root);
  const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Test",
    "-c", "user.email=local-only", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "--quiet", "--template=");
  function commit(files) {
    for (const [relative, content] of Object.entries(files)) {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
    }
    git("add", "--", ...Object.keys(files));
    git("commit", "--quiet", "-m", "isolated rehearsal");
    return git("rev-parse", "HEAD");
  }
  const pack = files => buildSnapshot({ root, ref: commit(files), baselineId, snapshotRoot: path.join(base, "snapshots") });
  return { root, pack, commit };
}

// B2 target first. Independent old reader is in the original baseline BEFORE
// planning; D2 uses separate B2 instances for actual installs, ci and upgrades.
async function fixture(t) {
  assert.ok(Object.values(os.networkInterfaces()).flat().every(i => i.internal), "requires loopback-only sandbox");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "d3-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const handle = await startRegistry();
  t.after(async () => {
    const stopped = await stopRegistry(handle);
    assert.ok(stopped.portReleased && !fs.existsSync(handle.instanceRoot));
    assert.equal(activeChildProcesses().length, 0);
    console.log("B2 stopped", handle.url, "requests", stopped.requests.length);
  });
  const registry = handle.url, target = { registry, tag: "latest" };
  const { root, pack, commit } = repo(base, "project");
  const old = await pack({ "package.json": { private: true, workspaces: ["lib", "feature"] },
    "lib/package.json": pkg(kit), "lib/index.mjs": legacy,
    "feature/package.json": pkg(app, kit), "feature/index.mjs": source(kit, "legacy") });
  const reader = await repo(base, "external").pack({ "package.json": { private: true, workspaces: ["reader"] },
    "reader/package.json": pkg(outside, app), "reader/index.mjs": source(app, "format") });
  const baselineFiles = {};
  const baseline = importBaseline([old, reader].flatMap(s => Object.values(s.manifest.packages).map(({ name, sri, artifact }) => {
    baselineFiles[name] = path.join(s.snapshotDir, artifact);
    return { name, version, sri, sourceCommit: s.manifest.source.commit, ...target };
  })), { baselineId });
  const dev = await pack({ "lib/index.mjs": `${legacy}\nexport const format = legacy;`, "feature/index.mjs": source(kit, "format") });
  const options = { root, ref: dev.manifest.source.commit, baseline, baselineSnapshotDir: old.snapshotDir,
    snapshotDir: dev.snapshotDir, intents: { [app]: { requiresNewApi: { [kit]: "batch" } } } };
  const plan = buildPlan(options);
  assert.deepEqual(plan.order, both);
  const candidate = await prepareCandidate({ ...options, ...target, planId: plan.planId });
  t.after(() => fs.rmSync(candidate.directory, { recursive: true, force: true }));
  const probe = { method: "format", args: [7], expected: "item:7" };
  const result = await validateBatch({ candidate, candidateId: candidate.candidateId, baseline, baselineFiles,
    probes: { [outside]: probe, [app]: probe, [kit]: probe } });
  assert.deepEqual(result.artifacts.map(p => p.name), both);
  for (const name of FINAL_CHECKS) assert.ok(result.acceptance.checks[name].evidence.rows.length);
  const directory = path.join(base, "receipts");
  const confirmation = path.join(base, "independent-review");
  fs.writeFileSync(confirmation, result.confirmationDigest, { mode: 0o600, flag: "wx" });
  const resume = () => ({ handle, registry, directory, confirmationDigest: fs.readFileSync(confirmation, "utf8") });
  const input = { ...resume(), result, baseline, candidate };
  const publicTarget = "https://registry.npmjs.org/";
  assert.throws(() => beginRehearsal({ ...input, registry: publicTarget }), /回环/);
  assert.throws(() => beginRehearsal({ ...input, result: structuredClone(result) }), /实测/);
  assert.throws(() => beginRehearsal({ ...input, candidate: { ...candidate, snapshotDir: dev.snapshotDir } }), /原快照/);
  const batchId = beginRehearsal(input);
  assert.throws(() => beginRehearsal({ ...input, directory: path.join(base, "other") }), /独立/);
  await assert.rejects(rehearse({ ...resume(), registry: publicTarget }), /回环/);
  await assert.rejects(rehearse({ ...resume(), confirmationDigest: "wrong" }), /确认/);
  await assert.rejects(rehearse({ ...resume(), approve: [outside] }), /范围/);
  const frozen = path.join(directory, "frozen.json"), journal = path.join(directory, "journal.json");
  const { batch } = read(frozen);
  assert.deepEqual(read(frozen).acceptance, result.acceptance);
  assert.equal(batch.batchId, batchId);
  assert.deepEqual(batch.packages[app].dependsOn, [kit]);
  assert.equal(registryInfo(handle).requests.length, 0);
  console.log("D2 sealed", registry, batchId, batch.commit, batch.snapshotId, ...batch.acceptance.evidence);
  for (const p of Object.values(batch.packages)) console.log("original", p.name, p.version, p.sri);
  const later = () => commit({ "lib/index.mjs": "throw Error('not in the reviewed batch')" });
  return { ...audit(t, handle, resume, result.artifacts, journal), resume, frozen, journal, batch, baseline, later,
    original: result.artifacts[0].file, snapshot: read(path.join(candidate.snapshotDir, "manifest.json")) };
}

// Test-only transport faults. Successful uploads ALWAYS reach Verdaccio; never
// synthesize a successful response or a matching observation. Check assertions
// outside the fetch wrapper (the runner correctly treats throws as ambiguous).
function audit(t, handle, resume, artifacts, journal) {
  const real = globalThis.fetch;
  const calls = [], runners = new Set();
  let fault, attempt = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { method, body, redirect } = options;
    const name = new URL(url).pathname.slice(1);
    const event = { name, url, method, redirect };
    calls.push(event);
    if (body) {
      event.intent = read(journal).receipts.at(-1).packages[name]?.reason;
      const attachment = Object.values(JSON.parse(body)._attachments)[0];
      event.sri = sha512Sri(Buffer.from(attachment.data, "base64"));
    }
    const action = fault?.(method, name);
    event.action = action;
    if (action === "refuse") return new Response(null, { status: 403 });
    if (action === "timeout") throw new DOMException("simulated timeout", "TimeoutError");
    event.sent = true;
    const response = await real(url, options);
    if (!action) return response;
    if (action === "lost") {
      await response.text();
      throw new Error("simulated lost response");
    }
    if (action === "redirect") {
      await response.text();
      return Response.redirect(`${handle.url}/must-not-follow`);
    }
    const doc = await response.json();
    if (action === "wrong-tag") doc["dist-tags"].latest = version;
    if (action === "wrong-sri") doc.versions[next].dist.integrity = sha512Sri(Buffer.from("different"));
    return Response.json(doc);
  });
  async function run(approve, simulate) {
    const start = calls.length, before = registryInfo(handle).requests.length;
    fault = simulate;
    attempt++;
    const state = await rehearse({ ...resume(), approve });
    assert.ok(Number.isInteger(state.runnerPid) && state.runnerPid !== process.pid && !runners.has(state.runnerPid));
    runners.add(state.runnerPid);
    console.log("runner", attempt, "exited", state.runnerPid);
    const requests = registryInfo(handle).requests.slice(before), events = calls.slice(start);
    assert.deepEqual(requests.map(r => [r.method, r.path]), events.filter(e => e.sent).map(e => [e.method, `/${e.name}`]));
    let index = 0;
    for (const e of events) {
      assert.ok(both.includes(e.name) && ["GET", "PUT"].includes(e.method));
      assert.equal(e.url, `${handle.url}/${e.name}`);
      assert.equal(e.redirect, "error");
      const req = e.sent && requests[index++];
      if (req) assert.equal(req.remoteAddress, "127.0.0.1");
      if (e.method === "PUT") {
        assert.equal(e.intent, "put-intent");
        assert.equal(e.sri, artifacts.find(p => p.name === e.name).sri);
        if (req) assert.ok(req.statusCode >= 200 && req.statusCode < 300);
      }
      console.log("D3", attempt, e.method, e.url, req ? req.statusCode : "not-sent", e.action ?? "", e.sri ?? "");
    }
    assert.deepEqual(read(journal).baseline, state.baseline);
    assert.deepEqual(read(journal).receipts, state.receipts);
    console.log("result", attempt, state.exitCode, ...both.map(n => `${n}:${state.packages[n].result}/${state.packages[n].reason}`));
    return { ...state, events, puts: events.filter(e => e.method === "PUT").map(e => e.name) };
  }
  return { run };
}

test("D3: measured originals, approval, ambiguous PUT, consumer refusal, restart and live drift", async t => {
  const { run, resume, later, baseline, batch, snapshot, frozen, journal, original } = await fixture(t);
  const wait = await run([]);
  assert.equal(wait.exitCode, 1);
  assert.equal(wait.packages[kit].result, "awaiting-approval");
  assert.equal(wait.packages[app].reason, "dependency-not-confirmed");
  assert.deepEqual(wait.events, []);
  assert.deepEqual(wait.baseline, baseline);
  assert.notEqual(later(), batch.commit);

  let uploaded = false, concurrent;
  const lost = await run(both, (method, name) => {
    if (method === "PUT" && name === kit) {
      uploaded = true;
      concurrent = assert.rejects(rehearse({ ...resume(), approve: both }), /并发重入/);
      return "lost";
    }
    if (uploaded) return "timeout";
  });
  assert.ok(concurrent);
  await concurrent;
  assert.equal(lost.exitCode, 1);
  assert.deepEqual(lost.puts, [kit]);
  assert.equal(lost.events.filter(e => e.action === "timeout").length, 3);
  assert.equal(lost.packages[kit].result, "pending-verification");
  assert.equal(lost.packages[app].reason, "dependency-not-confirmed");
  assert.deepEqual(lost.baseline, baseline);

  const refused = await run(both, (method, name) => method === "PUT" && name === app ? "refuse" : null);
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.events[0].method, "GET");
  assert.deepEqual(refused.puts, [app]);
  assert.equal(refused.packages[kit].result, "confirmed");
  assert.equal(refused.baseline.packages[kit].sourceCommit, batch.commit);
  assert.equal(refused.baseline.packages[kit].version, next);
  assert.equal(refused.baseline.packages[app].version, version);
  assert.ok(refused.receipts.some(r => r.packages[app]?.reason === "put-refused"));

  const finished = await run(both, method => method === "PUT" ? "lost" : null);
  assert.equal(finished.exitCode, 0);
  assert.deepEqual(finished.puts, [app]);
  assert.equal(finished.baseline.packages[app].version, next);
  assert.deepEqual(finished.baseline.packages[outside], baseline.packages[outside]);
  assert.equal(finished.baseline.packages[app].sri, batch.packages[app].sri);
  assert.deepEqual(finished.receipts.slice(0, refused.receipts.length), refused.receipts);
  validateRecordSet([baseline, snapshot, batch, ...finished.receipts]);
  const check = await run([]);
  assert.equal(check.exitCode, 0);
  assert.deepEqual(check.baseline, finished.baseline);
  assert.ok(check.events.length >= 2 && check.events.every(e => e.method === "GET"));

  const drift = await run(both, (_, name) => name === kit ? "wrong-tag" : null);
  assert.equal(drift.exitCode, 1);
  assert.equal(drift.packages[kit].result, "conflict");
  assert.equal(drift.packages[kit].reason, "wrong-tag");
  assert.equal(drift.packages[app].reason, "dependency-not-confirmed");
  assert.deepEqual(drift.puts, []);
  assert.deepEqual(drift.baseline, check.baseline);
  assert.equal((await run(both)).exitCode, 1);

  const requestCount = () => registryInfo(resume().handle).requests.length;
  const before = requestCount();
  for (const [file, change] of [[frozen, x => x.acceptance.checks.install.evidence.rows.pop()],
    [frozen, x => x.baseline.packages[kit].version = next], [frozen, x => x.candidate.snapshotDir = "/tmp"],
    [journal, x => x.receipts.pop()], [journal, x => x.baseline.packages[kit].version = version]]) {
    const bytes = fs.readFileSync(file), record = read(file);
    change(record);
    fs.writeFileSync(file, JSON.stringify(record));
    await assert.rejects(rehearse({ ...resume(), approve: both }), /漂移/);
    fs.writeFileSync(file, bytes);
  }
  fs.chmodSync(original, 0o600);
  fs.appendFileSync(original, "changed");
  await assert.rejects(rehearse({ ...resume(), approve: both }), /摘要不符/);
  assert.equal(requestCount(), before);
});

test("D3: metadata only, same version but different SRI blocks an unshipped dependent", async t => {
  const { run, baseline } = await fixture(t);
  const first = await run([kit]);
  assert.equal(first.exitCode, 1);
  assert.deepEqual(first.puts, [kit]);
  assert.equal(first.packages[app].result, "awaiting-approval");
  let lookups = 0;
  const collision = await run(both, (method, name) => method === "GET" && name === kit && ++lookups === 2 ? "wrong-sri" : null);
  assert.equal(collision.exitCode, 1);
  assert.deepEqual(collision.puts, []);
  assert.equal(collision.packages[kit].result, "conflict");
  assert.equal(collision.packages[kit].reason, "different-integrity");
  assert.notEqual(collision.packages[kit].sri, first.baseline.packages[kit].sri);
  assert.deepEqual(collision.baseline, first.baseline);
  assert.deepEqual(collision.baseline.packages[app], baseline.packages[app]);
});

test("D3: no upload after redirect, no blind retry even after repeated 404", async t => {
  const { run, baseline } = await fixture(t);
  const redirect = await run(both, () => "redirect");
  assert.equal(redirect.exitCode, 1);
  assert.deepEqual(redirect.puts, []);
  assert.equal(redirect.events.length, 3);
  const timeout = await run(both, method => method === "PUT" ? "timeout" : null);
  assert.equal(timeout.exitCode, 1);
  assert.deepEqual(timeout.puts, [kit]);
  assert.equal(timeout.packages[kit].result, "pending-verification");
  const retry = await run(both);
  assert.equal(retry.exitCode, 1);
  assert.equal(retry.events.length, 3);
  assert.ok(retry.events.every(e => e.name === kit && e.method === "GET"));
  assert.deepEqual(retry.baseline, baseline);
});
