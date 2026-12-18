// 资源探针：分阶段读 PSS / Private_Dirty，量「同进程多会话」的边际成本
import fs from "node:fs";

function snap(label) {
  const s = fs.readFileSync("/proc/self/smaps_rollup", "utf8");
  const get = (k) => Number((s.match(new RegExp("^" + k + ":\\s+(\\d+)", "m")) || [])[1] || 0);
  const mu = process.memoryUsage();
  const row = {
    label,
    Pss: +(get("Pss") / 1024).toFixed(1),
    Pss_Anon: +(get("Pss_Anon") / 1024).toFixed(1),
    Shared_Clean: +(get("Shared_Clean") / 1024).toFixed(1),
    Priv_Dirty: +(get("Private_Dirty") / 1024).toFixed(1),
    heapUsed: +(mu.heapUsed / 1048576).toFixed(1),
    ext: +(mu.external / 1048576).toFixed(1),
  };
  console.log(JSON.stringify(row));
  return row;
}

const stage = process.argv[2] || "0";
const n = Number(process.argv[3] || 1);
snap("boot:" + stage);
if (stage === "0") process.exit(0);

const sdk = await import(
  "/home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent/dist/index.js"
);
snap("import");
const { createAgentSession, SessionManager } = sdk;
const sessions = [];
for (let i = 0; i < n; i++) {
  const { session } = await createAgentSession({ sessionManager: SessionManager.inMemory() });
  sessions.push(session);
  snap("session" + (i + 1));
}
snap("final");
for (const s of sessions) s.dispose();
snap("dispose");
process.exit(0);
