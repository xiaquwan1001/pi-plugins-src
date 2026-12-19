import { execFileSync } from "node:child_process";
export const REV = process.env.AUDIT_BASE || "68977aa58a4933d795f7218eb15eec1ca6ee0bcd";
const REPO_ROOT = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
export function git(args, opts = {}) {
  return execFileSync("git", ["-C", REPO_ROOT, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
}
export function listFiles(rev = REV) {
  return git(["ls-tree", "-r", "--name-only", rev]).split("\n").filter(Boolean);
}
export function readRev(rev, path) {
  return git(["show", `${rev}:${path}`]);
}
export function workspaces(rev = REV) {
  const pkg = JSON.parse(readRev(rev, "package.json"));
  return pkg.workspaces || [];
}
export function isSource(p) {
  if (!/\.(ts|mjs|cjs|js)$/.test(p)) return false;
  if (/\.d\.(ts|mts)$/.test(p)) return false;
  if (/(^|\/)(node_modules|archive|dist|test|tests)\//.test(p)) return false;
  return true;
}
export function workspaceOf(path, wsList) {
  return wsList.find((w) => path === w || path.startsWith(w + "/")) || null;
}
