// contract v4 additive：判活/回收派生层与 hub auto-status 冻结实现「对拍」。
// 覆盖 H1/H3/D1、fail-open、stale waiting 两档 grace、parkedStateOf 优先级。
import assert from "node:assert/strict";
import test from "node:test";

import {
  AUTO_API_VERSION,
  CONTRACT_VERSION,
  OFF_IDLE_MS,
  PARKED_GRACE_MS,
  WAITING_GRACE_MS,
  activeExpectWakeOf,
  isStaleParked,
  isStaleWaiting,
  normalizeAutoDetail,
  parkedExemptOf,
  parkedStateOf,
  wakeTimesOf,
} from "../contract.mjs";

const NOW = Date.parse("2026-12-26T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

test("v4 常量与版本号（additive）", () => {
  assert.equal(AUTO_API_VERSION, 4);
  assert.equal(CONTRACT_VERSION, 4);
  assert.equal(PARKED_GRACE_MS, 300000);
  assert.equal(WAITING_GRACE_MS, 1800000);
  assert.equal(OFF_IDLE_MS, 30000);
});

test("normalizeAutoDetail：空输入 fail-open；v1/v2 缺字段按旧字段派生", () => {
  const empty = normalizeAutoDetail(null);
  assert.equal(empty.available, false);
  assert.equal(empty.parked, false);
  assert.equal(empty.inactive, true);
  assert.deepEqual(empty.expectWake, []);

  const v1 = normalizeAutoDetail({ found: true, keepAlive: false, pendingTimers: 1, pendingBg: 0, reasons: [] });
  assert.equal(v1.available, true);
  assert.equal(v1.pendingWork, true);
  assert.equal(v1.parked, false, "v1 只有 pending 不算 parked（hub 口径）");
  assert.equal(v1.waiting, false);
  assert.deepEqual(v1.reasons, ["timer"]);
  assert.equal(v1.inactive, false);

  const v2 = normalizeAutoDetail({ found: true, parked: true, pendingWork: true, nextWakeAt: iso(NOW + 1000) });
  assert.equal(v2.parked, true);
  assert.equal(v2.baseNextWakeAt, iso(NOW + 1000));
});

test("H1：waiting deadline 不混入 baseNextWakeAt / wakeTimesOf 的 timer/bg 档", () => {
  const waitAt = iso(NOW - 600000); // 10min 前，已过 PARKED_GRACE 但未过 WAITING_GRACE? 有 deadline 则已过期
  const timerAt = iso(NOW - 60000);
  const detail = normalizeAutoDetail({
    found: true,
    keepAlive: false,
    pendingTimers: 1,
    pendingBg: 0,
    idleDueAt: null,
    nextWakeAt: waitAt,
    expectWake: [{ source: "mailbox", since: iso(NOW - 1000), deadline: waitAt, ref: "m1" }],
    timerDueAts: [timerAt],
  });
  assert.equal(detail.baseNextWakeAt, null, "nextWakeAt 命中 expectWake deadline 被剔除，回退 idleDueAt=null");
  assert.equal(detail.nextWakeAt, waitAt, "展示用 nextWakeAt 仍取最早候选");
  assert.deepEqual(wakeTimesOf(detail), [Date.parse(timerAt)], "timerDueAts 进入，waiting deadline 不混入");
});

test("H3：waiting:true + expectWake:[] 只看条目 ⇒ 走显式 off（fail-open 可回收）", () => {
  const detail = normalizeAutoDetail({ found: true, keepAlive: false, waiting: true, expectWake: [] });
  assert.equal(detail.waiting, true, "原字段回显");
  assert.equal(detail.parked, false, "parked 只看 expectWake 条目");
  assert.equal(detail.inactive, true);
  assert.deepEqual(detail.reasons, []);
  const st = parkedStateOf(detail, NOW);
  assert.equal(st.parked, false);
  assert.equal(st.exempt, false);
  assert.equal(st.thresholdOverride, OFF_IDLE_MS);
});

test("activeExpectWakeOf / isStaleWaiting：deadline 与 null-deadline 30min 两档", () => {
  const detail = normalizeAutoDetail({
    found: true,
    expectWake: [
      { source: "mailbox", since: iso(NOW - 1000), deadline: iso(NOW + 1000), ref: "future" },
      { source: "taskboard", since: iso(NOW - 1000), deadline: iso(NOW - 1), ref: "expired" },
      { source: "mailbox", since: iso(NOW - 29 * 60000), deadline: null, ref: "null-in-grace" },
      { source: "mailbox", since: iso(NOW - 31 * 60000), deadline: null, ref: "null-stale" },
    ],
  });
  const active = activeExpectWakeOf(detail, NOW);
  assert.deepEqual(active.map((e) => e.ref), ["future", "null-in-grace"]);
  assert.equal(isStaleWaiting(detail, NOW), false);
  const allExpired = normalizeAutoDetail({
    found: true,
    expectWake: [{ source: "mailbox", since: iso(NOW - 31 * 60000), deadline: null, ref: "x" }],
  });
  assert.equal(isStaleWaiting(allExpired, NOW), true);
  assert.equal(isStaleWaiting(normalizeAutoDetail({ found: true, expectWake: [] }), NOW), false, "无条目保守 false");
});

test("parkedStateOf 优先级：failOpen > keepAlive > futureWake > activeWaiting > stale/off", () => {
  assert.deepEqual(parkedStateOf(null, NOW), {
    parked: false,
    exempt: false,
    thresholdOverride: null,
    staleWaiting: false,
    staleParked: false,
    failOpen: true,
  });
  assert.equal(parkedExemptOf(null, NOW), null);

  const keep = normalizeAutoDetail({ found: true, keepAlive: true });
  const stKeep = parkedStateOf(keep, NOW);
  assert.equal(stKeep.parked, true);
  assert.equal(stKeep.exempt, true);
  assert.equal(parkedExemptOf(keep, NOW), true);

  const futureTimer = normalizeAutoDetail({
    found: true,
    keepAlive: false,
    pendingTimers: 1,
    timerDueAts: [iso(NOW + 60000)],
  });
  const stFuture = parkedStateOf(futureTimer, NOW);
  assert.equal(stFuture.parked, true);
  assert.equal(stFuture.exempt, true);
  assert.equal(stFuture.thresholdOverride, null);

  const activeWait = normalizeAutoDetail({
    found: true,
    expectWake: [{ source: "mailbox", since: iso(NOW), deadline: iso(NOW + 60000), ref: "m" }],
  });
  assert.equal(parkedStateOf(activeWait, NOW).exempt, true);

  const off = normalizeAutoDetail({ found: true, keepAlive: false, pendingTimers: 0, pendingBg: 0 });
  const stOff = parkedStateOf(off, NOW);
  assert.equal(stOff.parked, false);
  assert.equal(stOff.exempt, false);
  assert.equal(stOff.thresholdOverride, OFF_IDLE_MS);
});

test("D1：stale parked 仅 keepAlive=false 且时间信息全逾期才成立；无时间信息保守豁免", () => {
  const staleTimer = normalizeAutoDetail({
    found: true,
    keepAlive: false,
    pendingTimers: 1,
    timerDueAts: [iso(NOW - PARKED_GRACE_MS - 1000)],
  });
  assert.equal(isStaleParked(staleTimer, NOW), true);
  const st = parkedStateOf(staleTimer, NOW);
  assert.equal(st.staleParked, true);
  assert.equal(st.exempt, false);
  assert.equal(st.thresholdOverride, 0);

  // 同输入但 keepAlive=true ⇒ 永久豁免
  assert.equal(isStaleParked({ ...staleTimer, keepAlive: true }, NOW), false);

  // 有 pendingWork 但无任何时间信息 ⇒ 证不出过期，保守豁免
  const noTimes = normalizeAutoDetail({ found: true, keepAlive: false, pendingTimers: 1 });
  assert.equal(isStaleParked(noTimes, NOW), false);
  assert.equal(parkedStateOf(noTimes, NOW).exempt, true);
});

test("stale waiting 且无 pendingWork ⇒ thresholdOverride=0；有 pendingWork 无时间信息 ⇒ 保守豁免", () => {
  const staleWait = normalizeAutoDetail({
    found: true,
    keepAlive: false,
    expectWake: [{ source: "mailbox", since: iso(NOW), deadline: iso(NOW - 1), ref: "m" }],
  });
  const st = parkedStateOf(staleWait, NOW);
  assert.equal(st.staleWaiting, true);
  assert.equal(st.parked, false);
  assert.equal(st.exempt, false);
  assert.equal(st.thresholdOverride, 0);

  const both = normalizeAutoDetail({
    found: true,
    keepAlive: false,
    pendingTimers: 1,
    expectWake: [{ source: "mailbox", since: iso(NOW), deadline: iso(NOW - 1), ref: "m" }],
  });
  assert.equal(parkedStateOf(both, NOW).exempt, true, "pendingWork 无 timer 时间信息 ⇒ 保守豁免");
});

test("wakeTimesOf：去重前全量收集 idle/next/timer/bg，手搭 detail 无 base 时退回 next 但剔除 expect deadline", () => {
  const waitAt = iso(NOW + 5000);
  const times = wakeTimesOf({
    idleDueAt: iso(NOW + 1000),
    nextWakeAt: waitAt,
    timerDueAts: [iso(NOW + 2000)],
    bgDeadlines: [iso(NOW + 3000)],
    expectWake: [{ deadline: waitAt }],
  });
  assert.deepEqual(times, [NOW + 1000, NOW + 2000, NOW + 3000], "nextWakeAt 命中 expect deadline 被剔除");
});
