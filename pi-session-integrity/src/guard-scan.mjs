// guard-scan.mjs —— 会话守卫的检测/修尾/心跳定时（从 guard.mjs 的 createGuard 闭包抽出）。
//
// 共享状态与角色动作都由 `createGuard()` 注入（`state` / `roles`），本模块不自己创建状态。
import fs from "node:fs";
import { fmtBytes, notify } from "./guard-utils.mjs";

export function createGuardScanner({ core, state, config, roles, dbg }) {
  const { SCAN_MS, SCAN_MB, SOFT_STREAK, BEAT_MS, QUIET, INSTANCE } = config;

  const stopTimer = () => {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
  };

  const startTimer = () => {
    stopTimer();
    if (QUIET || !state.sessionFile || !core.enabled() || BEAT_MS <= 0) return;
    state.timer = setInterval(() => {
      scan(state.lastCtx, "timer");
    }, Math.max(1000, BEAT_MS));
    state.timer.unref?.();
  };

  /** 硬信号命中时：一条告警 + 一个一次性分歧点快照（同一批 writer 只做一次）。 */
  const handleHardConflict = (ctx, detection, origin) => {
    const key = `${detection.others
      .map((row) => row.pid)
      .sort((a, b) => a - b)
      .join(",")}|${detection.reasons.slice().sort().join(",")}`;
    if (state.episode === key) return;
    state.episode = key;

    try {
      const shot = core.checkpointConflict(state.sessionFile, detection);
      state.checkpoint = shot?.path ?? null;
    } catch (error) {
      dbg("checkpoint_error", String(error));
      state.checkpoint = null;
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
        `已留一个分歧点快照${state.checkpoint ? `（${state.checkpoint}）` : "（读不到文件，只记录事件）"}，不再复制任何历史。\n` +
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
    if (!state.sessionFile || !core.enabled()) return null;
    // 心跳只刷自己的 claim / 主人指针：**不在这里抢 owner**（0.6.0 延迟认领，见 session_start）
    roles.claimNow();
    if (!fs.existsSync(state.sessionFile)) return null;
    const now = Date.now();
    const wantProc = opts.force || now - state.lastProcScan >= SCAN_MS;

    let stat = null;
    try {
      stat = fs.statSync(state.sessionFile);
    } catch {
      stat = null;
    }
    // 软信号：我们没在写，文件却变了
    let growth = false;
    let truncated = false;
    if (stat && state.baselineSize !== null && !state.oursDirty) {
      if (stat.size > state.baselineSize) growth = true;
      else if (stat.size < state.baselineSize) truncated = true;
    }
    if (growth || truncated) {
      state.softStreak += 1;
      if (state.softStreak >= SOFT_STREAK && !state.softReported) {
        state.softReported = true;
        const delta = stat ? stat.size - (state.baselineSize ?? stat.size) : 0;
        notify(
          ctx,
          `🛟 我在空闲时这份会话文件${growth ? `又长了 ${fmtBytes(delta)}` : `被截短了 ${fmtBytes(-delta)}`}` +
            `（本人没在写）。可能是另一个不带本插件的进程在写，也可能只是 pi 自己的零散追加。\n` +
            `用 /session-integrity-check 看现场；确认是外部进程就用 /session-integrity-fork 让位。`,
          "warning",
        );
      }
    } else {
      state.softStreak = 0;
    }
    if (stat) state.baselineSize = stat.size;

    // 清掉「登记者进程确实已经不在」的 claim 残骸（强杀/崩溃留的），每 5 分钟一次。
    if (now - state.lastClaimPrune >= 5 * 60_000) {
      state.lastClaimPrune = now;
      try {
        const pruned = core.pruneStaleClaims({ selfPid: process.pid, selfInstance: INSTANCE });
        if (pruned.removed) dbg("claim_prune", `removed=${pruned.removed}`);
      } catch (error) {
        dbg("claim_prune_error", String(error));
      }
    }

    const detection = core.detectConflicts(state.sessionFile, {
      scanProc: wantProc,
      legacyShadow: true,
      selfPid: process.pid,
      selfInstance: INSTANCE,
    });
    if (wantProc) state.lastProcScan = now;
    state.lastScanAt = now;
    dbg(
      "scan",
      `${origin} risk=${detection.risk} reasons=${detection.reasons.join(",")} others=${detection.others.length} proc=${wantProc} growth=${growth} truncated=${truncated}`,
    );

    if (detection.risk) handleHardConflict(ctx, detection, origin);
    else if (state.episode) {
      state.episode = null;
      state.checkpoint = null;
      notify(ctx, "🛟 多写风险解除：那份会话不再有别的活进程在写它。", "info");
    }
    return { detection, growth, truncated };
  };

  const selfCheck = (ctx, origin) => {
    if (!state.sessionFile || !core.enabled()) return;
    if (!fs.existsSync(state.sessionFile)) {
      dbg("check", `${origin} no-file-yet`);
      return;
    }
    // 尾半行（上次进程被杀留下的）：先落证再截掉，阻止「半行 + 新 JSON 粘成垃圾行」。
    const info = core.inspect(state.sessionFile, { maxScanBytes: SCAN_MB > 0 ? SCAN_MB * 1024 * 1024 : 0 });
    if (!info.missing && info.tailPartial && !info.tailFresh) {
      // 修尾是本插件唯一会改写会话文件的操作：它是真的写，抢主人指针要发生在这里（不是打开会话时）。
      roles.ensureRole(ctx, `repair:${origin}`);
      try {
        const repaired = core.repairTail(state.sessionFile);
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

  return { scan, selfCheck, startTimer, stopTimer };
}
