/**
 * 会话守卫的运行时状态机 + 钩子（原 `extensions/session-guard.ts:203-587`）。
 *
 * 职责：只回答「这份会话文件现在是谁在写」并登记 claim / 主人指针 / 分歧点快照。
 * 命令面在 `commands.mjs`、core 的运行时装载在 `core-loader.mjs`；扩展入口只剩装配。
 *
 * 为什么 env 在 `createGuard` **调用时**读（不在模块顶层）：扩展一次 import 只有一份模块实例，
 * 顶层读 env 会把「第一次激活时的环境」冻给后续所有守卫；放进工厂则一个进程里多份守卫（不同 core 桩）
 * 各读各的，测试也能直接断言这一点。
 *
 * `core` 由装配层注入（`deps.core`），本模块不自己 import core：活的是哪份 core 只由 core-loader 决定。
 */
import fs from "node:fs";

export const fmtBytes = (bytes) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
};

export const notify = (ctx, message, level) => {
  if (!ctx) return;
  try {
    ctx.ui.notify(message, level);
  } catch {
    /* notify 不是关键路径 */
  }
};

function statSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
}

/**
 * 装配一份守卫：注册 6 个钩子，返回命令面需要的三个接缝。
 *
 * @param pi 宿主 ExtensionAPI（只在这里 `pi.on`，扩展入口不碰钩子）
 * @param deps `{ core }` —— core.mjs 的装载结果
 * @returns `scan` 立即扫一轮 / `state` 命令面要显示的角色与冲突批次 / `config` 本次生效的 env 口径
 */
export function createGuard(pi, { core }) {
  const BEAT_MS = Number(core.envValue("BEAT_MS", 15_000));
  const SCAN_MS = Number(core.envValue("SCAN_MS", 60_000));
  const SCAN_MB = Number(core.envValue("SCAN_MB", 32));
  const DEBUG = core.envValue("DEBUG", "0") === "1";
  const DEBUG_LOG = core.envValue("DEBUG_LOG", "/tmp/pi-session-integrity-debug.log");
  /** 软信号（空闲期增长/截短）要连续观察到几次才报（防 pi 自己的零散追加误报）。 */
  const SOFT_STREAK = Number(core.envValue("SOFT_STREAK", 2));

  let sessionFile = null;
  let lastCtx = null;
  let timer = null;
  let token = null;
  let startedAt = null;
  /** 上一次「我们知道文件该有多大」的读数（用于空闲期外来增长判定）。 */
  let baselineSize = null;
  let oursDirty = false;
  let softStreak = 0;
  let softReported = false;
  let lastProcScan = 0;
  let lastClaimPrune = 0;
  let lastScanAt = 0;
  /** 当前冲突批次的指纹：同一批 writer 只告警/落快照一次。 */
  let episode = null;
  let checkpoint = null;
  // ---- 0.5.0 主人指针：同一份会话只许一个 owner；抢不到的登记为 follower（不拦输入）
  let ownerToken = null;
  let amOwner = false;
  /** 已经就「谁是主人」提示过谁（只用于去重，避免每个心跳都弹一次）。 */
  let followerNotifiedFor = null;
  /** 最近一次选举结果（状态面板用）：false = 主人，true = follower。 */
  let lastRoleFollow = false;
  /**
   * follower 正在跑回合：这时它**真的会写**会话文件，claim 必须改登记成写者，
   * 否则主人那边会因为「跟随者不算写者」而漏掉告警（0.5.0 的诚实口径就靠这一条）。
   */
  let writingAsFollower = false;
  /**
   * 本进程正跑着回合（`agent_start` → `agent_settled`/`session_shutdown`）。
   * 与 `writingAsFollower` 同生命周期，但独立存在：主人指针被别人接管后 `amOwner` 会掉，
   * 而回合仍在写这份文件 —— 这一维就是「丢主但仍在写」的事实。
   */
  let inTurn = false;

  const dbg = (tag, detail = "") => {
    if (!DEBUG) return;
    try {
      fs.appendFileSync(
        DEBUG_LOG,
        `${new Date().toISOString()} pid=${process.pid} file=${sessionFile ?? "null"} ${tag} ${detail}\n`,
      );
    } catch {
      /* 排障日志不是关键路径 */
    }
  };

  const stopTimer = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  const claimNow = () => {
    if (!sessionFile || !token) return null;
    // 指针刷在 claim 之前：先确认「我还是主人」，claim 才敢报 owner
    if (amOwner && ownerToken) {
      const refreshed = core.refreshOwner(sessionFile, { token: ownerToken });
      if (!refreshed) {
        dbg("owner_lost", `token=${ownerToken}`);
        amOwner = false;
        // 丢主但仍在写：指针被别人接手了，本轮的写入不会因此停下 ⇒ 不能谎报 follower
        if (inTurn) writingAsFollower = true;
      }
    }
    try {
      const result = core.writeClaim(sessionFile, {
        token,
        startedAt: startedAt ?? undefined,
        cwd: process.cwd(),
        beatMs: BEAT_MS,
        // 只「挂着」= follower；一旦跑回合（或丢主时还在跑）就是真写者，不许用 follower 标签压掉主人的告警
        mode: amOwner || writingAsFollower || inTurn ? "session" : "follower",
      });
      return result.claim;
    } catch (error) {
      dbg("claim_error", String(error));
      return null;
    }
  };

  /**
   * 选举一次：抢到指针 = owner；抢不到 = follower（登记一笔，让主人看得见谁在看）。
   * 只在角色变化时提示，心跳里不重复弹。
   */
  const ensureRole = (ctx, origin) => {
    if (!sessionFile || !token) return null;
    if (amOwner && ownerToken) return "owner";
    let result;
    try {
      result = core.tryClaimOwner(
        sessionFile,
        { token: ownerToken ?? undefined, cwd: process.cwd(), pid: process.pid },
        { attempts: 3 },
      );
    } catch (error) {
      dbg("owner_error", String(error));
      return amOwner ? "owner" : null;
    }
    if (result.ok) {
      ownerToken = result.owner.token;
      amOwner = true;
      lastRoleFollow = false;
      followerNotifiedFor = null;
      dbg("owner_claim", `${origin} pid=${process.pid} adopted=${Boolean(result.adopted)}`);
      if (result.adopted) {
        notify(ctx, "🛟 已接手这份会话（原主人心跳过期或已退出）：从现在起只有你在写它。", "info");
      }
      return "owner";
    }
    const heldBy = result.owner;
    amOwner = false;
    lastRoleFollow = true;
    dbg("follower", `${origin} ownedBy=${heldBy?.pid ?? "?"} reason=${result.reason}`);
    if (heldBy?.pid && heldBy.pid !== followerNotifiedFor) {
      followerNotifiedFor = heldBy.pid;
      const age = heldBy.updatedAt ? Math.max(0, Math.round((Date.now() - Date.parse(heldBy.updatedAt)) / 1000)) : null;
      notify(
        ctx,
        `🛟 跟随者登记：这份会话的主人是指标 pid ${heldBy.pid}${age === null ? "" : `（心跳 ${age}s 前）`}。\n` +
          `本插件只登记、**不拦输入** —— 你在这里发的消息仍会写进同一个文件并与主人分叉。\n` +
          `把话交给主人（pi-mailbox / 只读跟随），或用 /session-integrity-fork 让位，才不会多出一条支。`,
        "warning",
      );
    }
    return "follower";
  };

  const dropClaim = () => {
    if (!sessionFile || !token) return;
    try {
      core.clearClaim(sessionFile, { token });
    } catch (error) {
      dbg("claim_clear_error", String(error));
    }
  };

  /** 硬信号命中时：一条告警 + 一个一次性分歧点快照（同一批 writer 只做一次）。 */
  const handleHardConflict = (ctx, detection, origin) => {
    const key = `${detection.others
      .map((row) => row.pid)
      .sort((a, b) => a - b)
      .join(",")}|${detection.reasons.slice().sort().join(",")}`;
    if (episode === key) return;
    episode = key;

    try {
      const shot = core.checkpointConflict(sessionFile, detection);
      checkpoint = shot?.path ?? null;
    } catch (error) {
      dbg("checkpoint_error", String(error));
      checkpoint = null;
    }

    const who = core.describeOthers(detection.others);
    const legacyNote = detection.legacy?.active
      ? `另一个仍在跑 0.3.0 的 pi 进程（旧影子 ${
          detection.legacy.ageMs === null ? "刚刚" : `${Math.round(detection.legacy.ageMs / 1000)}s 前`
        }同步过）`
      : "";
    const whoAll = [detection.others.length ? who : "", legacyNote].filter(Boolean).join("；") || "未知进程";
    const soft = detection.reasons.includes("fd") ? "（/proc: 有进程以写方式打开着它）" : "";
    notify(
      ctx,
      `🛟 检测到「多进程同写」风险${soft}：${whoAll} 也在用这份会话文件。\n` +
        `已留一个分歧点快照${checkpoint ? `（${checkpoint}）` : "（读不到文件，只记录事件）"}，不再复制任何历史。\n` +
        `要彻底避开双写，用 /session-integrity-fork 换到自己的新会话文件继续（当前文件留给对方）。`,
      "warning",
    );
    dbg("conflict", `${origin} pid=${detection.others.map((row) => row.pid).join(",")}`);
  };

  /**
   * 一轮检测：claim 心跳先刷新（让别的实例能看到我们），再看硬信号（claim / proc fd），
   * 最后看软信号（空闲期增长/截短，只报告）。
   */
  const scan = (ctx, origin, opts = {}) => {
    if (!sessionFile || !core.enabled()) return null;
    // 每个心跳都先确认角色：主人刷指针；follower 发现指针过期就顺手接手（崩溃后的自动接管）
    ensureRole(ctx, origin);
    claimNow();
    if (!fs.existsSync(sessionFile)) return null;
    const now = Date.now();
    const wantProc = opts.force || now - lastProcScan >= SCAN_MS;

    let stat = null;
    try {
      stat = fs.statSync(sessionFile);
    } catch {
      stat = null;
    }
    // 软信号：我们没在写，文件却变了
    let growth = false;
    let truncated = false;
    if (stat && baselineSize !== null && !oursDirty) {
      if (stat.size > baselineSize) growth = true;
      else if (stat.size < baselineSize) truncated = true;
    }
    if (growth || truncated) {
      softStreak += 1;
      if (softStreak >= SOFT_STREAK && !softReported) {
        softReported = true;
        const delta = stat ? stat.size - (baselineSize ?? stat.size) : 0;
        notify(
          ctx,
          `🛟 我在空闲时这份会话文件${growth ? `又长了 ${fmtBytes(delta)}` : `被截短了 ${fmtBytes(-delta)}`}` +
            `（本人没在写）。可能是另一个不带本插件的进程在写，也可能只是 pi 自己的零散追加。\n` +
            `用 /session-integrity-check 看现场；确认是外部进程就用 /session-integrity-fork 让位。`,
          "warning",
        );
      }
    } else {
      softStreak = 0;
    }
    if (stat) baselineSize = stat.size;

    // 清掉「登记者进程确实已经不在」的 claim 残骸（强杀/崩溃留的），每 5 分钟一次。
    if (now - lastClaimPrune >= 5 * 60_000) {
      lastClaimPrune = now;
      try {
        const pruned = core.pruneStaleClaims({ selfPid: process.pid });
        if (pruned.removed) dbg("claim_prune", `removed=${pruned.removed}`);
      } catch (error) {
        dbg("claim_prune_error", String(error));
      }
    }

    const detection = core.detectConflicts(sessionFile, {
      scanProc: wantProc,
      legacyShadow: true,
      selfPid: process.pid,
    });
    if (wantProc) lastProcScan = now;
    lastScanAt = now;
    dbg(
      "scan",
      `${origin} risk=${detection.risk} reasons=${detection.reasons.join(",")} others=${detection.others.length} proc=${wantProc} growth=${growth} truncated=${truncated}`,
    );

    if (detection.risk) handleHardConflict(ctx, detection, origin);
    else if (episode) {
      episode = null;
      checkpoint = null;
      notify(ctx, "🛟 多写风险解除：那份会话不再有别的活进程在写它。", "info");
    }
    return { detection, growth, truncated };
  };

  const startTimer = () => {
    stopTimer();
    if (!sessionFile || !core.enabled() || BEAT_MS <= 0) return;
    timer = setInterval(() => {
      scan(lastCtx, "timer");
    }, Math.max(1000, BEAT_MS));
    timer.unref?.();
  };

  const selfCheck = (ctx, origin) => {
    if (!sessionFile || !core.enabled()) return;
    if (!fs.existsSync(sessionFile)) {
      dbg("check", `${origin} no-file-yet`);
      return;
    }
    // 尾半行（上次进程被杀留下的）：先落证再截掉，阻止「半行 + 新 JSON 粘成垃圾行」。
    const info = core.inspect(sessionFile, { maxScanBytes: SCAN_MB * 1024 * 1024 });
    if (!info.missing && info.tailPartial && !info.tailFresh) {
      try {
        const repaired = core.repairTail(sessionFile);
        if (repaired.repaired) {
          notify(
            ctx,
            `🛟 会话尾行不完整（${repaired.removedBytes} 字节，通常是上次进程没写完）：已把孤儿字节存到 ${repaired.orphanPath} 并截到最后一个完整行。`,
            "info",
          );
        }
      } catch (error) {
        dbg("repair_error", String(error));
      }
    }

    scan(ctx, `check:${origin}`, { force: true });
  };

  pi.on("session_start", (event, ctx) => {
    lastCtx = ctx;
    sessionFile = ctx.sessionManager.getSessionFile() ?? null;
    token = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
    startedAt = new Date().toISOString();
    episode = null;
    checkpoint = null;
    softStreak = 0;
    softReported = false;
    oursDirty = false;
    lastProcScan = 0;
    lastClaimPrune = 0;
    // 新会话 = 重新选一次（旧指针可能还落在上一个会话文件上）
    ownerToken = null;
    amOwner = false;
    lastRoleFollow = false;
    writingAsFollower = false;
    inTurn = false;
    followerNotifiedFor = null;
    stopTimer();
    baselineSize = sessionFile ? statSize(sessionFile) : null;
    if (!sessionFile || !core.enabled()) {
      dbg("start", `reason=${event.reason} no-file`);
      return;
    }
    // 先选主人（抢指针），再登记 claim + 检测：后来者从第一秒就知道自己是 follower。
    ensureRole(ctx, `start:${event.reason}`);
    selfCheck(ctx, `start:${event.reason}`);
    startTimer();
  });

  pi.on("agent_start", () => {
    oursDirty = true;
    inTurn = true;
    if (!amOwner && sessionFile) {
      // 跟随者开跑了：立刻把自己改登记成写者（主人下一拍就会看到多写风险）
      writingAsFollower = true;
      claimNow();
    }
  });

  pi.on("agent_settled", (_event, ctx) => {
    lastCtx = ctx;
    oursDirty = false;
    writingAsFollower = false;
    inTurn = false;
    if (!sessionFile) sessionFile = ctx.sessionManager.getSessionFile() ?? null;
    baselineSize = sessionFile ? statSize(sessionFile) : null;
    scan(ctx, "settled");
  });

  pi.on("session_compact", (_event, ctx) => {
    lastCtx = ctx;
    baselineSize = sessionFile ? statSize(sessionFile) : null;
    scan(ctx, "compact");
  });

  // 切进一个正被别人写的会话 = 主动变成第二个 writer。除非显式关掉，这里直接拒绝并说清理由。
  pi.on("session_before_switch", (event, ctx) => {
    lastCtx = ctx;
    if (!core.enabled() || !event.targetSessionFile || !core.cancelSwitchEnabled()) return;
    const target = event.targetSessionFile;
    if (!fs.existsSync(target)) return;
    let detection;
    try {
      detection = core.detectConflicts(target, { scanProc: true, legacyShadow: true, selfPid: process.pid });
    } catch (error) {
      dbg("before_switch_error", String(error));
      return;
    }
    if (!detection.risk) {
      // 顺手清掉目标会话的失效 claim（进程已退出但文件还在），别让下次误判。
      try {
        const stale = core.readClaim(target);
        if (stale && !core.claimAlive(stale)) fs.rmSync(core.claimPath(target), { force: true });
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
    stopTimer();
    // 先让主人位置（否则死指针要等 TTL 才能被接手），再撤自己的 claim
    if (sessionFile && ownerToken) {
      try {
        core.releaseOwner(sessionFile, { token: ownerToken });
      } catch (error) {
        dbg("owner_release_error", String(error));
      }
    }
    dropClaim();
    sessionFile = null;
    token = null;
    ownerToken = null;
    amOwner = false;
    writingAsFollower = false;
    inTurn = false;
    followerNotifiedFor = null;
  });

  return {
    scan,
    state: () => ({ amOwner, lastRoleFollow, episode, checkpoint, writingAsFollower, inTurn, lastScanAt }),
    config: { beatMs: BEAT_MS, scanMs: SCAN_MS, scanMb: SCAN_MB, softStreak: SOFT_STREAK },
  };
}
