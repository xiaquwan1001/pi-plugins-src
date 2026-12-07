// 真 pi e2e：崩溃留下的半行 + 已粘连的条目，起一个 rpc 会话后
//   1) 影子被建立且能追上后来的追加；2) 尾巴/坏行有告警；3) restore 能重建出完整条目。
// 裸 CI / 没装 pi 的机器诚实 SKIP（不假红）。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspect, restore, shadowDir, shadowPath } from "../core.mjs";

const hasPi = spawnSync("pi", ["--version"], { stdio: "ignore" }).status === 0;
const skip = hasPi ? false : "需要本机 `pi` 可执行";

const EXT = new URL("../extensions/session-guard.ts", import.meta.url).pathname;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-integrity-e2e-"));
  const sessions = path.join(root, "sessions");
  const agentDir = path.join(root, "agent");
  const file = path.join(sessions, "proj", "s1.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = { type: "session", version: 3, id: "s1", timestamp: new Date().toISOString(), cwd: root };
  const e0 = { type: "message", id: "e0", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "hi" } };
  const e1 = { type: "message", id: "e1", parentId: "e0", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "yo" }] } };
  // 模拟「进程被杀留在文件里的半行」：没有换行结尾
  fs.writeFileSync(file, [header, e0, e1].map((entry) => `${JSON.stringify(entry)}\n`).join("") + '{"type":"message","id":"half","mess');
  return { root, sessions, agentDir, file };
}

test("真 pi：建立影子、报告损坏、restore 能重建", { skip, timeout: 90_000 }, async () => {
  const { sessions, agentDir, file } = makeFixture();
  const child = spawn("pi", ["--mode", "rpc", "--session-dir", sessions, "--session", file, "-ne", "-e", EXT], {
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_SESSION_GUARD_SYNC_MS: "0" },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const notifications = [];
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk.toString("utf8");
    for (const line of output.split("\n")) {
      try {
        const record = JSON.parse(line);
        if (record.type === "extension_ui_request" && record.method === "notify") notifications.push(record.message);
      } catch {
        /* 不完整行 */
      }
    }
  });
  child.stderr.on("data", () => {});

  try {
    const shadow = shadowPath(file, { agentDir });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !fs.existsSync(shadow)) await sleep(200);
    assert.ok(fs.existsSync(shadow), `影子文件没有建立：${shadow}\npi 输出：${output.slice(0, 800)}`);

    const meta = JSON.parse(fs.readFileSync(path.join(shadowDir(file, { agentDir }), "meta.json"), "utf8"));
    assert.ok(meta.size > 0);
    const shadowLines = fs.readFileSync(shadow, "utf8").trim().split("\n").filter(Boolean);
    assert.ok(shadowLines.length >= 3, `影子条目太少：${shadowLines.length}`);

    // 有损坏时必须说过话（尾行 or 坏行），且**不能**有「拦/blocked」这类阻塞提示
    await sleep(500);
    assert.ok(notifications.some((msg) => /尾行|无法解析|被清零/.test(msg)), `没给出损坏告警：${JSON.stringify(notifications)}`);
    assert.ok(!notifications.some((msg) => /已拦|blocked|不允许/.test(msg)), "不应出现可能阻塞使用的提示");

    const info = inspect(file);
    assert.equal(info.tailPartial, false, "半行应已被 pi 的追加吃掉/或修复掉，尾巴应是完整行");

    const restored = restore(file, { agentDir });
    assert.ok(restored.entries >= 2, `恢复条目太少：${restored.entries}`);
    assert.ok(fs.existsSync(restored.out));
  } finally {
    child.kill("SIGKILL");
  }
});
