// guard-roles.mjs —— 会话守卫的角色/指针/claim 语义段（从 guard.mjs 的 createGuard 闭包抽出）。
//
// 共享可变状态由 `createGuard()` 装配（`state` 对象 + `config` 本次 env 口径），本模块只写角色相关的字段；
// 导出面仍在 `guard.mjs`（`createGuard` 是唯一对外工厂）。
import { notify } from "./guard-utils.mjs";

export function createGuardRoles({ core, state, config, dbg }) {
  const { INSTANCE, BEAT_MS, FOLLOWER_RETRY_BEATS } = config;

  const claimNow = () => {
    if (!state.sessionFile || !state.token) return null;
    // 指针刷在 claim 之前：先确认「我还是指针持有者（owner 或 viewer）」，claim 才敢报对应角色
    if ((state.amOwner || state.amViewer) && state.ownerToken) {
      const refreshed = core.refreshOwner(state.sessionFile, { token: state.ownerToken });
      if (!refreshed) {
        const wasOwner = state.amOwner;
        dbg("owner_lost", `token=${state.ownerToken} mode=${wasOwner ? "owner" : "viewer"}`);
        state.amOwner = false;
        state.amViewer = false;
        // 指针被外部删掉 / 被另一进程接管：按原角色重建一次，别让 hub 看到 no-pointer 又 spawn 一个 pi。
        // 重建失败（有别的活进程持有）⇒ 降 follower 并只提示一次；本进程不再自称持针者。
        rebuildPointer(state.lastCtx, wasOwner, `lost:${wasOwner ? "owner" : "viewer"}`);
        // 丢指针但仍在写：本轮的写入不会因此停下 ⇒ 不能谎报 viewer/follower
        if (state.inTurn && !state.amOwner) state.writingAsFollower = true;
      }
    } else if (state.lastRoleFollow) {
      // 降 follower 后不能一辈子不重建：接管者可能只是短暂持针（它 `releaseOwner` 删掉指针），
      // 而 hub 见 no-pointer 会再 spawn 一个 pi 写同一份 jsonl。每 FOLLOWER_RETRY_BEATS 拍试一次
      // `openAsViewer`（成功回 viewer，失败继续退避 —— 活主人持针期间连提示都不再弹）。
      state.followerBeats += 1;
      if (state.followerBeats >= FOLLOWER_RETRY_BEATS && !core.readOwner(state.sessionFile)) {
        dbg("follower_retry", `beats=${state.followerBeats} no-pointer`);
        state.followerBeats = 0;
        openAsViewer(state.lastCtx, "follower_retry:no-pointer");
      }
    }
    try {
      const result = core.writeClaim(state.sessionFile, {
        token: state.token,
        instance: INSTANCE,
        startedAt: state.startedAt ?? undefined,
        cwd: process.cwd(),
        beatMs: BEAT_MS,
        // 只「挂着」= viewer（0.6.0：打开会话 ≠ 写者，不占 owner）；
        // 一旦跑回合（或丢主时还在跑）就是真写者，不许用 viewer/follower 标签压掉主人的告警
        mode: state.amOwner || state.writingAsFollower || state.inTurn ? "session" : "viewer",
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

  /** 选举一次：抢到指针 = owner；抢不到 = follower（登记一笔，让主人看得见谁在看）。 */
  const ensureRole = (ctx, origin) => {
    if (!state.sessionFile || !state.token) return null;
    if (state.amOwner && state.ownerToken) return "owner";
    let result;
    try {
      result = core.tryClaimOwner(
        state.sessionFile,
        { token: state.ownerToken ?? undefined, cwd: process.cwd(), pid: process.pid, instance: INSTANCE },
        { attempts: 3, selfInstance: INSTANCE },
      );
    } catch (error) {
      dbg("owner_error", String(error));
      return state.amOwner ? "owner" : null;
    }
    if (result.ok) {
      state.ownerToken = result.owner.token;
      state.amOwner = true;
      state.amViewer = false;
      state.lastRoleFollow = false;
      state.followerBeats = 0;
      state.followerNotifiedFor = null;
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
    state.amOwner = false;
    state.amViewer = false;
    state.lastRoleFollow = true;
    dbg("follower", `${origin} ownedBy=${heldBy?.pid ?? "?"} reason=${result.reason}`);
    announceFollower(ctx, heldBy);
    return "follower";
  };

  /** 已经有人持有指针 ⇒ 提示一次「你只是跟随者」（心跳里不重复弹）。 */
  const announceFollower = (ctx, heldBy) => {
    if (!heldBy?.pid || heldBy.pid === state.followerNotifiedFor) return;
    state.followerNotifiedFor = heldBy.pid;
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
    if (!state.sessionFile || !state.token) return null;
    let result;
    try {
      result = core.ensureViewerPointer(
        state.sessionFile,
        { token: state.ownerToken ?? undefined, cwd: process.cwd(), pid: process.pid, instance: INSTANCE },
        { attempts: 3, selfInstance: INSTANCE },
      );
    } catch (error) {
      dbg("viewer_error", String(error));
      return null;
    }
    if (result.ok) {
      state.ownerToken = result.owner.token;
      // 指针本来就是本进程的 `mode:"owner"`（同一进程又一次 session_start，例如 /resume 同文件、
      // reload 后再 start）= 本进程还在写这份文件：照旧当 owner，不许自认 viewer。
      state.amOwner = result.owner.mode === "owner";
      state.amViewer = !state.amOwner;
      state.lastRoleFollow = false;
      state.followerBeats = 0;
      state.followerNotifiedFor = null;
      dbg("viewer_pointer", `${origin} pid=${process.pid} refreshed=${Boolean(result.refreshed)}`);
      return "viewer";
    }
    state.amViewer = false;
    state.lastRoleFollow = true;
    dbg("viewer_blocked", `${origin} ownedBy=${result.owner?.pid ?? "?"} reason=${result.reason}`);
    announceFollower(ctx, result.owner);
    return "follower";
  };

  const dropClaim = () => {
    if (!state.sessionFile || !state.token) return;
    try {
      core.clearClaim(state.sessionFile, { token: state.token, instance: INSTANCE });
    } catch (error) {
      dbg("claim_clear_error", String(error));
    }
  };

  return { claimNow, ensureRole, openAsViewer, dropClaim };
}
