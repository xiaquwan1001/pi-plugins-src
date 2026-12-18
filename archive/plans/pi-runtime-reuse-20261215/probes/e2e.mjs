// 端到端：同进程两个 AgentSession 并发跑一回合，验证会话文件互不干扰 + 内存读数
import fs from "node:fs";
const PKG = "/home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent";
const agentDir = "/home/xuqianhui/.pi/agent";
const cwd = "/home/xuqianhui/pi-plugins";
const dir = "/tmp/probe-sessions";
fs.mkdirSync(dir, { recursive: true });
function pss() {
  const s = fs.readFileSync("/proc/self/smaps_rollup", "utf8");
  return +(Number((s.match(/^Pss:\s+(\d+)/m) || [])[1] || 0) / 1024).toFixed(1);
}
const pi = await import(PKG + "/dist/index.js");
const rt = await pi.ModelRuntime.create();
const mk = async (tag) => {
  const sm = pi.SessionManager.create(cwd, dir);
  const loader = new pi.DefaultResourceLoader({ cwd, agentDir, noSkills: true, noContextFiles: false });
  await loader.reload();
  const { session } = await pi.createAgentSession({ cwd, agentDir, modelRuntime: rt, resourceLoader: loader, sessionManager: sm });
  await session.bindExtensions({ mode: "print", onError: (e) => console.log("bindErr", tag, e.event, String(e.error).slice(0, 80)) });
  return session;
};
const base = pss();
const [a, b] = await Promise.all([mk("A"), mk("B")]);
console.log(JSON.stringify({ afterCreate: pss(), created: 2 }));
const t0 = Date.now();
const run = async (s, tag) => {
  try {
    await s.prompt(`只回复 OK-${tag}，不要用工具。`);
    return { tag, ok: true, text: (s.getLastAssistantText() || "").slice(0, 40) };
  } catch (e) {
    return { tag, ok: false, err: String(e).slice(0, 200) };
  }
};
const res = await Promise.all([run(a, "A"), run(b, "B")]);
console.log(JSON.stringify({ elapsedS: ((Date.now() - t0) / 1000).toFixed(1), res, afterRun: pss(), base }));
for (const s of [a, b]) {
  console.log("file=" + s.sessionManager.getSessionFile());
  s.dispose();
}
