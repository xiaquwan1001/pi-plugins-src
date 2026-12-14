// 探针 v2：一个 node 宿主 + N 个会话（各自 cwd / ResourceLoader），对比 N 个独立 pi 进程
import fs from "node:fs";

const PKG = "/home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent";

function snap(label) {
  const s = fs.readFileSync("/proc/self/smaps_rollup", "utf8");
  const get = (k) => Number((s.match(new RegExp("^" + k + ":\\s+(\\d+)", "m")) || [])[1] || 0);
  const row = { label, Pss: +(get("Pss") / 1024).toFixed(1), PrivDirty: +(get("Private_Dirty") / 1024).toFixed(1), SharedClean: +(get("Shared_Clean") / 1024).toFixed(1) };
  console.log(JSON.stringify(row));
  return row;
}

const n = Number(process.argv[2] || 1);
const useLoader = process.argv[3] === "loader";
const cwds = ["/home/xuqianhui/pi-plugins", "/home/xuqianhui/pi-hub-suite", "/home/xuqianhui/host-budget", "/home/xuqianhui/Median"];
const agentDir = "/home/xuqianhui/.pi/agent";

snap("boot");
const pi = await import(PKG + "/dist/index.js");
snap("import-sdk");
if (!useLoader) {
  for (let i = 0; i < n; i++) {
    const { session } = await pi.createAgentSession({ cwd: cwds[i % cwds.length], sessionManager: pi.SessionManager.inMemory() });
    snap("session" + (i + 1) + ":" + cwds[i % cwds.length].split("/").pop());
  }
  process.exit(0);
}
// 共享 ModelRuntime + SettingsManager（pi-subagents 的做法），每会话一个 ResourceLoader（cwd 不同）
const runtime = await pi.ModelRuntime.create();
snap("model-runtime");
const loaders = [];
for (let i = 0; i < n; i++) {
  const cwd = cwds[i % cwds.length];
  const loader = new pi.DefaultResourceLoader({ cwd, agentDir, noExtensions: !!process.env.NOEXT, noSkills: !!process.env.NOSKILL, noContextFiles: !!process.env.NOCTX, noPromptTemplates: !!process.env.NOPROMPT });
  await loader.reload();
  loaders.push(loader);
  const ext = loader.getExtensions();
  snap("loader" + (i + 1) + ":" + cwd.split("/").pop() + " ext=" + ext.extensions.length + " err=" + ext.errors.length);
  const { session } = await pi.createAgentSession({ cwd, agentDir, modelRuntime: runtime, resourceLoader: loader, sessionManager: pi.SessionManager.inMemory() });
  await session.bindExtensions({ mode: "print", onError: (e) => console.error("bindErr", e.extensionPath, e.event, String(e.error).slice(0, 120)) });
  snap("session" + (i + 1));
}
snap("final");
process.exit(0);
