import { REV, listFiles, readRev, isSource, workspaces } from "./measure-lib.mjs";
const ws = workspaces();
const allWs = new Set(ws);
const files = listFiles().filter((p) => ws.some((w) => p.startsWith(w + "/")) && isSource(p));
let sourceLines = 0, bigFiles = 0, barrelFiles = 0, crossPkgImports = 0;
let largest = { lines: 0, path: "" };
const perPkg = {};
const impRe = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;
for (const f of files) {
  const s = readRev(REV, f);
  const lines = s.split("\n").length;
  sourceLines += lines;
  const pkg = ws.find((w) => f.startsWith(w + "/")) || "?";
  perPkg[pkg] = (perPkg[pkg] || 0) + lines;
  if (lines > largest.lines) largest = { lines, path: f };
  if (lines > 600) bigFiles++;
  const code = s.split("\n").filter((l) => { const t = l.trim(); return t && !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*"); });
  const hasLogic = code.some((l) => /\b(function|const|let|class|if|for|while|switch|return)\b/.test(l) && !/^\s*(import|export)\b/.test(l));
  if (!hasLogic && /export/.test(s)) barrelFiles++;
  for (const m of s.matchAll(impRe)) if (allWs.has(m[1]) && m[1] !== pkg) crossPkgImports++;
}
console.log(JSON.stringify({ rev: REV, workspaces: ws.length, sourceFiles: files.length, sourceLines, crossPkgImports, bigFiles, barrelFiles, largest }, null, 2));
