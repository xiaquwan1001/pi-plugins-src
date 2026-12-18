import fs from "node:fs";
const PKG = "/home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent";
const agentDir = "/home/xuqianhui/.pi/agent";
const H = "/home/xuqianhui/";
const paths = [
  "pi-plugins/context-meter/extensions/pi-context-readout.ts",
  "pi-plugins/pi-agent-handoff/extensions/pi-agent-handoff.ts",
  "pi-plugins/pi-auto/extensions/pi-auto.ts",
  "pi-plugins/pi-undo/extensions/undo.ts",
  "pi-plugins/pi-mailbox/index.ts",
  "pi-plugins/web-search/index.ts",
  "pi-plugins/pi-file-write-guard/extensions/write-guard.ts",
  "pi-plugins/pi-session-integrity/extensions/session-guard.ts",
  ".pi/agent/npm/node_modules/@pi-archimedes/sudo/src/index.ts",
  "pi-plugins/pi-reload-queue/extensions/pi-reload-queue.ts",
  ".pi/agent/git/github.com/nicobailon/pi-subagents/index.ts",
  "pi-plugins/pi-peer-agent/extensions/pi-peer-agent.ts",
];
function pss() {
  const s = fs.readFileSync("/proc/self/smaps_rollup", "utf8");
  return +(Number((s.match(/^Pss:\s+(\d+)/m) || [])[1] || 0) / 1024).toFixed(1);
}
const pi = await import(PKG + "/dist/index.js");
const base = pss();
const out = [];
for (const rel of paths) {
  const loader = new pi.DefaultResourceLoader({ cwd: "/home/xuqianhui/pi-plugins", agentDir, noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, additionalExtensionPaths: [H + rel] });
  const before = pss();
  await loader.reload();
  const e = loader.getExtensions();
  out.push({ ext: rel.split("/").slice(-1)[0], marginalMB: +(pss() - before).toFixed(1), n: e.extensions.length, err: e.errors.length });
}
console.log("base(sdk import)=" + base + "MB");
for (const r of out) console.log(JSON.stringify(r));
