import fs from "node:fs";
const PKG = "/home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent";
const pi = await import(PKG + "/dist/index.js");
const agentDir = "/home/xuqianhui/.pi/agent";
const cwds = ["/home/xuqianhui/pi-plugins", "/home/xuqianhui/pi-hub-suite"];
function pss() {
  const s = fs.readFileSync("/proc/self/smaps_rollup", "utf8");
  return +(Number((s.match(/^Pss:\s+(\d+)/m) || [])[1] || 0) / 1024).toFixed(1);
}
const loaders = cwds.map((cwd) => new pi.DefaultResourceLoader({ cwd, agentDir, noSkills: true, noContextFiles: true, noPromptTemplates: true, additionalExtensionPaths: ["/tmp/probe-ext.ts"] }));
for (let i = 0; i < loaders.length; i++) await loaders[i].reload();
console.log(JSON.stringify({ base: pss(), moduleLoads: globalThis.__probeModuleLoads, factoryCalls: globalThis.__probeFactoryCalls }));
for (let round = 0; round < 3; round++) {
  for (let i = 0; i < loaders.length; i++) {
    await loaders[i].reload();
    console.log(JSON.stringify({ round, cwd: cwds[i].split("/").pop(), pss: pss(), moduleLoads: globalThis.__probeModuleLoads, factoryCalls: globalThis.__probeFactoryCalls }));
  }
}
