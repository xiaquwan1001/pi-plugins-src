// 真 pi e2e：起一个 rpc 会话 → claim 心跳被登记、没有建任何历史副本；
// 再起一个「已经拿住同一会话」的活进程 → 新会话必须报「多进程同写」并留一份分歧点快照。
// 裸 CI / 没装 pi 的机器诚实 SKIP（不假红）。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { claimsDir, conflictDir, listClaims, listConflicts } from "../core.mjs";

const hasPi = spawnSync("pi", ["--version"], { stdio: "ignore" }).status === 0;
const skip = hasPi ? false : "需要本机 `pi` 可执行";

const EXT = new URL("../extensions/session-guard.ts", import.meta.url).pathname;
const CORE_URL = new URL("../core.mjs", import.meta.url).href;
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
  fs.writeFileSync(file, [header, e0, e1].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return { root, sessions, agentDir, file };
}

function startPi({ sessions, agentDir, file }) {
  const child = spawn("pi", ["--mode", "rpc", "--session-dir", sessions, "--session", file, "-ne", "-e", EXT], {
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_SESSION_INTEGRITY_BEAT_MS: "1000",
      PI_SESSION_INTEGRITY_SCAN_MS: "1000",
    },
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
  return { child, notifications, output: () => output };
}

/** 一个「已经开着这份会话」的活进程（只写 claim，不碰文件内容）。 */
function startHolder({ agentDir, file }) {
  const script = path.join(agentDir, `holder-${Math.random().toString(36).slice(2)}.mjs`);
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    script,
    `
const core = await import(${JSON.stringify(CORE_URL)});
core.writeClaim(${JSON.stringify(file)}, { agentDir: ${JSON.stringify(agentDir)} });
setInterval(() => {}, 1_000); // 心跳由真 pi 侧重写；这里只要进程活着
process.stdout.write("ready\\n");
`,
  );
  const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "pipe"] });
  const ready = new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
      if (out.includes("ready")) resolve();
    });
    child.on("exit", (code) => reject(new Error(`holder 提前退出：${code}`)));
  });
  return { child, ready };
}

test("真 pi：登记 claim，但不建任何历史副本", { skip, timeout: 90_000 }, async () => {
  const { sessions, agentDir, file } = makeFixture();
  const pi = startPi({ sessions, agentDir, file });
  try {
    const real = fs.realpathSync(file);
    const deadline = Date.now() + 30_000;
    const claimOfPi = () => listClaims({ agentDir }).find((row) => row.claim.sessionFile === real && row.claim.pid === pi.child.pid);
    while (Date.now() < deadline && !claimOfPi()) await sleep(200);
    assert.ok(
      claimOfPi(),
      `claim 心跳没写出来：${claimsDir({ agentDir })}\npi 输出：${pi.output().slice(0, 800)}`,
    );

    await sleep(800);
    assert.equal(fs.existsSync(path.join(agentDir, "session-history")), false, "不应再建影子/副本目录");
    assert.equal(listConflicts({ agentDir }).sessions, 0, "没有冲突时不该留快照");
    assert.ok(!pi.notifications.some((msg) => /多进程同写/.test(msg)), `没冲突却报警：${JSON.stringify(pi.notifications)}`);
  } finally {
    pi.child.kill("SIGKILL");
  }
});

test("真 pi：已有活进程拿着同一会话 → 报警 + 分歧点快照（不做历史副本）", { skip, timeout: 90_000 }, async () => {
  const { sessions, agentDir, file } = makeFixture();
  const holder = startHolder({ agentDir, file });
  await holder.ready;
  const pi = startPi({ sessions, agentDir, file });
  try {
    const dir = conflictDir(file, { agentDir });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !fs.existsSync(dir)) await sleep(200);
    assert.ok(fs.existsSync(dir), `没留分歧点快照：${dir}\npi 输出：${pi.output().slice(0, 800)}`);
    await sleep(500);
    assert.ok(
      pi.notifications.some((msg) => /多进程同写/.test(msg)),
      `没报「多进程同写」：${JSON.stringify(pi.notifications)}`,
    );
    const report = listConflicts({ agentDir });
    assert.equal(report.snapshots, 1);
    // 分歧点快照之外，仍然没有全库影子
    assert.equal(fs.existsSync(path.join(agentDir, "session-history")), false);
  } finally {
    pi.child.kill("SIGKILL");
    holder.child.kill("SIGKILL");
  }
});
