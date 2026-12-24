// pi-session-integrity core 单测：claim 心跳 / /proc 写者判定 / 冲突快照 / 旧影子库（全部离线，不启动 pi）
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sessionKey as sessionKeyOf } from "../core.mjs";
import zlib from "node:zlib";
import {
  CORE_API_VERSION,
  SESSION_INTEGRITY_API_VERSION,
  auditSessions,
  claimAlive,
  claimPath,
  cleanConflicts,
  clearClaim,
  conflictDir,
  detectConflicts,
  FRESH_TAIL_MS,
  envValue,
  escapeMode,
  inspect,
  legacyHistory,
  legacyShadowActivity,
  listClaims,
  listConflicts,
  openWriters,
  pidAlive,
  procStartTime,
  purgeLegacyHistory,
  readClaim,
  repairTail,
  stateRoot,
  writeClaim,
  checkpointConflict,
} from "../core.mjs";

const CORE_URL = new URL("../core.mjs", import.meta.url).href;
const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-integrity-"));

/** 造一个最小合法会话文件。entries = 额外写入的条目数。 */
function makeSession({ entries = 3, dir } = {}) {
  const root = dir ?? tmpRoot();
  const file = path.join(root, "sessions", "proj", "2026-12-07T00-00-00-000Z_test.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = { type: "session", version: 3, id: "sess-1", timestamp: new Date().toISOString(), cwd: root };
  const body = [header];
  let parentId = null;
  for (let i = 0; i < entries; i += 1) {
    const id = `e${i}`;
    body.push({ type: "message", id, parentId, timestamp: new Date().toISOString(), message: { role: "user", content: `msg-${i}` } });
    parentId = id;
  }
  fs.writeFileSync(file, body.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return { root, file, agentDir: path.join(root, "agent") };
}

/** 起一个真进程：写 claim（可选）+ 以写方式持有一个 fd（可选），stdout 打 ready 后等退出信号。 */
function spawnHolder({ file, agentDir, claim = true, holdWrite = true }) {
  const script = path.join(path.dirname(file), `holder-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(
    script,
    `
import fs from "node:fs";
const core = await import(${JSON.stringify(CORE_URL)});
const file = ${JSON.stringify(file)};
const agentDir = ${JSON.stringify(agentDir)};
${claim ? `core.writeClaim(file, { agentDir, cwd: process.cwd() });` : ""}
${holdWrite ? `const fd = fs.openSync(file, "a");` : `const fd = fs.openSync(file, "r");`}
process.stdout.write("ready\\n");
process.stdin.resume();
process.stdin.on("close", () => process.exit(0));
`,
  );
  const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] });
  const ready = new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
      if (out.includes("ready")) resolve();
    });
    child.on("exit", (code) => reject(new Error(`holder 提前退出：${code}`)));
  });
  return { child, ready, stop: () => child.kill("SIGKILL") };
}

test("核心契约：版本号、不再有影子同步导出", async () => {
  assert.equal(CORE_API_VERSION, 3);
  assert.equal(SESSION_INTEGRITY_API_VERSION, 3, "规范名（统一口径 <面>_API_VERSION）");
  assert.equal(SESSION_INTEGRITY_API_VERSION, CORE_API_VERSION, "旧名 alias 必须与新名同值");
  const mod = fs.readFileSync(new URL("../core.mjs", import.meta.url), "utf8");
  assert.ok(!/export function sync\s*\(/.test(mod), "不应再有 sync()：本版本不给每个会话留副本");
  assert.ok(!/export function restore\s*\(/.test(mod), "不应再有 restore()：没有副本可恢复");
  assert.ok(!/export function syncAll\s*\(/.test(mod), "不应再有 baseline 全库铺开");

  // 2026-12-16：exports["."] 与 "./core" 指向同一文件的冗余 alias 退役；pi 加载靠 pi.extensions（不是 exports）。
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(pkg.exports), ["./core"], "唯一发布出口是 ./core（`. ` alias 已退役）");
  assert.deepEqual(pkg.pi.extensions, ["./extensions/session-guard.ts"], "pi 扩展加载字段不变（不走 exports）");
  const coreMod = await import("pi-session-integrity/core");
  assert.equal(coreMod.CORE_API_VERSION, 3, "内部/外部读方仍可用 pi-session-integrity/core");
  await assert.rejects(
    () => import("pi-session-integrity"),
    (error) => error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED",
    "裸包名 pi-session-integrity 不再可 import（冗余 alias 已退役）",
  );
});

test("claim：写入/读回/只删自己的 token", () => {
  const { file, agentDir } = makeSession({ entries: 1 });
  const mine = writeClaim(file, { agentDir, cwd: "/tmp/x" });
  assert.equal(mine.claim.pid, process.pid);
  assert.ok(fs.existsSync(claimPath(file, { agentDir })));
  const back = readClaim(file, { agentDir });
  assert.equal(back.token, mine.claim.token);
  assert.equal(back.sessionFile, fs.realpathSync(file));

  // 别人的 token 删不动
  assert.equal(clearClaim(file, { agentDir, token: "not-mine" }), false);
  assert.ok(fs.existsSync(claimPath(file, { agentDir })));
  assert.equal(clearClaim(file, { agentDir, token: mine.claim.token }), true);
  assert.equal(readClaim(file, { agentDir }), null);
});

test("claimAlive：活进程 + 新鲜心跳 = live；死 pid / 过期心跳 / 自己 = 不算", () => {
  const { file, agentDir } = makeSession({ entries: 1 });
  const claim = writeClaim(file, { agentDir, pid: process.pid }).claim;
  assert.equal(claimAlive(claim, { agentDir }), false, "自己的 claim 不算外部写者");
  assert.equal(claimAlive({ ...claim, pid: 999_999 }, { agentDir }), false, "不存在的 pid 不算");
  assert.equal(claimAlive({ ...claim, pid: process.pid, startTime: "0" }, { agentDir, selfPid: -1 }), false, "starttime 不符 = pid 复用");
  assert.equal(
    claimAlive({ ...claim, pid: process.pid, updatedAt: new Date(Date.now() - 10 * 60_000).toISOString() }, { agentDir, selfPid: -1 }),
    false,
    "过期心跳不算",
  );
  assert.equal(claimAlive({ ...claim, pid: process.pid }, { agentDir, selfPid: -1 }), true, "活进程 + 新鲜心跳 = live");
  assert.ok(procStartTime(process.pid));
  assert.equal(pidAlive(999_999), false);
});

test("openWriters：只认以写方式打开的进程，只读者不算", async () => {
  const { file, agentDir } = makeSession({ entries: 1 });
  const writer = spawnHolder({ file, agentDir, claim: false, holdWrite: true });
  await writer.ready;
  try {
    const found = openWriters(file);
    assert.ok(
      found.some((row) => row.pid === writer.child.pid),
      `应以写方式持有该文件的进程没被抓到：${JSON.stringify(found)}`,
    );
  } finally {
    writer.stop();
  }

  const reader = spawnHolder({ file, agentDir, claim: false, holdWrite: false });
  await reader.ready;
  try {
    const found = openWriters(file);
    assert.ok(
      !found.some((row) => row.pid === reader.child.pid),
      "只读打开的进程不该算 writer",
    );
  } finally {
    reader.stop();
  }
});

test("detectConflicts：另一活进程的 claim = 硬风险；它退出后风险消失", async () => {
  const { file, agentDir } = makeSession({ entries: 1 });
  const holder = spawnHolder({ file, agentDir, claim: true, holdWrite: false });
  await holder.ready;
  try {
    const detection = detectConflicts(file, { agentDir });
    assert.equal(detection.risk, true);
    assert.deepEqual(detection.reasons.sort(), ["claim"]);
    assert.equal(detection.others.length, 1);
    assert.equal(detection.others[0].pid, holder.child.pid);
  } finally {
    holder.stop();
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  const after = detectConflicts(file, { agentDir });
  assert.equal(after.risk, false, "对方进程没了就不该再报风险");
});

test("detectConflicts：只有自己 claim 时不算风险", () => {
  const { file, agentDir } = makeSession({ entries: 1 });
  writeClaim(file, { agentDir });
  const detection = detectConflicts(file, { agentDir, scanProc: true });
  assert.equal(detection.risk, false);
  assert.deepEqual(detection.others, []);
});

test("迁移期：旧版 0.3.0 进程刚同步过旧影子 ⇒ 硬风险（它没有 claim 心跳）", () => {
  const { file, agentDir } = makeSession({ entries: 1 });
  const legacyDir = path.join(agentDir, "session-history", sessionKeyOf(file));
  fs.mkdirSync(legacyDir, { recursive: true });
  const metaFile = path.join(legacyDir, "meta.json");
  fs.writeFileSync(
    metaFile,
    JSON.stringify({ v: 1, sessionFile: fs.realpathSync(file), size: 10, updatedAt: new Date().toISOString() }),
  );

  const activity = legacyShadowActivity(file, { agentDir });
  assert.equal(activity.active, true);
  const detection = detectConflicts(file, { agentDir, legacyShadow: true });
  assert.equal(detection.risk, true, "旧影子刚更新 = 还有 0.3.0 进程在写它");
  assert.ok(detection.reasons.includes("legacy-shadow"));
  assert.equal(detection.legacy.active, true);

  // 旧影子 10 分钟没动 ⇒ 不算（可能只是上次退出前同步过）
  const old = new Date(Date.now() - 10 * 60_000);
  fs.utimesSync(metaFile, old, old);
  fs.writeFileSync(metaFile, JSON.stringify({ v: 1, sessionFile: fs.realpathSync(file), updatedAt: old.toISOString() }));
  fs.utimesSync(metaFile, old, old);
  assert.equal(legacyShadowActivity(file, { agentDir }).active, false);
  assert.equal(detectConflicts(file, { agentDir, legacyShadow: true }).risk, false);

  // 没开 legacyShadow 时不看这条（CLI/外部调用保持只认 claim+fd 的语义）
  fs.utimesSync(metaFile, new Date(), new Date());
  fs.writeFileSync(metaFile, JSON.stringify({ v: 1, sessionFile: fs.realpathSync(file), updatedAt: new Date().toISOString() }));
  assert.equal(detectConflicts(file, { agentDir }).risk, false);
});

test("软信号（growth/truncated）不作为硬风险", () => {
  const { file, agentDir } = makeSession({ entries: 1 });
  const detection = detectConflicts(file, { agentDir, foreignGrowth: true, truncated: true });
  assert.equal(detection.risk, false, "空闲期增长只作参考，不能据此报警/动手");
  assert.equal(detection.foreignGrowth, true);
});

test("checkpointConflict：同一批 writer 只留一份快照，换了 writer 才再留", async () => {
  const { file, agentDir } = makeSession({ entries: 3 });
  const holder = spawnHolder({ file, agentDir, claim: true, holdWrite: false });
  await holder.ready;
  try {
    const detection = detectConflicts(file, { agentDir });
    const first = checkpointConflict(file, detection, { agentDir });
    assert.equal(first.created, true);
    assert.ok(fs.existsSync(first.path));
    const body = zlib.gunzipSync(fs.readFileSync(first.path)).toString("utf8");
    assert.equal(body, fs.readFileSync(file, "utf8"), "分歧点快照就是那一刻的文件内容");

    const again = checkpointConflict(file, detectConflicts(file, { agentDir }), { agentDir });
    assert.equal(again.created, false, "同一 episode 不重复留快照");
    assert.equal(
      fs.readdirSync(first.dir).filter((name) => name.endsWith(".jsonl.gz")).length,
      1,
    );

    const report = listConflicts({ agentDir });
    assert.equal(report.sessions, 1);
    assert.equal(report.snapshots, 1);
  } finally {
    holder.stop();
  }
});

test("cleanConflicts：默认只报告；显式 write + olderThanDays 才删", async () => {
  const { file, agentDir } = makeSession({ entries: 1 });
  const holder = spawnHolder({ file, agentDir, claim: true, holdWrite: false });
  await holder.ready;
  try {
    const detection = detectConflicts(file, { agentDir });
    checkpointConflict(file, detection, { agentDir });
  } finally {
    holder.stop();
  }
  const dir = conflictDir(file, { agentDir });
  const marker = path.join(dir, "episode.json");
  const meta = JSON.parse(fs.readFileSync(marker, "utf8"));
  meta.at = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
  fs.writeFileSync(marker, JSON.stringify(meta));

  const dry = cleanConflicts({ agentDir, olderThanDays: 14 });
  assert.equal(dry.removed, 0);
  assert.ok(fs.existsSync(dir), "dry-run 不许删");
  const cleaned = cleanConflicts({ agentDir, olderThanDays: 14, write: true });
  assert.equal(cleaned.removed, 1);
  assert.equal(fs.existsSync(dir), false);
});

test("repairTail：孤儿字节落证到 stateRoot/repairs，不建任何历史副本", () => {
  const { file, agentDir } = makeSession({ entries: 2 });
  const cleanSize = fs.statSync(file).size;
  fs.appendFileSync(file, '{"type":"message","id":"half","mess');

  const fresh = repairTail(file, { agentDir });
  assert.equal(fresh.repaired, false);
  assert.equal(fresh.reason, "fresh");

  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old);
  const repaired = repairTail(file, { agentDir });
  assert.equal(repaired.repaired, true);
  assert.equal(fs.statSync(file).size, cleanSize);
  assert.ok(repaired.orphanPath.startsWith(path.join(stateRoot({ agentDir }), "repairs")));
  assert.ok(fs.existsSync(repaired.orphanPath));
  assert.equal(fs.existsSync(path.join(agentDir, "session-history")), false, "不许再建影子/副本目录");
});

test("inspect：坏行 / NUL / 尾半行 / 新鲜度", () => {
  const { file } = makeSession({ entries: 2 });
  let info = inspect(file);
  assert.equal(info.missing, false);
  assert.equal(info.lines, 3);
  assert.equal(info.badLines, 0);
  assert.equal(info.tailPartial, false);

  fs.appendFileSync(file, "\u0000\u0000\u0000\n");
  info = inspect(file);
  assert.equal(info.nulLines, 1);

  fs.appendFileSync(file, '{"type":"message","id":"x","mess');
  info = inspect(file);
  assert.equal(info.tailPartial, true);
  assert.equal(info.tailFresh, true);

  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old);
  assert.equal(inspect(file).tailFresh, false);
});

test("auditSessions：新鲜尾半行算 writing，不算损坏；只读不写", () => {
  const { root, file, agentDir } = makeSession({ entries: 1 });
  fs.appendFileSync(file, '{"type":"message","id":"inflight","mess');
  const report = auditSessions({ root: path.join(root, "sessions"), agentDir });
  assert.equal(report.damaged, 0);
  assert.equal(report.writing, 1);

  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old);
  const aged = auditSessions({ root: path.join(root, "sessions"), agentDir });
  assert.equal(aged.damaged, 1);
  assert.equal(aged.writing, 0);
});

test("legacyHistory：只读盘点旧影子库；purge 默认 dry-run", () => {
  const { agentDir } = makeSession({ entries: 1 });
  const legacy = path.join(agentDir, "session-history", "abc123");
  fs.mkdirSync(path.join(legacy, "snapshots"), { recursive: true });
  fs.writeFileSync(path.join(legacy, "shadow.jsonl"), "x".repeat(1000));
  fs.writeFileSync(path.join(legacy, "snapshots", "old.jsonl.gz"), "y".repeat(500));

  const report = legacyHistory({ agentDir });
  assert.equal(report.exists, true);
  assert.equal(report.dirs, 1);
  assert.equal(report.bytes, 1500);

  const dry = purgeLegacyHistory({ agentDir });
  assert.equal(dry.removed, false);
  assert.ok(fs.existsSync(legacy), "dry-run 不许删");

  const purged = purgeLegacyHistory({ agentDir, write: true });
  assert.equal(purged.removed, true);
  assert.equal(fs.existsSync(path.join(agentDir, "session-history")), false);
});

test("listClaims：列出所有登记并标出失效项", async () => {
  const { file, agentDir } = makeSession({ entries: 1 });
  const mine = writeClaim(file, { agentDir });
  const rows = listClaims({ agentDir });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].claim.token, mine.claim.token);
  assert.equal(rows[0].alive, false, "自己的 claim 对自己不算 live");
});

test("envValue：新前缀优先，旧前缀作别名", () => {
  assert.equal(envValue("BEAT_MS", "15000", {}), "15000");
  assert.equal(envValue("BEAT_MS", "15000", { PI_SESSION_GUARD_BEAT_MS: "1000" }), "1000");
  assert.equal(
    envValue("BEAT_MS", "15000", { PI_SESSION_GUARD_BEAT_MS: "1000", PI_SESSION_INTEGRITY_BEAT_MS: "2000" }),
    "2000",
  );
  assert.equal(envValue("BEAT_MS", "15000", { PI_SESSION_INTEGRITY_BEAT_MS: "  " }), "15000");
});

test("escapeMode：默认 newcomer，非法值回落默认", () => {
  assert.equal(escapeMode({}), "newcomer");
  assert.equal(escapeMode({ PI_SESSION_INTEGRITY_ESCAPE: "always" }), "always");
  assert.equal(escapeMode({ PI_SESSION_INTEGRITY_ESCAPE: "off" }), "off");
  assert.equal(escapeMode({ PI_SESSION_INTEGRITY_ESCAPE: "wat" }), "newcomer");
});

test("FRESH_TAIL_MS：惰性函数，默认 5000，空串/非法/<=0 回落默认，合法值生效", () => {
  assert.equal(typeof FRESH_TAIL_MS, "function", "必须是函数表达式（模块加载期不固化 env）");
  assert.equal(FRESH_TAIL_MS({}), 5000);
  for (const bad of ["", "   ", "abc", "0", "-5", "NaN", "Infinity"]) {
    assert.equal(FRESH_TAIL_MS({ PI_SESSION_INTEGRITY_FRESH_MS: bad }), 5000, `"${bad}" 应回落默认`);
    assert.equal(FRESH_TAIL_MS({ PI_SESSION_GUARD_FRESH_MS: bad }), 5000, `旧名 "${bad}" 应回落默认`);
  }
  assert.equal(FRESH_TAIL_MS({ PI_SESSION_INTEGRITY_FRESH_MS: "1500" }), 1500);
  assert.equal(FRESH_TAIL_MS({ PI_SESSION_INTEGRITY_FRESH_MS: " 250 " }), 250);
  assert.equal(FRESH_TAIL_MS({ PI_SESSION_GUARD_FRESH_MS: "1200" }), 1200, "旧前缀别名仍生效");
  assert.equal(
    FRESH_TAIL_MS({ PI_SESSION_INTEGRITY_FRESH_MS: "300", PI_SESSION_GUARD_FRESH_MS: "1200" }),
    300,
    "新前缀优先",
  );
});

test("FRESH_TAIL_MS：模块加载不读 env（坏值不影响 import），调用时才解析", async () => {
  const prev = process.env.PI_SESSION_INTEGRITY_FRESH_MS;
  process.env.PI_SESSION_INTEGRITY_FRESH_MS = "not-a-number";
  try {
    const fresh = await import(new URL(`../src/paths.mjs?fresh-${Date.now()}-${Math.random()}`, import.meta.url).href);
    assert.equal(typeof fresh.FRESH_TAIL_MS, "function", "import 时不得把 env 固化成 NaN");
    assert.equal(fresh.FRESH_TAIL_MS(), 5000, "坏 env 调用回落默认");
  } finally {
    if (prev === undefined) delete process.env.PI_SESSION_INTEGRITY_FRESH_MS;
    else process.env.PI_SESSION_INTEGRITY_FRESH_MS = prev;
  }
});

test("FRESH_TAIL_MS：非法 env 不误判活尾行、repairTail 不截活文件", () => {
  const prev = process.env.PI_SESSION_INTEGRITY_FRESH_MS;
  process.env.PI_SESSION_INTEGRITY_FRESH_MS = "abc";
  try {
    const { file, agentDir } = makeSession({ entries: 2 });
    fs.appendFileSync(file, '{"type":"message","id":"active","mess');
    assert.equal(inspect(file).tailFresh, true, "坏 env 必须回落默认阈值，仍视作活尾行");
    const result = repairTail(file, { agentDir });
    assert.equal(result.repaired, false);
    assert.equal(result.reason, "fresh");
    assert.ok(fs.readFileSync(file, "utf8").endsWith('"mess'), "活文件的半行不许被截掉");
  } finally {
    if (prev === undefined) delete process.env.PI_SESSION_INTEGRITY_FRESH_MS;
    else process.env.PI_SESSION_INTEGRITY_FRESH_MS = prev;
  }
});

test("FRESH_TAIL_MS：合法 env 正控——阈值确实按配置生效", () => {
  const prev = process.env.PI_SESSION_INTEGRITY_FRESH_MS;
  try {
    const { file, agentDir } = makeSession({ entries: 2 });
    fs.appendFileSync(file, '{"type":"message","id":"old","mess');
    const past = new Date(Date.now() - 50);
    fs.utimesSync(file, past, past);

    process.env.PI_SESSION_INTEGRITY_FRESH_MS = "60000";
    assert.equal(inspect(file).tailFresh, true, "阈值调大后 50ms 前的尾行算新鲜");
    assert.equal(repairTail(file, { agentDir }).reason, "fresh", "调大阈值后不修尾");

    process.env.PI_SESSION_INTEGRITY_FRESH_MS = "1";
    assert.equal(inspect(file).tailFresh, false, "阈值调小后 50ms 前的尾行不再算新鲜");
    assert.equal(repairTail(file, { agentDir }).repaired, true, "调小阈值后允许修尾");
  } finally {
    if (prev === undefined) delete process.env.PI_SESSION_INTEGRITY_FRESH_MS;
    else process.env.PI_SESSION_INTEGRITY_FRESH_MS = prev;
  }
});
