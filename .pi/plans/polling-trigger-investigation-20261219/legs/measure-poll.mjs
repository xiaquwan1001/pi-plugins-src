import { execFileSync } from "node:child_process";
const REV = process.env.AUDIT_BASE || "68977aa58a4933d795f7218eb15eec1ca6ee0bcd";
const REPO = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const git = (a) => execFileSync("git", ["-C", REPO, ...a], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const all = git(["ls-tree", "-r", "--name-only", REV]).split("\n").filter(Boolean);
const src = all.filter((p) => /\.(ts|mjs|cjs|js)$/.test(p) && !/\.d\.(ts|mts)$/.test(p) && !/(^|\/)(node_modules|archive|dist|test|tests)\//.test(p));
let intervals = 0, timeouts = 0, timerUnits = 0, pollMentions = 0;
const sites = [];
for (const f of src) {
  const s = git(["show", `${REV}:${f}`]);
  s.split("\n").forEach((l, i) => {
    if (/\bsetInterval\s*\(/.test(l)) { intervals++; sites.push({ f, line: i + 1, kind: "interval" }); }
    if (/\bsetTimeout\s*\(/.test(l)) { timeouts++; sites.push({ f, line: i + 1, kind: "timeout" }); }
    if (/POLL_MS|POLL_INTERVAL|pollMs|轮询|poll loop|setInterval/i.test(l)) pollMentions++;
  });
}
for (const f of all) if (/\/systemd\/.*\.timer$/.test(f)) timerUnits++;
console.log(JSON.stringify({ rev: REV, sourceFiles: src.length, intervals, timeouts, timerUnits, pollMentions, sites }, null, 2));
