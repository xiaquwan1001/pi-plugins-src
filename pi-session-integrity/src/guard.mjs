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
import crypto from "node:crypto";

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

/** 实例值规范化折叠的一次性告警（与 `src/paths.mjs:warnInstanceFold` 同一口径；只提示，不改判定）。 */
let guardInstanceFoldWarned = false;
function normalizeGuardInstance(raw) {
  const text = String(raw ?? "");
  if (text === "") return "";
  const normalized = text.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 32);
  if (normalized !== text && !guardInstanceFoldWarned) {
    guardInstanceFoldWarned = true;
    console.warn(
      `🛟 实例值 ${JSON.stringify(text)} 被规范化折叠成 ${JSON.stringify(normalized)}（只留 [A-Za-z0-9_.-]、最长 32 字符）；` +
        "不同原始值可能落到同一身份，宿主要给每个会话唯一且合规的实例值。",
    );
  }
  return normalized;
}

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
  const DEBUG_LOG = core.envValue("DEBUG_LOG", "/tmp/pi-session-integrity-debug.log");
  /** 软信号（空闲期增长/截短）要连续观察到几次才报（防 pi 自己的零散追加误报）。 */
  const SOFT_STREAK = Number(core.envValue("SOFT_STREAK", 2));
  /**
   * follower 多久重试一次「指针还在不在」（拍数）。为什么是 4 拍：拍宽就是 `BEAT_MS`（默认 15 s），
   * 4 拍 ≈ 1 min —— 指针 TTL/心跳是 45 s/15 s，接管者至少有一次心跳机会；再密会在活主人持针期间
   * 无用功，太稀则「接管者让位后」本进程空窗过久，hub 看到 no-pointer 就会再 spawn 一个 pi。
   */
  const FOLLOWER_RETRY_BEATS = 4;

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
  /** 0.6.0：只持有 `mode:"viewer"` 的指针（打开会话、还没写），不是写者。 */
  let amViewer = false;
  /** 已经就「谁是主人」提示过谁（只用于去重，避免每个心跳都弹一次）。 */
  let followerNotifiedFor = null;
  /** 最近一次选举结果（状态面板用）：false = 主人，true = follower。 */
  let lastRoleFollow = false;
  /**
   * follower 退避重试计数（见 `FOLLOWER_RETRY_BEATS`）。只数「排不上队」的拍，成功持针就归零。
   */
  let followerBeats = 0;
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
    // 指针刷在 claim 之前：先确认「我还是指针持有者（owner 或 viewer）」，claim 才敢报对应角色
    if ((amOwner || amViewer) && ownerToken) {
      const refreshed = core.refreshOwner(sessionFile, { token: ownerToken });
      if (!refreshed) {
        const wasOwner = amOwner;
        dbg("owner_lost", `token=${ownerToken} mode=${wasOwner ? "owner" : "viewer"}`);
        amOwner = false;
        amViewer = false;
        // 指针被外部删掉 / 被另一进程接管：按原角色重建一次，别让 hub 看到 no-pointer 又 spawn 一个 pi。
        // 重建失败（有别的活进程持有）⇒ 降 follower 并只提示一次；本进程不再自称持针者。
        rebuildPointer(lastCtx, wasOwner, `lost:${wasOwner ? "owner" : "viewer"}`);
        // 丢指针但仍在写：本轮的写入不会因此停下 ⇒ 不能谎报 viewer/follower
        if (inTurn && !amOwner) writingAsFollower = true;
      }
    } else if (lastRoleFollow) {
      // 降 follower 后不能一辈子不重建：接管者可能只是短暂持针（它 `releaseOwner` 删掉指针），
      // 而 hub 见 no-pointer 会再 spawn 一个 pi 写同一份 jsonl。每 FOLLOWER_RETRY_BEATS 拍试一次
      // `openAsViewer`（成功回 viewer，失败继续退避 —— 活主人持针期间连提示都不再弹）。
      followerBeats += 1;
      if (followerBeats >= FOLLOWER_RETRY_BEATS && !core.readOwner(sessionFile)) {
        dbg("follower_retry", `beats=${followerBeats} no-pointer`);
        followerBeats = 0;
        openAsViewer(lastCtx, "follower_retry:no-pointer");
      }
    }
    try {
      const result = core.writeClaim(sessionFile, {
        token,
        instance: INSTANCE,
        startedAt: startedAt ?? undefined,
        cwd: process.cwd(),
        beatMs: BEAT_MS,
        // 只「挂着」= viewer（0.6.0：打开会话 ≠ 写者，不占 owner）；
        // 一旦跑回合（或丢主时还在跑）就是真写者，不许用 viewer/follower 标签压掉主人的告警
        mode: amOwner || writingAsFollower || inTurn ? "session" : "viewer",
      });
      return result.claim;
    } catch (error) {
      dbg("claim_error", String(error));
      return null;
    }
  };

  /**
   * 心跳发现指针不在了/不是自己时的重建（0.6.0 缺口：以前只 refresh，指针被删或被接管后既不重建也不提示
   * ⇒ hub 看到 no-pointer 会再 spawn 一个 pi 写同一份 jsonl）。按原角色重试一次：
   * viewer ⇒ `ensureViewerPointer` 重建 viewer 指针；owner ⇒ `tryClaimOwner`（死指针可拿回、活 owner 拿不回）。
   * 重建失败（有别的活进程持有）⇒ follower + 提示一次（`announceFollower` 按 pid 去重）。
   */
  const rebuildPointer = (ctx, wasOwner, origin) =>
    wasOwner ? ensureRole(ctx, origin) : openAsViewer(ctx, origin);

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
        { token: ownerToken ?? undefined, cwd: process.cwd(), pid: process.pid, instance: INSTANCE },
        { attempts: 3, selfInstance: INSTANCE },
      );
    } catch (error) {
      dbg("owner_error", String(error));
      return amOwner ? "owner" : null;
    }
    if (result.ok) {
      ownerToken = result.owner.token;
      amOwner = true;
      amViewer = false;
      lastRoleFollow = false;
      followerBeats = 0;
      followerNotifiedFor = null;
      dbg(
        "owner_claim",
        `${origin} pid=${process.pid} adopted=${Boolean(result.adopted)} upgraded=${Boolean(result.upgraded)}`,
      );
      if (result.adopted) {
        // 接管活 viewer（Q2「发送即接管」）与接手死主是两种事：说清原持有者只是「在看」，不是死了
        notify(
          ctx,
          result.tookOverViewer
            ? "🛟 已接管这份会话的写权（另一处只是打开查看、还没写；它下一拍会变成只读跟随）。从现在起只有你在写它。"
            : "🛟 已接手这份会话（原主人心跳过期或已退出）：从现在起只有你在写它。",
          "info",
        );
      }
      return "owner";
    }
    const heldBy = result.owner;
    amOwner = false;
    amViewer = false;
    lastRoleFollow = true;
    dbg("follower", `${origin} ownedBy=${heldBy?.pid ?? "?"} reason=${result.reason}`);
    announceFollower(ctx, heldBy);
    return "follower";
  };

  /** 已经有人持有指针 ⇒ 提示一次「你只是跟随者」（心跳里不重复弹）。 */
  const announceFollower = (ctx, heldBy) => {
    if (!heldBy?.pid || heldBy.pid === followerNotifiedFor) return;
    followerNotifiedFor = heldBy.pid;
    const age = heldBy.updatedAt ? Math.max(0, Math.round((Date.now() - Date.parse(heldBy.updatedAt)) / 1000)) : null;
    notify(
      ctx,
      `🛟 跟随者登记：这份会话的主人是指针 pid ${heldBy.pid}${age === null ? "" : `（心跳 ${age}s 前）`}。\n` +
        `本插件只登记、**不拦输入** —— 你在这里发的消息仍会写进同一个文件并与主人分叉。\n` +
        `把话交给主人（pi-mailbox / 只读跟随），或用 /session-integrity-fork 让位，才不会多出一条支。`,
      "warning",
    );
  };

  /**
   * 打开会话（0.6.0）：以 `mode:"viewer"` 建或刷新主人指针（外部 hub 靠它看见「有人在看」，不 spawn）。
   * 这不是写者；抢不到（已有別的活进程持有指针）就只登记 follower claim。
   */
  const openAsViewer = (ctx, origin) => {
    if (!sessionFile || !token) return null;
    let result;
    try {
      result = core.ensureViewerPointer(
        sessionFile,
        { token: ownerToken ?? undefined, cwd: process.cwd(), pid: process.pid, instance: INSTANCE },
        { attempts: 3, selfInstance: INSTANCE },
      );
    } catch (error) {
      dbg("viewer_error", String(error));
      return null;
    }
    if (result.ok) {
      ownerToken = result.owner.token;
      // 指针本来就是本进程的 `mode:"owner"`（同一进程又一次 session_start，例如 /resume 同文件、
      // reload 后再 start）= 本进程还在写这份文件：照旧当 owner，不许自认 viewer。
      amOwner = result.owner.mode === "owner";
      amViewer = !amOwner;
      lastRoleFollow = false;
      followerBeats = 0;
      followerNotifiedFor = null;
      dbg("viewer_pointer", `${origin} pid=${process.pid} refreshed=${Boolean(result.refreshed)}`);
      return "viewer";
    }
    amViewer = false;
    lastRoleFollow = true;
    dbg("viewer_blocked", `${origin} ownedBy=${result.owner?.pid ?? "?"} reason=${result.reason}`);
    announceFollower(ctx, result.owner);
    return "follower";
  };

  const dropClaim = () => {
    if (!sessionFile || !token) return;
    try {
      core.clearClaim(sessionFile, { token, instance: INSTANCE });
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
    // 心跳只刷自己的 claim / 主人指针：**不在这里抢 owner**（0.6.0 延迟认领，见 session_start）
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
        const pruned = core.pruneStaleClaims({ selfPid: process.pid, selfInstance: INSTANCE });
        if (pruned.removed) dbg("claim_prune", `removed=${pruned.removed}`);
      } catch (error) {
        dbg("claim_prune_error", String(error));
      }
    }

    const detection = core.detectConflicts(sessionFile, {
      scanProc: wantProc,
      legacyShadow: true,
      selfPid: process.pid,
      selfInstance: INSTANCE,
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
    const info = core.inspect(sessionFile, { maxScanBytes: SCAN_MB > 0 ? SCAN_MB * 1024 * 1024 : 0 });
    if (!info.missing && info.tailPartial && !info.tailFresh) {
      // 修尾是本插件唯一会改写会话文件的操作：它是真的写，抢主人指针要发生在这里（不是打开会话时）。
      ensureRole(ctx, `repair:${origin}`);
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
    amViewer = false;
    lastRoleFollow = false;
    followerBeats = 0;
    writingAsFollower = false;
    inTurn = false;
    followerNotifiedFor = null;
    stopTimer();
    baselineSize = sessionFile ? statSize(sessionFile) : null;
    if (!sessionFile || !core.enabled()) {
      dbg("start", `reason=${event.reason} no-file`);
      return;
    }
    // 0.6.0：打开会话 ≠ 写者。以 `mode:"viewer"` 建/刷主人指针（外部 hub 能看见人、不 spawn），
    // 但**不在这里抢 owner**；首次真的写（agent_start / 显式写命令 / 修尾）才把同一文件升为 owner。
    // 心跳那一拍若发现指针被删/被接管，会按角色重建一次（见 claimNow / rebuildPointer）。
    openAsViewer(ctx, `start:${event.reason}`);
    selfCheck(ctx, `start:${event.reason}`);
    startTimer();
  });

  pi.on("agent_start", (event, ctx) => {
    if (ctx) lastCtx = ctx;
    oursDirty = true;
    inTurn = true;
    if (!sessionFile) return;
    // 首次要写：先抢主人指针，再登记成写者（抢不到就是「正在写的跟随者」，主人下一拍会看到多写风险）
    if (!amOwner) ensureRole(ctx, "turn:agent_start");
    if (!amOwner && !writingAsFollower) writingAsFollower = true;
    claimNow();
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
    stopTimer();
    // 先让指针位置（否则死指针要等 TTL 才能被接手），再撤自己的 claim。
    // 自己只是 viewer（打开到退出都没写过）⇒ 删掉 viewer 指针（没占写者位）；
    // mode=owner ⇒ 现有 releaseOwner 让位语义不变（只删 token 对得上的那份）。
    if (sessionFile && ownerToken && (amOwner || amViewer)) {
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
    amViewer = false;
    writingAsFollower = false;
    inTurn = false;
    followerNotifiedFor = null;
  });

  /**
   * 显式写路径（`/session-integrity-fork` 等）在动会话文件之前调它：先抢主人指针，再登记成写者。
   * 与 `agent_start` 同一条延迟认领口径：打开会话时不抢，真要写时才抢。
   */
  const claimForWrite = (ctx, origin) => {
    if (!sessionFile || !token) return null;
    if (!amOwner) ensureRole(ctx, `write:${origin}`);
    if (!amOwner && !writingAsFollower) writingAsFollower = true;
    return claimNow();
  };

  return {
    scan,
    claimForWrite,
    state: () => ({
      amOwner,
      amViewer,
      instance: INSTANCE,
      lastRoleFollow,
      // viewer = 进程开着会话、但既不是主人也没在写（0.6.0 的默认状态）
      viewer: !amOwner && !inTurn && !writingAsFollower,
      episode,
      checkpoint,
      writingAsFollower,
      inTurn,
      lastScanAt,
    }),
    config: { beatMs: BEAT_MS, scanMs: SCAN_MS, scanMb: SCAN_MB, softStreak: SOFT_STREAK },
  };
}
