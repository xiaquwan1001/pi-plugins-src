#!/usr/bin/env node
// D1 隔离演练：用本地 pi-hub 源码按单进程启动一个临时 hub（随机端口、临时配置/会话/状态根）。
// 不读生产 ~/.config/pi-hub、不写生产 ~/.pi/agent/state、不碰生产 systemd / 6768 端口。
// 必须在 import ../src/server.mjs 之前设好隔离 env（config.mjs 在 import 期读常量）。
import fs from "node:fs";
import path from "node:path";

const TMP = process.env.DRILL_TMP;
if (!TMP) {
  console.error("DRILL_TMP is required");
  process.exit(2);
}
const hubsRoot = process.env.DRILL_HUB_REPO || "/home/xuqianhui/pi-hub";
const serverSrc = process.env.DRILL_HUB_SERVER_SRC || path.join(hubsRoot, "pi-hub-server", "src", "server.mjs");

const dirs = {
  HOME: path.join(TMP, "home"),
  PI_HUB_CONFIG_DIR: path.join(TMP, "hub-config"),
  PI_HUB_UPLOAD_DIR: path.join(TMP, "uploads"),
  PI_CODING_AGENT_DIR: path.join(TMP, "agent"),
  PI_HUB_AGENT_DIR: path.join(TMP, "agent"),
  PI_CODING_AGENT_SESSION_DIR: path.join(TMP, "sessions"),
  PI_MAILBOX_DIR: path.join(TMP, "mailbox"),
  PI_AUTO_AGENT_STATE: path.join(TMP, "auto"),
  PI_SUBAGENT_RUNS_DIR: path.join(TMP, "subagent-runs"),
  PI_TASKBOARD_STATE: path.join(TMP, "taskboard-state"),
  XDG_RUNTIME_DIR: path.join(TMP, "runtime"),
  XDG_CONFIG_HOME: path.join(TMP, "xdg-config"),
  XDG_CACHE_HOME: path.join(TMP, "xdg-cache"),
};
for (const [k, v] of Object.entries(dirs)) {
  process.env[k] = v;
  fs.mkdirSync(v, { recursive: true });
}
// 禁掉扩展探测，避免读到宿主真实扩展目录（假 pi 不需要扩展）。
process.env.PI_HUB_EXTENSIONS = "off";
// 清掉可能从宿主继承的生产/额外根/配额变量（隔离兜底）。
for (const k of [
  "PI_HUB_EXTRA_SESSION_DIRS",
  "PI_HUB_MAX_LIVE",
  "PI_HUB_PORT",
  "PI_HUB_HOST",
  "PI_HUB_URL",
  "PI_HUB_TOKEN",
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_SUBAGENT_PARENT_SESSION",
  "PI_SUBAGENT_CHILD",
  "PI_HUB_RESUME_AFTER_RESTART",
]) {
  delete process.env[k];
}

const { createHubServer } = await import(serverSrc);
const hub = createHubServer({
  fetchJson: async () => ({ tag_name: "v0.0.0" }),
  log: (...args) => {
    try {
      process.stdout.write(`[hub] ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`);
    } catch {
      /* ignore */
    }
  },
});
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
// 主令牌：写进临时 config dir（wakeOffline 只从 <hubConfigDir>/token 读主令牌）。
fs.writeFileSync(path.join(dirs.PI_HUB_CONFIG_DIR, "token"), `${hub.token}\n`, { mode: 0o600 });
fs.writeFileSync(path.join(TMP, "hub-endpoint.json"), JSON.stringify({ base, token: hub.token, port: address.port }, null, 2));
process.stdout.write(`READY ${base} pid=${process.pid}\n`);

let closing = false;
const shutdown = async (signal) => {
  if (closing) return;
  closing = true;
  try {
    await hub.close();
  } catch {
    /* ignore */
  }
  process.exit(0);
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
setInterval(() => {}, 60_000);
