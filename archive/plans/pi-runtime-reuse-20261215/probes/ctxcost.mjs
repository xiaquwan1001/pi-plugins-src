import fs from "node:fs";
const PKG = "/home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent";
function pss() {
  const s = fs.readFileSync("/proc/self/smaps_rollup", "utf8");
  return +(Number((s.match(/^Pss:\s+(\d+)/m) || [])[1] || 0) / 1024).toFixed(1);
}
const pi = await import(PKG + "/dist/index.js");
const base = pss();
const files = process.argv.slice(2);
for (const f of files) {
  const before = pss();
  const sm = pi.SessionManager.open(f);
  const msgs = sm.getEntries?.() ?? [];
  const after = pss();
  console.log(JSON.stringify({ file: f.split("/").pop().slice(0, 40), sizeMB: +(fs.statSync(f).size / 1048576).toFixed(1), marginalMB: +(after - before).toFixed(1), entries: Array.isArray(msgs) ? msgs.length : "?" }));
  sm.dispose?.();
}
console.log("base=" + base);
