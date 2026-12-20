#!/usr/bin/env node
// D1 受控跨仓演练 driver（隔离临时目录；真本地 hub 单进程 + 真 plugin 代码）。
//
// 正控主链路：离线会话 + taskboard 通知 --queue-if-offline → pending 落盘 + by-session waiting 写入
//   → pi-taskboard `wakeOffline` 预检 GET /v1/sessions → 主令牌 POST /v1/sessions {id,cwd} resume 同 id
//   → 假 pi 启动时用真实 pi-mailbox session_start drain 恰好一次 → pending 清空 + waiting 撤销；
// 阴控：
//   A) opt-in 关 ⇒ 0 网络调用、0 spawn、pending 保留；
//   B) inactive / handedOffTo / 未知 id ⇒ 硬拒、0 POST、0 spawn、不新建未知会话；
//   C) 已 live 后再次 tick ⇒ 只预检不重复 POST、不二次 spawn；
//   D) 重复 message id 再投 ⇒ delivered-ids 去重，第二次 session_start drain sent=0（不重复投递）。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.env.DRILL_PLUGIN_ROOT || path.resolve(HERE, "../../../..");
const TMP = process.env.DRILL_TMP;
if (!TMP) {
  console.error("DRILL_TMP is required");
  process.exit(2);
}

const ids = {
  main: "11111111-1111-4111-8111-111111111111",
  inactive: "22222222-2222-4222-8222-222222222222",
  handed: "33333333-3333-4333-8333-333333333333",
  optout: "44444444-4444-4444-8444-444444444444",
  unknown: "55555555-5555-4555-8555-555555555555",
  handedChild: "66666666-6666-4666-8666-666666666666",
};
const endpointFile = path.join(TMP, "hub-endpoint.json");
const endpoint = JSON.parse(fs.readFileSync(endpointFile, "utf8"));
const BASE = endpoint.base;
const TOKEN = endpoint.token;
const WORK = path.join(TMP, "work", "project");
const SPAWN_LOG = path.join(TMP, "spawn.log");
const DRAIN_LOG = path.join(TMP, "drain.log");
fs.mkdirSync(WORK, { recursive: true });
fs.writeFileSync(SPAWN_LOG, "");
fs.writeFileSync(DRAIN_LOG, "");

const summary = { phases: {}, checks: [], failures: 0 };
function check(name, ok, detail = "") {
  if (!ok) summary.failures += 1;
  summary.checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

// ---------- hub HTTP ----------
async function api(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const parsed = await res.json().catch(() => null);
  return { status: res.status, body: parsed };
}
function makeCountingFetch() {
  const calls = [];
  const fn = async (url, init = {}) => {
    const method = String(init.method ?? "GET").toUpperCase();
    let body;
    try {
      body = init.body ? JSON.parse(String(init.body)) : undefined;
    } catch {
      body = init.body;
    }
    calls.push({ url: String(url), method, body, authorization: init.headers?.authorization ?? init.headers?.Authorization });
    return fetch(url, init);
  };
  return { calls, fetchImpl: fn };
}

// ---------- fixtures ----------
function sessionDirName(cwd) {
  return `--${String(cwd).replace(/^\/+/, "").replace(/\//g, "-")}--`;
}
function writeSessionFixture(id, cwd, text) {
  const dir = path.join(TMP, "sessions", sessionDirName(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString();
  const lines = [
    { type: "session", id, cwd, timestamp: ts },
    { type: "message", id: `m-${id.slice(0, 8)}`, parentId: null, timestamp: ts, message: { role: "user", content: [{ type: "text", text }] } },
  ];
  const file = path.join(dir, `${ts.replace(/[:.]/g, "-")}_${id}.jsonl`);
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  return file;
}

// ---------- plugin imports ----------
const { createTask, claimTask, completeTask, showTask, openDb } = await import(
  pathToFileURL(path.join(REPO, "pi-taskboard", "src", "core.mjs")).href
);
const { wakeOffline } = await import(pathToFileURL(path.join(REPO, "pi-taskboard", "src", "wake-offline.mjs")).href);

const MAILBOX_BIN = path.join(REPO, "pi-mailbox", "bin", "mailbox-send");
const SHARED_BASE_ENV = {
  ...process.env,
  HOME: path.join(TMP, "home"),
  PI_HUB_CONFIG_DIR: path.join(TMP, "hub-config"),
  PI_CODING_AGENT_DIR: path.join(TMP, "agent"),
  PI_CODING_AGENT_SESSION_DIR: path.join(TMP, "sessions"),
  PI_HUB_AGENT_DIR: path.join(TMP, "agent"),
  PI_MAILBOX_DIR: path.join(TMP, "mailbox"),
  PI_AUTO_AGENT_STATE: path.join(TMP, "auto"),
  PI_HUB_URL: BASE,
  // 故意放一个与会话窄令牌同名但不同的值：wakeOffline 必须读 <config>/token 主令牌而不是它。
  PI_HUB_TOKEN: "narrow-session-token-should-not-be-used",
  PI_TASKBOARD_MAILBOX_BIN: MAILBOX_BIN,
  PI_TASKBOARD_MAX_PARALLEL: "10",
  PI_SPAWN_MAX_PER_HOUR: "100",
  DRILL_SPAWN_LOG: SPAWN_LOG,
  DRILL_DRAIN_LOG: DRAIN_LOG,
  DRILL_MAILBOX_ENTRY: path.join(REPO, "pi-mailbox", "index.ts"),
  DRILL_PLUGIN_ROOT: REPO,
};

function makeBoard(name, { optIn = true } = {}) {
  const dir = path.join(TMP, "boards", name);
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    ...SHARED_BASE_ENV,
    PI_TASKBOARD_STATE: path.join(dir, "state"),
    PI_TASKBOARD_ALLOW_FILE: path.join(dir, "allow.json"),
    PI_TASKBOARD_WAKE_COOLDOWN_MS: "1000",
  };
  if (optIn) env.PI_TASKBOARD_WAKE_OFFLINE = "1";
  else delete env.PI_TASKBOARD_WAKE_OFFLINE;
  const allow = { version: 1, defaultEnabled: false, workspaces: [{ path: fs.realpathSync(WORK), enabled: true }] };
  fs.writeFileSync(env.PI_TASKBOARD_ALLOW_FILE, JSON.stringify(allow));
  return { env, dir, dbFile: null };
}

function seedOfflineNotifyTask(board, sessionId, now, title) {
  const task = createTask({ title, cwd: WORK, notifySession: sessionId }, { env: board.env, now }).task;
  const claimed = claimTask({ id: task.id, ttl: "10m" }, { env: board.env, now: now + 1000 });
  if (!claimed.ok) throw new Error(`claim failed: ${JSON.stringify(claimed)}`);
  const done = completeTask(task.id, claimed.token, { summary: "d1 drill done" }, { env: board.env, now: now + 2000 });
  if (!done.ok) throw new Error(`complete failed: ${JSON.stringify(done)}`);
  return task.id;
}

function pendingDir(sid) {
  return path.join(TMP, "mailbox", "pending", sid);
}
function pendingFiles(sid) {
  try {
    return fs.readdirSync(pendingDir(sid)).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
}
function waitingEntries(sid) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(TMP, "auto", "waiting", "by-session", `${sid}.json`), "utf8"));
    return Array.isArray(raw.entries) ? raw.entries : [];
  } catch {
    return [];
  }
}
function readJsonLines(file) {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
function spawnEntriesFor(sid) {
  return readJsonLines(SPAWN_LOG).filter((e) => e.sid === sid);
}
function drainEntriesFor(sid, source = "fake-pi") {
  return readJsonLines(DRAIN_LOG).filter((e) => e.sid === sid && e.source === source);
}
async function waitForDrain(sid, source, count, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const lines = drainEntriesFor(sid, source);
    if (lines.length >= count) return lines;
    await new Promise((r) => setTimeout(r, 100));
  }
  return drainEntriesFor(sid, source);
}
function taskEvents(board, taskId, eventName) {
  const shown = showTask(taskId, { env: board.env });
  return (shown.events ?? []).filter((e) => e.event === eventName);
}

// ================= Phase 0: 隔离 + 夹具 + hub 初态 =================
console.log("== Phase 0: isolation & fixtures ==");
const fixtureMain = writeSessionFixture(ids.main, WORK, "d1 drill main session");
const fixtureInactive = writeSessionFixture(ids.inactive, WORK, "d1 drill inactive session");
const fixtureHanded = writeSessionFixture(ids.handed, WORK, "d1 drill handed-off session");
const fixtureOptout = writeSessionFixture(ids.optout, WORK, "d1 drill opt-out session");
summary.phases.fixtures = { main: fixtureMain, inactive: fixtureInactive, handed: fixtureHanded, optout: fixtureOptout };

const list0 = await api("GET", "/v1/sessions?limit=1000");
const rows0 = list0.body?.sessions ?? [];
check("hub.list.ok", list0.status === 200, `status=${list0.status} total=${list0.body?.total}`);
check(
  "hub.isolation.sessions-only-under-tmp",
  rows0.length === 4 && rows0.every((r) => r.cwd === WORK),
  `rows=${rows0.length} cwds=${[...new Set(rows0.map((r) => r.cwd))].join(",")}`,
);
const byId0 = new Map(rows0.map((r) => [r.id, r]));
check("hub.fixture.main.offline", byId0.get(ids.main)?.live === false && byId0.get(ids.main)?.inactive === false, JSON.stringify(byId0.get(ids.main)?.live));
check(
  "hub.fixture.handed.handedOffTo",
  byId0.get(ids.handed)?.handedOffTo === ids.handedChild ||
    byId0.get(ids.handed)?.lineage?.handedOffTo === ids.handedChild,
  `row=${JSON.stringify({ handedOffTo: byId0.get(ids.handed)?.handedOffTo, lineage: byId0.get(ids.handed)?.lineage })}`,
);

// 标记 inactive 夹具（真 hub API）
const inactiveRes = await api("POST", `/v1/sessions/${ids.inactive}/inactive`, { inactive: true });
check("hub.fixture.inactive.marked", inactiveRes.status === 200 && inactiveRes.body?.inactive === true, `status=${inactiveRes.status} body=${JSON.stringify(inactiveRes.body)}`);
const list0b = await api("GET", "/v1/sessions?limit=1000");
const rowInactive = (list0b.body?.sessions ?? []).find((r) => r.id === ids.inactive);
check("hub.fixture.inactive.row", rowInactive?.inactive === true, `row=${JSON.stringify({ inactive: rowInactive?.inactive, live: rowInactive?.live })}`);

// ================= Phase A: 正控主链路 =================
console.log("== Phase A: positive chain (offline -> pending+waiting -> wakeOffline resume -> session_start drain once) ==");
const nowA = Date.now();
const boardA = makeBoard("positive", { optIn: true });
const taskIdMain = seedOfflineNotifyTask(boardA, ids.main, nowA, "d1 positive chain");
const pendingA = pendingFiles(ids.main);
const waitingA = waitingEntries(ids.main);
const msgIdMain = pendingA.length === 1 ? JSON.parse(fs.readFileSync(path.join(pendingDir(ids.main), pendingA[0]), "utf8")).id : null;
summary.phases.positiveSeed = { taskId: taskIdMain, pendingFiles: pendingA, waiting: waitingA, messageId: msgIdMain };
check("seed.pending.written", pendingA.length === 1, `files=${pendingA.join(",")}`);
check(
  "seed.waiting.bySession.written",
  waitingA.some((e) => e.source === "mailbox" && e.ref === msgIdMain) && typeof waitingA[0]?.deadline === "string",
  JSON.stringify(waitingA),
);
const rowMainBefore = (await api("GET", "/v1/sessions?limit=1000")).body?.sessions?.find((r) => r.id === ids.main);
check(
  "pre.wake.main.offline-and-waiting-visible-in-waiting-file",
  rowMainBefore?.live === false && rowMainBefore?.inactive === false,
  `live=${rowMainBefore?.live} inactive=${rowMainBefore?.inactive}`,
);

const dbA = openDb({ env: boardA.env });
let wakeA1;
const countA1 = makeCountingFetch();
try {
  wakeA1 = await wakeOffline(dbA, { env: boardA.env, now: nowA + 3000 }, { allowed: () => true, fetchImpl: countA1.fetchImpl });
} finally {
  dbA.close();
}
summary.phases.positiveWake = { summary: wakeA1, fetchCalls: countA1.calls };
const postsA1 = countA1.calls.filter((c) => c.method === "POST");
const getsA1 = countA1.calls.filter((c) => c.method === "GET");
check("wake.enabled.attempted.resumed", wakeA1.enabled === true && wakeA1.candidates === 1 && wakeA1.attempted === 1 && wakeA1.resumed === 1, JSON.stringify(wakeA1));
check("wake.prefetch.get-once", getsA1.length === 1 && /\/v1\/sessions\?limit=1000$/.test(getsA1[0].url), `gets=${getsA1.length} url=${getsA1[0]?.url}`);
check("wake.post.resume.once", postsA1.length === 1 && /\/v1\/sessions$/.test(postsA1[0].url), `posts=${postsA1.length} url=${postsA1[0]?.url}`);
check(
  "wake.post.body.id-cwd-no-boot-no-prompt",
  postsA1[0]?.body?.id === ids.main &&
    postsA1[0]?.body?.cwd === WORK &&
    !("boot" in (postsA1[0]?.body ?? {})) &&
    !("prompt" in (postsA1[0]?.body ?? {})),
  JSON.stringify(postsA1[0]?.body),
);
check("wake.post.uses-primary-token", postsA1[0]?.authorization === `Bearer ${TOKEN}`, `auth=${postsA1[0]?.authorization}`);

// 等待假 pi 启动并执行 session_start drain
const drainA = await waitForDrain(ids.main, "fake-pi", 1, 8000);
const spawnA = spawnEntriesFor(ids.main);
summary.phases.positiveDrain = { drain: drainA, spawn: spawnA };
check("resume.spawns.exactly-once", spawnA.length === 1 && Number.isInteger(spawnA[0]?.pid), `spawns=${spawnA.length}`);
check(
  "session_start.drain.once",
  drainA.length === 1 && drainA[0]?.sent === 1 && drainA[0]?.texts?.[0]?.includes("taskboard") && drainA[0]?.texts?.[0]?.includes("d1 drill done"),
  JSON.stringify(drainA),
);
check("drain.pending.emptied", pendingFiles(ids.main).length === 0, `pending=${pendingFiles(ids.main).join(",")}`);
const waitingAfterDrain = waitingEntries(ids.main);
check(
  "drain.waiting.revoked",
  !waitingAfterDrain.some((e) => e.source === "mailbox" && e.ref === msgIdMain),
  JSON.stringify(waitingAfterDrain),
);

// hub 当前态：同 id live + Q10 观测字段
const listAfter = await api("GET", "/v1/sessions?limit=1000");
const rowMainAfter = (listAfter.body?.sessions ?? []).find((r) => r.id === ids.main);
summary.phases.positiveHubRow = rowMainAfter;
check(
  "hub.main.live.same-id-same-pid",
  rowMainAfter?.live === true && rowMainAfter?.pid === spawnA[0]?.pid,
  `live=${rowMainAfter?.live} pid=${rowMainAfter?.pid} spawnPid=${spawnA[0]?.pid}`,
);
check(
  "hub.main.waiting-observability-cleared",
  rowMainAfter?.waiting === false && rowMainAfter?.expectWakeCount === 0,
  `waiting=${rowMainAfter?.waiting} expectWakeCount=${rowMainAfter?.expectWakeCount}`,
);
check(
  "audit.event.wake_resumed",
  taskEvents(boardA, taskIdMain, "pump.wake_resumed").length === 1,
  JSON.stringify(taskEvents(boardA, taskIdMain, "pump.wake_resumed")),
);

// ---------- Phase D: 阴控「重复 message id 不重复投递」 ----------
console.log("== Phase D: negative control (duplicate id replay must not drain twice) ==");
const replay = spawnSync(
  process.execPath,
  [MAILBOX_BIN, "--session-id", ids.main, "--from", "taskboard", "--id", String(msgIdMain), "--follow-up", "--queue-if-offline", "duplicate replay of first message"],
  { env: boardA.env, encoding: "utf8", timeout: 15000 },
);
check("replay.queue.same-id.exit0", replay.status === 0 && /queued/.test(replay.stdout), `rc=${replay.status} out=${replay.stdout.trim()}`);
const drainReplay = spawnSync(process.execPath, [path.join(HERE, "drain-once.mjs"), ids.main], {
  env: boardA.env,
  cwd: WORK,
  encoding: "utf8",
  timeout: 20000,
});
const drainLinesD = await waitForDrain(ids.main, "drain-once", 1, 3000);
summary.phases.duplicateDrain = { rc: drainReplay.status, stdout: drainReplay.stdout, stderr: drainReplay.stderr, drainLines: drainLinesD };
check("replay.drain-once.rc0", drainReplay.status === 0, `rc=${drainReplay.status} err=${drainReplay.stderr.trim()}`);
check("replay.no-duplicate-delivery", drainLinesD.length === 1 && drainLinesD[0]?.sent === 0, JSON.stringify(drainLinesD));
check("replay.pending-dropped", pendingFiles(ids.main).length === 0, `pending=${pendingFiles(ids.main).join(",")}`);
check(
  "replay.waiting-revoked",
  !waitingEntries(ids.main).some((e) => e.source === "mailbox" && e.ref === msgIdMain),
  JSON.stringify(waitingEntries(ids.main)),
);

// ---------- Phase C: 阴控「已 live 不重复 POST」 ----------
console.log("== Phase C: negative control (already-live must not re-POST / re-spawn) ==");
const queueLive = spawnSync(
  process.execPath,
  [MAILBOX_BIN, "--session-id", ids.main, "--from", "taskboard", "--id", "msg-d1-live-2", "--follow-up", "--queue-if-offline", "second message while live"],
  { env: boardA.env, encoding: "utf8", timeout: 15000 },
);
check("seed2.queue-if-offline.exit0", queueLive.status === 0 && /queued/.test(queueLive.stdout), `rc=${queueLive.status} out=${queueLive.stdout.trim()} err=${queueLive.stderr.trim()}`);
const pendingLive2 = pendingFiles(ids.main);
const dbA2 = openDb({ env: boardA.env });
let wakeA2;
const countA2 = makeCountingFetch();
try {
  wakeA2 = await wakeOffline(dbA2, { env: boardA.env, now: nowA + 3_000 + 120_000 }, { allowed: () => true, fetchImpl: countA2.fetchImpl });
} finally {
  dbA2.close();
}
summary.phases.alreadyLiveWake = { summary: wakeA2, fetchCalls: countA2.calls };
const postsA2 = countA2.calls.filter((c) => c.method === "POST");
check(
  "alreadyLive.no-post-no-spawn",
  wakeA2.attempted === 0 && wakeA2.resumed === 0 && postsA2.length === 0 && spawnEntriesFor(ids.main).length === 1,
  `summary=${JSON.stringify(wakeA2)} posts=${postsA2.length} spawns=${spawnEntriesFor(ids.main).length}`,
);
check("alreadyLive.pending-kept", pendingLive2.includes("msg-d1-live-2.json"), `pending=${pendingLive2.join(",")}`);
check("alreadyLive.drain-not-rerun", drainEntriesFor(ids.main, "fake-pi").length === 1, `drainLines=${drainEntriesFor(ids.main, "fake-pi").length}`);
check(
  "alreadyLive.rejected-event",
  taskEvents(boardA, taskIdMain, "pump.wake_rejected").some((e) => e.detail?.reason === "already-live"),
  JSON.stringify(taskEvents(boardA, taskIdMain, "pump.wake_rejected").map((e) => e.detail?.reason)),
);

// ================= Phase B1: 阴控 opt-in 关 =================
console.log("== Phase B1: negative control (opt-in off ⇒ zero hub calls) ==");
const nowB = Date.now();
const boardOff = makeBoard("optout", { optIn: false });
const taskIdOff = seedOfflineNotifyTask(boardOff, ids.optout, nowB, "d1 optout control");
const pendingOff = pendingFiles(ids.optout);
check("optout.seed.pending", pendingOff.length === 1 && waitingEntries(ids.optout).length > 0, `pending=${pendingOff.join(",")} waiting=${waitingEntries(ids.optout).length}`);
const dbOff = openDb({ env: boardOff.env });
let wakeOff;
const countOff = makeCountingFetch();
try {
  wakeOff = await wakeOffline(dbOff, { env: boardOff.env, now: nowB + 3000 }, { allowed: () => true, fetchImpl: countOff.fetchImpl });
} finally {
  dbOff.close();
}
summary.phases.optOut = { summary: wakeOff, fetchCalls: countOff.calls };
check("optout.enabled-false-zero-calls", wakeOff.enabled === false && wakeOff.attempted === 0 && countOff.calls.length === 0, `summary=${JSON.stringify(wakeOff)} calls=${countOff.calls.length}`);
check("optout.no-spawn-pending-kept", spawnEntriesFor(ids.optout).length === 0 && pendingFiles(ids.optout).length === 1, `spawns=${spawnEntriesFor(ids.optout).length} pending=${pendingFiles(ids.optout).length}`);
check("optout.waiting-kept", waitingEntries(ids.optout).length > 0, JSON.stringify(waitingEntries(ids.optout)));

// ================= Phase B2: 阴控 inactive / handedOffTo / 未知 id =================
console.log("== Phase B2: negative controls (inactive / handedOffTo / unknown ⇒ hard reject, zero POST) ==");
const nowN = Date.now();
const boardNeg = makeBoard("negative", { optIn: true });
const taskIdInactive = seedOfflineNotifyTask(boardNeg, ids.inactive, nowN, "d1 inactive control");
const taskIdHanded = seedOfflineNotifyTask(boardNeg, ids.handed, nowN, "d1 handed control");
const taskIdUnknown = seedOfflineNotifyTask(boardNeg, ids.unknown, nowN, "d1 unknown control");
for (const [label, sid] of [
  ["inactive", ids.inactive],
  ["handed", ids.handed],
  ["unknown", ids.unknown],
]) {
  check(`neg.seed.${label}`, pendingFiles(sid).length === 1 && waitingEntries(sid).length > 0, `pending=${pendingFiles(sid).length} waiting=${waitingEntries(sid).length}`);
}
const dbNeg = openDb({ env: boardNeg.env });
let wakeNeg;
const countNeg = makeCountingFetch();
try {
  wakeNeg = await wakeOffline(dbNeg, { env: boardNeg.env, now: nowN + 3000 }, { allowed: () => true, fetchImpl: countNeg.fetchImpl });
} finally {
  dbNeg.close();
}
summary.phases.negative = { summary: wakeNeg, fetchCalls: countNeg.calls };
const postsNeg = countNeg.calls.filter((c) => c.method === "POST");
check("neg.no-post", postsNeg.length === 0, `posts=${postsNeg.length} calls=${countNeg.calls.map((c) => `${c.method} ${c.url}`).join(" | ")}`);
check("neg.attempted-zero", wakeNeg.candidates === 3 && wakeNeg.attempted === 0 && wakeNeg.resumed === 0, JSON.stringify(wakeNeg));
check(
  "neg.rejected-reasons",
  ["inactive", "handed-off", "unknown"].every((reason) =>
    [...taskEvents(boardNeg, taskIdInactive, "pump.wake_rejected"), ...taskEvents(boardNeg, taskIdHanded, "pump.wake_rejected"), ...taskEvents(boardNeg, taskIdUnknown, "pump.wake_rejected")].some(
      (e) => e.detail?.reason === reason,
    ),
  ),
  JSON.stringify(
    [taskIdInactive, taskIdHanded, taskIdUnknown].map((tid) => taskEvents(boardNeg, tid, "pump.wake_rejected").map((e) => e.detail?.reason)),
  ),
);
check(
  "neg.no-spawn-no-new-session",
  spawnEntriesFor(ids.inactive).length === 0 &&
    spawnEntriesFor(ids.handed).length === 0 &&
    spawnEntriesFor(ids.unknown).length === 0 &&
    !((await api("GET", "/v1/sessions?limit=1000")).body?.sessions ?? []).some((r) => r.id === ids.unknown),
  `spawns=${spawnEntriesFor(ids.inactive).length}/${spawnEntriesFor(ids.handed).length}/${spawnEntriesFor(ids.unknown).length}`,
);
check(
  "neg.pending-kept",
  pendingFiles(ids.inactive).length === 1 && pendingFiles(ids.handed).length === 1 && pendingFiles(ids.unknown).length === 1,
  `pending=${pendingFiles(ids.inactive).length}/${pendingFiles(ids.handed).length}/${pendingFiles(ids.unknown).length}`,
);

// ================= 收尾 =================
summary.totals = {
  spawnMain: spawnEntriesFor(ids.main).length,
  drainMainLines: drainEntriesFor(ids.main, "fake-pi").length,
  drainMainSent: drainEntriesFor(ids.main, "fake-pi")[0]?.sent ?? null,
  duplicateDrainSent: drainLinesD[0]?.sent ?? null,
  positivePosts: postsA1.length,
  alreadyLivePosts: postsA2.length,
  negativePosts: postsNeg.length,
  negativeFetches: countNeg.calls.length,
};
fs.writeFileSync(path.join(TMP, "driver-summary.json"), JSON.stringify(summary, null, 2));
console.log(`DRIVER SUMMARY failures=${summary.failures} totals=${JSON.stringify(summary.totals)}`);
process.exit(summary.failures === 0 ? 0 : 1);
