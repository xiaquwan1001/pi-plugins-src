// 单扩展边际 PSS 探针（与旧 probes/oneext.mjs 同口径，但接受任意绝对路径）。
// 用法：node probe-cost.mjs <入口文件绝对路径>
import fs from "node:fs";

// Subagent-child markers disable extension tools/modules; scrub so the reading is the real parent cost.
for (const k of [
  "PI_SUBAGENT_CHILD",
  "PI_SUBAGENT_DEPTH",
  "PI_SUBAGENT_PARENT_SESSION",
  "PI_FABRIC_DEPTH",
  "PI_FABRIC_AGENT_NAME",
  "PI_ASYNC_NATIVE_RUNNER",
]) delete process.env[k];

const PKG = "/home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent";
const H = "/home/xuqianhui/.pi/agent";
const ext = process.argv[2];
if (!ext) {
  console.error("usage: node probe-cost.mjs <extension-entry>");
  process.exit(2);
}
const pss = () => {
  const s = fs.readFileSync("/proc/self/smaps_rollup", "utf8");
  return +(Number((s.match(/^Pss:\s+(\d+)/m) || [])[1] || 0) / 1024).toFixed(1);
};
const pi = await import(PKG + "/dist/index.js");
const before = pss();
const loader = new pi.DefaultResourceLoader({
  cwd: "/home/xuqianhui/pi-plugins",
  agentDir: H,
  noExtensions: true,
  noSkills: true,
  noContextFiles: true,
  noPromptTemplates: true,
  additionalExtensionPaths: [ext],
});
await loader.reload();
const e = loader.getExtensions();
const after = pss();
console.log(JSON.stringify({ ext, base: before, after, marginalMB: +(after - before).toFixed(1), n: e.extensions.length, err: e.errors.length }));
