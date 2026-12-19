import { REV, listFiles, readRev, isSource, workspaces } from "./measure-lib.mjs";
const tsv = readRev(REV, ".pi/responsibility/registration.tsv").split("\n").filter((l) => l && !l.startsWith("#"));
const rows = tsv.map((l) => l.split("\t"));
const kind = {};
const seen = new Map();
for (const r of rows) {
  const k = r[2], name = r[3];
  kind[k] = (kind[k] || 0) + 1;
  if (!["event", "none"].includes(k)) {
    const key = `${k}\t${name}`;
    seen.set(key, (seen.get(key) || 0) + 1);
  }
}
const dupSurface = [...seen.values()].filter((n) => n > 1).length;
const ws = new Set(workspaces());
const files = listFiles().filter((p) => ws.has(p.split("/")[0]) && isSource(p));
let registerToolCalls = 0;
const toolNames = new Map();
const providerSymbols = new Set();
const commandNames = new Map();
for (const f of files) {
  const s = readRev(REV, f);
  registerToolCalls += (s.match(/\bregisterTool\s*\(/g) || []).length;
  for (const m of s.matchAll(/registerTool\s*\(\s*\{?\s*(?:name\s*:\s*)?["']([A-Za-z0-9_.-]+)["']/g)) toolNames.set(m[1], (toolNames.get(m[1]) || 0) + 1);
  for (const m of s.matchAll(/Symbol\.for\s*\(\s*["']([^"']+)["']/g)) providerSymbols.add(m[1]);
  for (const m of s.matchAll(/registerCommand\s*\(\s*["']([A-Za-z0-9_.-]+)["']/g)) commandNames.set(m[1], (commandNames.get(m[1]) || 0) + 1);
}
console.log(JSON.stringify({ rev: REV, regRows: rows.length, kind, dupSurface, registerToolCalls, registerToolUnique: toolNames.size, registerCommandCalls: commandNames.size, providerSymbols: [...providerSymbols].sort() }, null, 2));
