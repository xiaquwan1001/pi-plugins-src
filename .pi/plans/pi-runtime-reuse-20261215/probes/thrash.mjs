import fs from "node:fs";
const PKG = "/home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent";
const pi = await import(PKG + "/dist/index.js");
const agentDir = "/home/xuqianhui/.pi/agent";
const cwds = ["/home/xuqianhui/pi-plugins", "/home/xuqianhui/pi-hub-suite"];
const n = Number(process.argv[2] || 2);
const sameCwd = process.argv[3] === "same";
function pss() {
  const s = fs.readFileSync("/proc/self/smaps_rollup", "utf8");
  return +(Number((s.match(/^Pss:\s+(\d+)/m) || [])[1] || 0) / 1024).toFixed(1);
}
const rt = await pi.ModelRuntime.create();
const loaders = new Map();
for (let i = 0; i < n; i++) {
  const cwd = sameCwd ? cwds[0] : cwds[i % 2];
  let loader = loaders.get(cwd);
  let reused = true;
  if (!loader) {
    loader = new pi.DefaultResourceLoader({ cwd, agentDir, noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, additionalExtensionPaths: ["/tmp/probe-ext.ts"] });
    loaders.set(cwd, loader);
    reused = false;
  }
  const before = pss();
  if (!reused) await loader.reload();
  const { session } = await pi.createAgentSession({ cwd, agentDir, modelRuntime: rt, resourceLoader: loader, sessionManager: pi.SessionManager.inMemory() });
  await session.bindExtensions({ mode: "print", onError: (e) => console.log("bindErr", e.event) });
  console.log(JSON.stringify({ step: i, cwd: cwd.split("/").pop(), reusedLoader: reused, deltaPss: +(pss() - before).toFixed(1), totalPss: pss(), tools: session.getActiveToolNames().filter((t) => t === "probe_echo").length }));
}
