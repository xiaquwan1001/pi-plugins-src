// lane A2 — real 12-extension set, 4 distinct cwds, one ResourceLoader + in-memory AgentSession each.
// Usage: node probe-4cwd.mjs <pi-coding-agent package root>
// Prints per-step JSON lines; the LAST line is a summary JSON with finalPss, err and moduleLoads.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Scrub subagent-child markers: extensions disable tools/heavy modules when PI_SUBAGENT_CHILD=1 etc.
// (running this probe from inside a subagent measured 137 MB instead of the real ~219 MB).
for (const k of [
  "PI_SUBAGENT_CHILD",
  "PI_SUBAGENT_DEPTH",
  "PI_SUBAGENT_PARENT_SESSION",
  "PI_FABRIC_DEPTH",
  "PI_FABRIC_AGENT_NAME",
  "PI_ASYNC_NATIVE_RUNNER",
]) delete process.env[k];

// Re-exec with --expose-gc so the final PSS is taken after a full GC (less noise).
if (!process.env.PROBE_4CWD_GC && typeof globalThis.gc !== "function") {
  const r = spawnSync(
    process.execPath,
    ["--expose-gc", fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { stdio: "inherit", env: { ...process.env, PROBE_4CWD_GC: "1" } },
  );
  process.exit(r.status ?? 1);
}

const PKG = path.resolve(process.argv[2] || "/home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent");
const agentDir = "/home/xuqianhui/.pi/agent";
const cwds = [
  "/home/xuqianhui/pi-plugins",
  "/home/xuqianhui/pi-hub-suite",
  "/home/xuqianhui/host-budget",
  "/home/xuqianhui/Median",
];

function pss() {
  const s = fs.readFileSync("/proc/self/smaps_rollup", "utf8");
  return +(Number((s.match(/^Pss:\s+(\d+)/m) || [])[1] || 0) / 1024).toFixed(1);
}

function step(label, extra = {}) {
  const row = { step: label, pss: pss(), ...extra };
  console.log(JSON.stringify(row));
  return row;
}

step("boot");
const pi = await import(PKG + "/dist/index.js");
step("import-sdk");

const runtime = await pi.ModelRuntime.create();
step("model-runtime");

let extTotal = 0;
let errTotal = 0;
const perCwd = [];
const sessions = [];
for (const cwd of cwds) {
  const loader = new pi.DefaultResourceLoader({ cwd, agentDir });
  await loader.reload();
  const ext = loader.getExtensions();
  const nExt = ext.extensions.length;
  const nErr = ext.errors.length;
  extTotal += nExt;
  errTotal += nErr;
  perCwd.push({ cwd: cwd.split("/").pop(), extensions: nExt, errors: nErr });
  step("loader:" + cwd.split("/").pop(), { extensions: nExt, errors: nErr });

  const { session } = await pi.createAgentSession({
    cwd,
    agentDir,
    modelRuntime: runtime,
    resourceLoader: loader,
    sessionManager: pi.SessionManager.inMemory(),
  });
  await session.bindExtensions({
    mode: "print",
    onError: (e) => console.error("bindErr", e.extensionPath, e.event, String(e.error).slice(0, 120)),
  });
  sessions.push({ session, loader, cwd });
  step("session:" + cwd.split("/").pop(), {
    activeTools: session.getActiveToolNames().length,
  });
}

// Settle: force GC a few times and take the minimum PSS sample to cut GC-timing noise.
let finalPss = Infinity;
let finalPrivDirty = Infinity;
for (let i = 0; i < 5; i++) {
  if (typeof globalThis.gc === "function") globalThis.gc();
  await new Promise((r) => setTimeout(r, 30));
  const s = fs.readFileSync("/proc/self/smaps_rollup", "utf8");
  const g = (k) => Number((s.match(new RegExp("^" + k + ":\\s+(\\d+)", "m")) || [])[1] || 0);
  finalPss = Math.min(finalPss, +(g("Pss") / 1024).toFixed(1));
  finalPrivDirty = Math.min(finalPrivDirty, +(g("Private_Dirty") / 1024).toFixed(1));
}
const summary = {
  pkg: PKG,
  cwds: perCwd,
  extensionsTotal: extTotal,
  err: errTotal,
  finalPss,
  finalPrivDirty,
};
console.log(JSON.stringify(summary));
process.exit(0);
