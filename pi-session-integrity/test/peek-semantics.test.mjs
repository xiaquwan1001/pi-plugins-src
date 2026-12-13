// 0.6.0「打开 ≠ 写者」语义自证（延迟升级）：session_start 先建 `mode:"viewer"` 的指针，
// 首次真的写才把**同一份指针**升为 `mode:"owner"`。宿主桩与 `test/guard.test.mjs` 同一套。
//
// 为什么 viewer 也要写指针（而不是只写 claim）：外部 hub 读 `owners/<key>` 判「有没有活会话」；
// 看到 no-pointer 会再 spawn 一个 pi 写同一份 jsonl（双写）。viewer 指针让 hub 看得见人，
// 新版 hub 看到 mode=viewer 就不会 spawn（走 peek）；老 hub 把 viewer 当活 owner ⇒ attach 只读，也不 spawn。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as core from "../core.mjs";
import { createGuard } from "../src/guard.mjs";

/** 只收钩子的假宿主：本用例不跑 pi。 */
function fakePi() {
  const registered = new Map();
  return { registered, on(event, handler) { registered.set(event, handler); } };
}

function withEnv(name, value, run) {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return run();
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

/** 一份完整（尾行不残缺）的会话文件：避免 session_start 里的修尾写路径被触发。 */
function makeSession(root, name = "s.jsonl") {
  const file = path.join(root, "sessions", "proj", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = { type: "session", version: 3, id: `sess-${name}`, timestamp: new Date().toISOString(), cwd: root };
  const message = { type: "message", id: "e0", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "hi" } };
  fs.writeFileSync(file, [header, message].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return file;
}

function ctxFor(file) {
  return { sessionManager: { getSessionFile: () => file }, ui: { notify() {} } };
}

test("(a) session_start 后指针存在且 mode=viewer，claim 不是写者", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-peek-"));
  const agentDir = path.join(root, "agent");
  const file = makeSession(root);

  withEnv("PI_CODING_AGENT_DIR", agentDir, () => {
    const pi = fakePi();
    const guard = createGuard(pi, { core });
    try {
      pi.registered.get("session_start")({ reason: "startup" }, ctxFor(file));

      assert.equal(fs.existsSync(core.ownerPath(file)), true, "viewer 也要占指针（hub 靠它看见人、不 spawn）");
      assert.equal(core.readOwnerMode(file), "viewer", "打开会话 = viewer 态");
      assert.equal(core.readOwner(file)?.mode, "viewer");
      const claim = core.readClaim(file);
      assert.equal(claim?.mode, "viewer");
      assert.equal(core.claimIsWriter(claim, { selfPid: -1 }), false, "viewer 不计入写者");
      assert.equal(guard.state().amOwner, false);
      assert.equal(guard.state().viewer, true);
    } finally {
      pi.registered.get("session_shutdown")({}, ctxFor(file));
    }
  });
});

test("(b) 首写后同一指针路径升为 mode=owner，claimIsWriter 为真", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-peek-"));
  const agentDir = path.join(root, "agent");
  const file = makeSession(root);

  withEnv("PI_CODING_AGENT_DIR", agentDir, () => {
    const pi = fakePi();
    const guard = createGuard(pi, { core });
    try {
      const ctx = ctxFor(file);
      pi.registered.get("session_start")({ reason: "startup" }, ctx);
      const pointerPath = core.ownerPath(file);
      const viewerToken = core.readOwner(file)?.token;
      assert.equal(core.readOwnerMode(file), "viewer", "前提：打开时是 viewer");

      pi.registered.get("agent_start")({}, ctx);

      assert.equal(core.ownerPath(file), pointerPath, "升级不换路径（同一份指针）");
      assert.equal(core.readOwnerMode(file), "owner", "首次真的要写 ⇒ 升为 owner");
      assert.equal(core.readOwner(file)?.token, viewerToken, "升级沿用 viewer 的 token（同一持有者）");
      assert.equal(guard.state().amOwner, true);
      const claim = core.readClaim(file);
      assert.equal(claim?.mode, "session");
      assert.equal(core.claimIsWriter(claim, { selfPid: -1 }), true, "写者的 claim 必须计入写者");
      assert.ok(core.detectConflicts(file, { agentDir, selfPid: -1 }).owner);
    } finally {
      pi.registered.get("session_shutdown")({}, ctxFor(file));
    }
  });
});

test("(c) 目标会话只有 viewer（另一活进程打开看了一眼）⇒ session_before_switch 不 cancel", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-peek-"));
  const agentDir = path.join(root, "agent");
  const target = makeSession(root, "target.jsonl");
  const current = makeSession(root, "current.jsonl");

  withEnv("PI_CODING_AGENT_DIR", agentDir, () => {
    // 另一进程（ppid 一定活着）只是打开 target 看了一眼：viewer 指针 + viewer claim，不写
    assert.equal(core.ensureViewerPointer(target, { pid: process.ppid }, { agentDir }).ok, true);
    core.writeClaim(target, { pid: process.ppid, mode: "viewer", agentDir });

    const detection = core.detectConflicts(target, { agentDir, selfPid: process.pid });
    assert.equal(detection.risk, false, `只有 viewer 不算冲突：${detection.reasons.join(",")}`);
    assert.equal(detection.viewers.length, 1, "viewer 要能被看见（展示用）");
    assert.deepEqual(detection.others, []);

    const pi = fakePi();
    const guard = createGuard(pi, { core });
    try {
      const ctx = ctxFor(current);
      pi.registered.get("session_start")({ reason: "startup" }, ctx);
      const result = pi.registered.get("session_before_switch")({ targetSessionFile: target }, ctx);
      assert.notDeepEqual(result, { cancel: true }, "只有 viewer 的会话必须能切进去（fail-open 方向）");
      assert.equal(result, undefined);
    } finally {
      pi.registered.get("session_shutdown")({}, ctxFor(current));
    }
  });
});

test("(d) 旧读方兼容：只读 pid 字段的老 hub 在 viewer 态仍判 alive（退化为只读跟随，不 spawn）", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-peek-"));
  const agentDir = path.join(root, "agent");
  const file = makeSession(root);

  withEnv("PI_CODING_AGENT_DIR", agentDir, () => {
    const pi = fakePi();
    const guard = createGuard(pi, { core });
    try {
      pi.registered.get("session_start")({ reason: "startup" }, ctxFor(file));

      // 老 hub 的读法：只认 pid 是正整数 + 心跳新鲜（不认 mode，未知字段忽略）
      const raw = JSON.parse(fs.readFileSync(core.ownerPath(file), "utf8"));
      assert.equal(Number.isInteger(raw.pid) && raw.pid > 0, true, "旧读方判活的第一条前提");
      assert.equal(core.ownerAlive(raw, { agentDir }), true, "viewer 指针对旧读方也是「活会话」⇒ 不 spawn");
      assert.equal(raw.mode, "viewer", "新读方还能看出它只是 viewer");
      assert.equal(core.readOwnerMode(file), "viewer");
    } finally {
      pi.registered.get("session_shutdown")({}, ctxFor(file));
    }
  });
});

// ---- 缺口 A（reviewer finding 4）：另一活进程只持 viewer 指针时，首写必须能接管（Q2 发送即接管）。
// 否则新来的写者只能当 writing-follower 而**继续写** ⇒ 两个进程同时追加同一份 jsonl（D2 要防的双写）。
// 跨进程现场用 process.ppid 扮演「另一个 pi」：guard 自己的 pid 是 process.pid，两者在指针判活上等价。

/** notify 记录器：缺口 B 要验「只提示一次」。 */
function recordingCtx(file) {
  const notes = [];
  return { notes, ctx: { sessionManager: { getSessionFile: () => file }, ui: { notify(message, level) { notes.push({ message, level }); } } } };
}

test("(a) 另一进程只是 viewer 持针 ⇒ 本进程首写接管为 owner，原 viewer 不再持针", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-peek-"));
  const agentDir = path.join(root, "agent");
  const file = makeSession(root);

  withEnv("PI_CODING_AGENT_DIR", agentDir, () => {
    // 进程 A：打开看了一眼（viewer 指针 + viewer claim），没写
    assert.equal(core.ensureViewerPointer(file, { pid: process.ppid, token: "viewer-a" }, { agentDir }).ok, true);
    core.writeClaim(file, { pid: process.ppid, token: "viewer-a", mode: "viewer", agentDir });
    assert.equal(core.readOwnerMode(file, { agentDir }), "viewer");

    const pi = fakePi();
    const guard = createGuard(pi, { core });
    const { ctx, notes } = recordingCtx(file);
    try {
      pi.registered.get("session_start")({ reason: "startup" }, ctx);
      assert.equal(guard.state().amOwner, false, "A 持 viewer 指针时，B 打开只是 follower");
      assert.equal(guard.state().amViewer, false);
      assert.equal(core.readOwner(file, { agentDir }).token, "viewer-a", "session_start 不覆盖 A 的指针");

      pi.registered.get("agent_start")({}, ctx);

      assert.equal(guard.state().amOwner, true, "首写 ⇒ 接管活 viewer");
      assert.equal(core.readOwnerMode(file, { agentDir }), "owner", "同一份指针升为 owner");
      const now = core.readOwner(file, { agentDir });
      assert.equal(now.pid, process.pid, "指针换成接管者");
      assert.notEqual(now.token, "viewer-a", "接管换新 token ⇒ A 不再是持针者");
      assert.equal(core.refreshOwner(file, { agentDir, token: "viewer-a" }), null, "A 的心跳刷不上了");
      assert.equal(core.readClaim(file, { agentDir })?.mode, "session", "B 的 claim 是写者");
      assert.equal(
        notes.filter((n) => n.message.includes("已接管这份会话的写权")).length,
        1,
        "接管要可审计地提示一次（说明原持有者只是「在看」）",
      );
    } finally {
      pi.registered.get("session_shutdown")({}, ctx);
    }
  });
});

test("(b) 原 viewer 随后要写 ⇒ 必须重新裁定：活 owner 不给写权，只能 follower", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-peek-"));
  const agentDir = path.join(root, "agent");
  const file = makeSession(root);

  withEnv("PI_CODING_AGENT_DIR", agentDir, () => {
    // 两个进程的现场：A 先 viewer 占位，B 首写接管
    assert.equal(core.ensureViewerPointer(file, { pid: process.ppid, token: "viewer-a" }, { agentDir }).ok, true);
    const b = core.tryClaimOwner(file, { token: "writer-b" }, { agentDir });
    assert.equal(b.ok, true);
    assert.equal(b.tookOverViewer, true);

    // A 下一拍刷不上心跳 ⇒ 重新裁定：接管被拒（指针已是活 owner），它自己的 claim 也不许自称写者
    assert.equal(core.refreshOwner(file, { agentDir, token: "viewer-a" }), null);
    const aRetry = core.tryClaimOwner(file, { token: "viewer-a", pid: process.ppid }, { agentDir });
    assert.equal(aRetry.ok, false);
    assert.equal(aRetry.reason, "owned-by-live-process");
    assert.equal(core.readOwner(file, { agentDir }).token, "writer-b", "A 抢不回写权");
    core.writeClaim(file, { pid: process.ppid, token: "viewer-a", mode: "follower", agentDir });
    const aClaim = core.readClaim(file, { agentDir });
    assert.equal(core.claimIsWriter(aClaim, { agentDir, selfPid: -1 }), false, "重新裁定的 A 只能登记 follower");

    const detection = core.detectConflicts(file, { agentDir, selfPid: -1 });
    assert.equal(detection.owner?.pid, process.pid);
    assert.equal(detection.owner?.mode, "owner");
  });
});

test("(c) 阴性：活 owner 指针 ⇒ 新进程首写不得接管（只能 follower）", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-peek-"));
  const agentDir = path.join(root, "agent");
  const file = makeSession(root);

  withEnv("PI_CODING_AGENT_DIR", agentDir, () => {
    // 另一活进程是真写者
    assert.equal(core.tryClaimOwner(file, { pid: process.ppid, token: "owner-a" }, { agentDir }).ok, true);
    core.writeClaim(file, { pid: process.ppid, token: "owner-a", mode: "session", agentDir });

    const pi = fakePi();
    const guard = createGuard(pi, { core });
    const { ctx } = recordingCtx(file);
    try {
      pi.registered.get("session_start")({ reason: "startup" }, ctx);
      pi.registered.get("agent_start")({}, ctx);

      assert.equal(guard.state().amOwner, false, "活 owner 不可接管");
      assert.equal(guard.state().writingAsFollower, true, "只能当「正在写的跟随者」（会告警主人）");
      const pointer = core.readOwner(file, { agentDir });
      assert.equal(pointer.token, "owner-a", "写者的指针一个字节都不许动");
      assert.equal(core.readOwnerMode(file, { agentDir }), "owner");
      assert.equal(core.readClaim(file, { agentDir })?.mode, "session", "跟随时若真在写，claim 要诚实报写者");
    } finally {
      pi.registered.get("session_shutdown")({}, ctx);
    }
  });
});

test("(d) 只有 owner 才写入：viewer 态没有任何写者证据", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-peek-"));
  const agentDir = path.join(root, "agent");
  const file = makeSession(root);

  withEnv("PI_CODING_AGENT_DIR", agentDir, () => {
    const pi = fakePi();
    const guard = createGuard(pi, { core });
    const { ctx } = recordingCtx(file);
    try {
      pi.registered.get("session_start")({ reason: "startup" }, ctx);

      assert.equal(core.readOwnerMode(file, { agentDir }), "viewer", "viewer 指针不是 owner");
      assert.equal(core.claimIsWriter(core.readClaim(file, { agentDir }), { agentDir, selfPid: -1 }), false);
      const detection = core.detectConflicts(file, { agentDir, selfPid: -1 });
      assert.equal(detection.risk, false, `viewer 不构成风险：${detection.reasons.join(",")}`);
      assert.deepEqual(detection.others, []);
      assert.equal(guard.state().amOwner, false);
    } finally {
      pi.registered.get("session_shutdown")({}, ctx);
    }
  });
});

// ---- 缺口 B（reviewer finding 5）：心跳以前只 refreshOwner；指针被外部删/被接管后本进程既不重建也不提示
// ⇒ hub 看到 no-pointer 会再 spawn 一个 pi（D2 想避免的）。

test("(e) 指针被外部删除 ⇒ 下一拍心跳重建 mode:\"viewer\"（owner 态则重建 owner）", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-peek-"));
  const agentDir = path.join(root, "agent");
  const file = makeSession(root);

  withEnv("PI_CODING_AGENT_DIR", agentDir, () => {
    const pi = fakePi();
    const guard = createGuard(pi, { core });
    const { ctx } = recordingCtx(file);
    try {
      pi.registered.get("session_start")({ reason: "startup" }, ctx);
      assert.equal(core.readOwnerMode(file, { agentDir }), "viewer");

      fs.rmSync(core.ownerPath(file));
      guard.scan(ctx, "test");

      assert.equal(fs.existsSync(core.ownerPath(file)), true, "viewer 指针被删后要重建（否则 hub 会 spawn）");
      assert.equal(core.readOwnerMode(file, { agentDir }), "viewer");
      assert.equal(core.readOwner(file, { agentDir }).pid, process.pid);
      assert.equal(guard.state().amViewer, true, "重建成功 ⇒ 仍是 viewer 持针者");

      // owner 也走同一条重建：删掉后再一拍，重试 tryClaimOwner 拿回 write 权
      pi.registered.get("agent_start")({}, ctx);
      assert.equal(guard.state().amOwner, true);
      fs.rmSync(core.ownerPath(file));
      guard.scan(ctx, "test");
      assert.equal(core.readOwnerMode(file, { agentDir }), "owner", "owner 指针被删后重建成 owner");
      assert.equal(guard.state().amOwner, true);
    } finally {
      pi.registered.get("session_shutdown")({}, ctx);
    }
  });
});

test("(f) 被 takeover 后一拍不再自称 owner：降 follower + 只提示一次", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-peek-"));
  const agentDir = path.join(root, "agent");
  const file = makeSession(root);

  withEnv("PI_CODING_AGENT_DIR", agentDir, () => {
    const pi = fakePi();
    const guard = createGuard(pi, { core });
    const { ctx, notes } = recordingCtx(file);
    try {
      pi.registered.get("session_start")({ reason: "startup" }, ctx);
      const mine = core.readOwner(file, { agentDir });
      const takeover = {
        ...mine,
        token: "writer-b",
        pid: process.ppid,
        startTime: core.procStartTime(process.ppid),
        mode: "owner",
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(core.ownerPath(file), `${JSON.stringify(takeover)}\n`);

      guard.scan(ctx, "test");
      assert.equal(guard.state().amOwner, false, "refreshOwner 失败后不再自称 owner");
      assert.equal(guard.state().amViewer, false);
      assert.equal(guard.state().lastRoleFollow, true, "降级为 follower");
      assert.equal(core.readClaim(file, { agentDir })?.mode, "viewer", "没在写 ⇒ 不谎报写者");
      assert.equal(core.readOwner(file, { agentDir }).token, "writer-b", "不许把接管者的指针改回去");
      const followerNotes = () => notes.filter((n) => n.message.includes("跟随者登记"));
      assert.equal(followerNotes().length, 1, "降级要提示一次");

      guard.scan(ctx, "test");
      assert.equal(followerNotes().length, 1, "心跳不重复弹（沿用 notify 一次性写法）");
    } finally {
      pi.registered.get("session_shutdown")({}, ctx);
    }
  });
});

// ---- 缺口 C（reviewer finding 1）：同一进程对**同一文件**再 session_start（/resume 同文件、reload 后再 start）

test("(g) self-pid 的 owner 指针 + 再 session_start ⇒ 仍是 owner（token 不变，不降成 viewer）", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-peek-"));
  const agentDir = path.join(root, "agent");
  const file = makeSession(root);

  withEnv("PI_CODING_AGENT_DIR", agentDir, () => {
    const pi = fakePi();
    const guard = createGuard(pi, { core });
    const { ctx } = recordingCtx(file);
    try {
      pi.registered.get("session_start")({ reason: "startup" }, ctx);
      pi.registered.get("agent_start")({}, ctx);
      assert.equal(core.readOwnerMode(file, { agentDir }), "owner", "前提：首写后指针是本进程的 owner");
      const ownerToken = core.readOwner(file, { agentDir })?.token;

      // 同进程对同一文件再来一次 session_start（/resume 同文件、reload 后 start）
      pi.registered.get("session_start")({ reason: "resume" }, ctx);

      assert.equal(core.readOwnerMode(file, { agentDir }), "owner", "正在写的 owner 不许被降成 viewer");
      assert.equal(core.readOwner(file, { agentDir })?.token, ownerToken, "持针身份不因再打开而换 token");
      assert.equal(core.readOwner(file, { agentDir })?.pid, process.pid);
      assert.equal(guard.state().amOwner, true, "进程仍在写 ⇒ 只是又一次 self-pid 刷新");
      assert.equal(guard.state().amViewer, false);
      assert.equal(core.readClaim(file, { agentDir })?.mode, "session", "claim 仍报写者（不是 viewer）");
    } finally {
      pi.registered.get("session_shutdown")({}, ctx);
    }
  });
});

// ---- 缺口 D（reviewer finding 2）：降 follower 后永不重建 ⇒ hub 见 no-pointer 会 spawn

test("(h) viewer 被接管→降 follower→接管者 releaseOwner→退避 4 拍后重建 mode:viewer", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-peek-"));
  const agentDir = path.join(root, "agent");
  const file = makeSession(root);

  withEnv("PI_CODING_AGENT_DIR", agentDir, () => {
    const pi = fakePi();
    const guard = createGuard(pi, { core });
    const { ctx } = recordingCtx(file);
    try {
      pi.registered.get("session_start")({ reason: "startup" }, ctx);
      assert.equal(core.readOwnerMode(file, { agentDir }), "viewer");

      // 另一活进程首写接管（Q2）：指针换成它的 owner + 新 token，本进程下一拍就刷不上了
      const mine = core.readOwner(file, { agentDir });
      const takeover = {
        ...mine,
        token: "writer-b",
        pid: process.ppid,
        startTime: core.procStartTime(process.ppid),
        mode: "owner",
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(core.ownerPath(file), `${JSON.stringify(takeover)}\n`);

      guard.scan(ctx, "test");
      assert.equal(guard.state().lastRoleFollow, true, "被接管 ⇒ 降 follower");
      assert.equal(guard.state().amViewer, false);

      // 接管者收工让位：删掉指针 ⇒ 从这一刻起没人占位，本进程是唯一还开着这份会话的进程
      assert.equal(core.releaseOwner(file, { agentDir, token: "writer-b" }), true);
      assert.equal(fs.existsSync(core.ownerPath(file)), false);

      // 退避：第 1~3 拍不动手（活主人持针期间不该每拍都去打一遍）
      for (let beat = 1; beat <= 3; beat += 1) {
        guard.scan(ctx, "test");
        assert.equal(fs.existsSync(core.ownerPath(file)), false, `第 ${beat} 拍还在退避，不该抢针`);
      }
      // 第 4 拍（FOLLOWER_RETRY_BEATS）重试 openAsViewer ⇒ 重建 viewer 指针
      guard.scan(ctx, "test");
      assert.equal(fs.existsSync(core.ownerPath(file)), true, "退避到期必须有指针（否则 hub 见 no-pointer 会 spawn）");
      assert.equal(core.readOwnerMode(file, { agentDir }), "viewer", "重建以 viewer 身份（打开会话 ≠ 写者）");
      assert.equal(core.readOwner(file, { agentDir })?.pid, process.pid);
      assert.equal(guard.state().amViewer, true);
      assert.equal(guard.state().lastRoleFollow, false, "重建成功即回到 viewer 持针者");
    } finally {
      pi.registered.get("session_shutdown")({}, ctx);
    }
  });
});
