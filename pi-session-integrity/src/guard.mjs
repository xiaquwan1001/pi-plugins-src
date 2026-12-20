/**
 * 会话守卫的运行时状态机 + 钩子（原 `extensions/session-guard.ts:203-587`）。
 *
 * 职责：只回答「这份会话文件现在是谁在写」并登记 claim / 主人指针 / 分歧点快照。
 * 命令面在 `commands.mjs`、core 的运行时装载在 `core-loader.mjs`；扩展入口只剩装配。
 * 内部按语义段拆为 `guard-roles.mjs`（claimNow / ensureRole / openAsViewer / dropClaim）与
 * `guard-scan.mjs`（scan / selfCheck / 心跳定时），本文件只做 env 读取、状态装配与钩子接线。
 *
 * 为什么 env 在 `createGuard` **调用时**读（不在模块顶层）：扩展一次 import 只有一份模块实例，
 * 顶层读 env 会把「第一次激活时的环境」冻给后续所有守卫；放进工厂则一个进程里多份守卫（不同 core 桩）
 * 各读各的，测试也能直接断言这一点。
 *
 * `core` 由装配层注入（`deps.core`），本模块不自己 import core：活的是哪份 core 只由 core-loader 决定。
 */
import fs from "node:fs";
import crypto from "node:crypto";
import { notify, normalizeGuardInstance, statSize } from "./guard-utils.mjs";
import { createGuardRoles } from "./guard-roles.mjs";
import { createGuardScanner } from "./guard-scan.mjs";

// 纯 helper 实现在 ./guard-utils.mjs；保留既有导出名，命令面与测试的 import 路径不变。
export { fmtBytes, notify } from "./guard-utils.mjs";

/**
 * 装配一份守卫：注册 6 个钩子，返回命令面需要的三个接缝。
 *
 * @param pi 宿主 ExtensionAPI（只在这里 `pi.on`，扩展入口不碰钩子）
 * @param deps `{ core }` —— core.mjs 的装载结果
 * @returns `scan` 立即扫一轮 / `state` 命令面要显示的角色与冲突批次 / `config` 本次生效的 env 口径
 */
export function createGuard(pi, { core }) {
  /**
   * 本守卫的实例标识（0.8.0）：一个 node 进程托管多个会话时，它是「哪个会话在写」的那一维。
   * 顺序：`PI_SESSION_INTEGRITY_INSTANCE` / 旧名 `PI_SESSION_GUARD_INSTANCE`（宿主/测试显式声明）→
   * `PI_SESSION_INSTANCE`（宿主通用变量）→ 本进程随机 `p<pid>-<8hex>`。一次 createGuard 一个值，
   * 同一守卫整个生命周期不变（心跳/重建/收工都用它）。
   */
  const INSTANCE =
    normalizeGuardInstance(core.envValue("INSTANCE", "")) ||
    normalizeGuardInstance(process.env.PI_SESSION_INSTANCE ?? "") ||
    `p${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const BEAT_MS = Number(core.envValue("BEAT_MS", 15_000));
  const SCAN_MS = Number(core.envValue("SCAN_MS", 60_000));
  const SCAN_MB = Number(core.envValue("SCAN_MB", 0)); // 0 = 不限制
  const DEBUG = core.envValue("DEBUG", "0") === "1";
  /**
   * 统一静默开关（跨插件同一口径）：`PI_RUNTIME_QUIET=1/on/true/yes` 时不装心跳 setInterval，
   * 与 `PI_SESSION_INTEGRITY_OFF=off` 同样的定时器语义；钩子/显式命令不变。
   */
  const QUIET = ["1", "on", "true", "yes"].includes(String(process.env.PI_RUNTIME_QUIET ?? "").trim().toLowerCase());
  const DEBUG_LOG = core.envValue("DEBUG_LOG", "/tmp/pi-session-integrity-debug.log");
  /** 软信号（空闲期增长/截短）要连续观察到几次才报（防 pi 自己的零散追加误报）。 */
  const SOFT_STREAK = Number(core.envValue("SOFT_STREAK", 2));
  /**
   * follower 多久重试一次「指针还在不在」（拍数）。为什么是 4 拍：拍宽就是 `BEAT_MS`（默认 15 s），
   * 4 拍 ≈ 1 min —— 指针 TTL/心跳是 45 s/15 s，接管者至少有一次心跳机会；再密会在活主人持针期间
   * 无用功，太稀则「接管者让位后」本进程空窗过久，hub 看到 no-pointer 就会再 spawn 一个 pi。
   */
  const FOLLOWER_RETRY_BEATS = 4;
  const config = { INSTANCE, BEAT_MS, SCAN_MS, SCAN_MB, DEBUG, QUIET, DEBUG_LOG, SOFT_STREAK, FOLLOWER_RETRY_BEATS };

  /** 守卫的可变状态：roles / scan 共用同一个对象（每份守卫各自一份）。 */
  const state = {
    sessionFile: null,
    lastCtx: null,
    timer: null,
    token: null,
    startedAt: null,
    /** 上一次「我们知道文件该有多大」的读数（用于空闲期外来增长判定）。 */
    baselineSize: null,
    oursDirty: false,
    softStreak: 0,
    softReported: false,
    lastProcScan: 0,
    lastClaimPrune: 0,
    lastScanAt: 0,
    /** 当前冲突批次的指纹：同一批 writer 只告警/落快照一次。 */
    episode: null,
    checkpoint: null,
    // ---- 0.5.0 主人指针：同一份会话只许一个 owner；抢不到的登记为 follower（不拦输入）
    ownerToken: null,
    amOwner: false,
    /** 0.6.0：只持有 `mode:"viewer"` 的指针（打开会话、还没写），不是写者。 */
    amViewer: false,
    /** 已经就「谁是主人」提示过谁（只用于去重，避免每个心跳都弹一次）。 */
    followerNotifiedFor: null,
    /** 最近一次选举结果（状态面板用）：false = 主人，true = follower。 */
    lastRoleFollow: false,
    /**
     * follower 退避重试计数（见 `FOLLOWER_RETRY_BEATS`）。只数「排不上队」的拍，成功持针就归零。
     */
    followerBeats: 0,
    /**
     * follower 正在跑回合：这时它**真的会写**会话文件，claim 必须改登记成写者，
     * 否则主人那边会因为「跟随者不算写者」而漏掉告警（0.5.0 的诚实口径就靠这一条）。
     */
    writingAsFollower: false,
    /**
     * 本进程正跑着回合（`agent_start` → `agent_settled`/`session_shutdown`）。
     * 与 `writingAsFollower` 同生命周期，但独立存在：主人指针被别人接管后 `amOwner` 会掉，
     * 而回合仍在写这份文件 —— 这一维就是「丢主但仍在写」的事实。
     */
    inTurn: false,
  };

  const dbg = (tag, detail = "") => {
    if (!DEBUG) return;
    try {
      fs.appendFileSync(
        DEBUG_LOG,
        `${new Date().toISOString()} pid=${process.pid} file=${state.sessionFile ?? "null"} ${tag} ${detail}\n`,
      );
    } catch {
      /* 排障日志不是关键路径 */
    }
  };

  const roles = createGuardRoles({ core, state, config, dbg });
  const scanner = createGuardScanner({ core, state, config, roles, dbg });

  pi.on("session_start", (event, ctx) => {
    state.lastCtx = ctx;
    state.sessionFile = ctx.sessionManager.getSessionFile() ?? null;
    state.token = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
    state.startedAt = new Date().toISOString();
    state.episode = null;
    state.checkpoint = null;
    state.softStreak = 0;
    state.softReported = false;
    state.oursDirty = false;
    state.lastProcScan = 0;
    state.lastClaimPrune = 0;
    // 新会话 = 重新选一次（旧指针可能还落在上一个会话文件上）
    state.ownerToken = null;
    state.amOwner = false;
    state.amViewer = false;
    state.lastRoleFollow = false;
    state.followerBeats = 0;
    state.writingAsFollower = false;
    state.inTurn = false;
    state.followerNotifiedFor = null;
    scanner.stopTimer();
    state.baselineSize = state.sessionFile ? statSize(state.sessionFile) : null;
    if (!state.sessionFile || !core.enabled()) {
      dbg("start", `reason=${event.reason} no-file`);
      return;
    }
    // 0.6.0：打开会话 ≠ 写者。以 `mode:"viewer"` 建/刷主人指针（外部 hub 能看见人、不 spawn），
    // 但**不在这里抢 owner**；首次真的写（agent_start / 显式写命令 / 修尾）才把同一文件升为 owner。
    // 心跳那一拍若发现指针被删/被接管，会按角色重建一次（见 claimNow / rebuildPointer）。
    roles.openAsViewer(ctx, `start:${event.reason}`);
    scanner.selfCheck(ctx, `start:${event.reason}`);
    scanner.startTimer();
  });

  pi.on("agent_start", (event, ctx) => {
    if (ctx) state.lastCtx = ctx;
    state.oursDirty = true;
    state.inTurn = true;
    if (!state.sessionFile) return;
    // 首次要写：先抢主人指针，再登记成写者（抢不到就是「正在写的跟随者」，主人下一拍会看到多写风险）
    if (!state.amOwner) roles.ensureRole(ctx, "turn:agent_start");
    if (!state.amOwner && !state.writingAsFollower) state.writingAsFollower = true;
    roles.claimNow();
  });

  pi.on("agent_settled", (_event, ctx) => {
    state.lastCtx = ctx;
    state.oursDirty = false;
    state.writingAsFollower = false;
    state.inTurn = false;
    if (!state.sessionFile) state.sessionFile = ctx.sessionManager.getSessionFile() ?? null;
    state.baselineSize = state.sessionFile ? statSize(state.sessionFile) : null;
    scanner.scan(ctx, "settled");
  });

  pi.on("session_compact", (_event, ctx) => {
    state.lastCtx = ctx;
    state.baselineSize = state.sessionFile ? statSize(state.sessionFile) : null;
    scanner.scan(ctx, "compact");
  });

  // 切进一个正被别人写的会话 = 主动变成第二个 writer。除非显式关掉，这里直接拒绝并说清理由。
  pi.on("session_before_switch", (event, ctx) => {
    state.lastCtx = ctx;
    if (!core.enabled() || !event.targetSessionFile || !core.cancelSwitchEnabled()) return;
    const target = event.targetSessionFile;
    if (!fs.existsSync(target)) return;
    let detection;
    try {
      detection = core.detectConflicts(target, { scanProc: true, legacyShadow: true, selfPid: process.pid, selfInstance: INSTANCE });
    } catch (error) {
      dbg("before_switch_error", String(error));
      return;
    }
    if (!detection.risk) {
      // 目标会话只有 viewer（0.6.0：别人只是打开看了一眼、还没写）时不算冲突：
      // claimIsWriter 把 viewer 排除在写者之外 ⇒ 这里 risk=false ⇒ 放行。宁可多放行一次也不误拦
      // （fail-open 方向：误拦会把「看一眼」变成「写保护」）。
      // 顺手清掉目标会话的失效 claim（进程已退出但文件还在），别让下次误判。
      try {
        const stale = core.readClaim(target, { instance: INSTANCE, selfInstance: INSTANCE });
        if (stale && !core.claimAlive(stale, { selfInstance: INSTANCE }))
          fs.rmSync(core.claimPath(target, { instance: stale.instance ?? INSTANCE }), { force: true });
      } catch {
        /* 清理不是关键路径 */
      }
      return;
    }
    notify(
      ctx,
      `🛟 拒绝切进这个会话：${core.describeOthers(detection.others)} 正在写它。\n` +
        `两个进程同时追加会把历史写成双叉。确认对方已经退出后再切，或临时用 PI_SESSION_INTEGRITY_CANCEL_SWITCH=off 关掉这道闸。`,
      "warning",
    );
    return { cancel: true };
  });

  pi.on("session_shutdown", (_event, _ctx) => {
    scanner.stopTimer();
    // 先让指针位置（否则死指针要等 TTL 才能被接手），再撤自己的 claim。
    // 自己只是 viewer（打开到退出都没写过）⇒ 删掉 viewer 指针（没占写者位）；
    // mode=owner ⇒ 现有 releaseOwner 让位语义不变（只删 token 对得上的那份）。
    if (state.sessionFile && state.ownerToken && (state.amOwner || state.amViewer)) {
      try {
        core.releaseOwner(state.sessionFile, { token: state.ownerToken });
      } catch (error) {
        dbg("owner_release_error", String(error));
      }
    }
    roles.dropClaim();
    state.sessionFile = null;
    state.token = null;
    state.ownerToken = null;
    state.amOwner = false;
    state.amViewer = false;
    state.writingAsFollower = false;
    state.inTurn = false;
    state.followerNotifiedFor = null;
  });

  /**
   * 显式写路径（`/session-integrity-fork` 等）在动会话文件之前调它：先抢主人指针，再登记成写者。
   * 与 `agent_start` 同一条延迟认领口径：打开会话时不抢，真要写时才抢。
   */
  const claimForWrite = (ctx, origin) => {
    if (!state.sessionFile || !state.token) return null;
    if (!state.amOwner) roles.ensureRole(ctx, `write:${origin}`);
    if (!state.amOwner && !state.writingAsFollower) state.writingAsFollower = true;
    return roles.claimNow();
  };

  return {
    scan: scanner.scan,
    claimForWrite,
    state: () => ({
      amOwner: state.amOwner,
      amViewer: state.amViewer,
      instance: INSTANCE,
      lastRoleFollow: state.lastRoleFollow,
      // viewer = 进程开着会话、但既不是主人也没在写（0.6.0 的默认状态）
      viewer: !state.amOwner && !state.inTurn && !state.writingAsFollower,
      episode: state.episode,
      checkpoint: state.checkpoint,
      writingAsFollower: state.writingAsFollower,
      inTurn: state.inTurn,
      lastScanAt: state.lastScanAt,
    }),
    config: { beatMs: BEAT_MS, scanMs: SCAN_MS, scanMb: SCAN_MB, softStreak: SOFT_STREAK },
  };
}
