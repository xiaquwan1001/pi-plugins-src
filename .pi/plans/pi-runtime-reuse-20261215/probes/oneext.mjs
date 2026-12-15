import fs from "node:fs";
const PKG = "/home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent";
const H = "/home/xuqianhui/";
const rel = process.argv[2];
function pss() { const s = fs.readFileSync("/proc/self/smaps_rollup", "utf8"); return +(Number((s.match(/^Pss:\s+(\d+)/m) || [])[1] || 0) / 1024).toFixed(1); }
const pi = await import(PKG + "/dist/index.js");
const before = pss();
const loader = new pi.DefaultResourceLoader({ cwd: "/home/xuqianhui/pi-plugins", agentDir: H + ".pi/agent", noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, additionalExtensionPaths: [H + rel] });
await loader.reload();
const e = loader.getExtensions();
console.log(JSON.stringify({ ext: rel.split("/").slice(-1)[0], base: before, marginalMB: +(pss() - before).toFixed(1), n: e.extensions.length, err: e.errors.length }));
