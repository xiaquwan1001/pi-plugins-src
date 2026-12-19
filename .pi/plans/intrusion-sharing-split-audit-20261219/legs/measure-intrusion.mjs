import { REV, listFiles, readRev, isSource } from "./measure-lib.mjs";
const files = listFiles().filter(isSource);
let intervals = 0, timeouts = 0, spawns = 0, fetches = 0, writeCalls = 0, handlers = 0, envReads = 0, listeners = 0;
const hookNames = new Set();
for (const f of files) {
  const s = readRev(REV, f);
  intervals += (s.match(/\bsetInterval\s*\(/g) || []).length;
  timeouts += (s.match(/\bsetTimeout\s*\(/g) || []).length;
  spawns += (s.match(/\b(spawn|execFile|execFileSync|execSync|fork)\s*\(/g) || []).length;
  fetches += (s.match(/\bfetch\s*\(/g) || []).length;
  writeCalls += (s.match(/\b(writeFile|writeFileSync|writeJsonAtomic|writeFileAtomic|appendFile|appendFileSync|mkdir|mkdirSync|renameSync|rename|unlinkSync|unlink|rmSync)\s*\(/g) || []).length;
  envReads += (s.match(/process\.env\.[A-Z0-9_]+/g) || []).length;
  const re = /\.on\s*\(\s*["']([a-z_]+)["']/g;
  let m;
  while ((m = re.exec(s))) { handlers++; hookNames.add(m[1]); }
}
console.log(JSON.stringify({ rev: REV, sourceFiles: files.length, intervals, timeouts, spawns, fetches, writeCalls, envReads, handlers, hookNames: [...hookNames].sort() }, null, 2));
