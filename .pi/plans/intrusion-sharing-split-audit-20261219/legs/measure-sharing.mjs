import { REV, listFiles, readRev, isSource, workspaces } from "./measure-lib.mjs";
const ws = workspaces();
const allWs = new Set(ws);
const files = listFiles().filter((p) => ws.some((w) => p.startsWith(w + "/")) && isSource(p));
let kitImports = 0, kitFiles = 0, internalDeps = 0, pkgWithInternalDeps = 0, crossWsImports = 0;
const impRe = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;
for (const w of ws) {
  let pkg;
  try { pkg = JSON.parse(readRev(REV, `${w}/package.json`)); } catch { continue; }
  const deps = { ...(pkg.dependencies || {}) };
  let has = 0;
  for (const d of Object.keys(deps)) if (allWs.has(d)) { internalDeps++; has++; }
  if (has) pkgWithInternalDeps++;
}
const baseNames = new Map();
for (const f of files) {
  const s = readRev(REV, f);
  if (s.includes("pi-plugin-kit")) kitFiles++;
  kitImports += (s.match(/["']pi-plugin-kit(?:\/[^"']*)?["']/g) || []).length;
  for (const m of s.matchAll(impRe)) if (allWs.has(m[1])) crossWsImports++;
  const bn = f.split("/").pop();
  baseNames.set(bn, (baseNames.get(bn) || 0) + 1);
}
const duplicateBasenames = [...baseNames.values()].filter((n) => n > 1).length;
console.log(JSON.stringify({ rev: REV, workspaces: ws.length, sourceFiles: files.length, kitImports, kitFiles, internalDeps, pkgWithInternalDeps, crossWsImports, duplicateBasenames }, null, 2));
