/**
 * 6 条命令 + `forkEscape`（原 `extensions/session-guard.ts:588-800`）。
 *
 * 只做「怎么说给人听」：检测/登记/扫描全在 `guard`（`src/guard.mjs`）与 `core`；
 * 两者都由装配层注入 —— 本模块不 import 宿主、不 import core。唯一的 env 读是让位等待的上界
 * （`PI_SESSION_INTEGRITY_WAIT_MS`）：它是命令自己的「等多久就不等了」，不读就无法在测试里把它缩短。
 * 命令名与别名是**对外契约**（`test/commands.test.mjs` 逐条锁死），改名等于换接口。
 */
import { parseEnvPositiveMs } from "pi-plugin-kit";

import { fmtBytes, notify } from "./guard.mjs";

/** `ctx.waitForIdle()` 的默认上界：一轮长回答总有个头，等 90 s 还不 idle 就不值得再让路了。 */
const DEFAULT_WAIT_MS = 90_000;

/**
 * env 覆盖；空串/非法/<=0 一律回落默认（判据在 kit `parseEnvPositiveMs`，
 * 配错不能变成「永不等」或「一点不等」）。
 */
export const waitTimeoutMs = (env = process.env) =>
  parseEnvPositiveMs(env, "PI_SESSION_INTEGRITY_WAIT_MS", DEFAULT_WAIT_MS);

/** `waitForIdle()` 有界化：返回 `true` = idle，`false` = 超时。`waitForIdle` 自己抛错照旧向上抛。 */
async function waitForIdleBounded(ctx, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([Promise.resolve(ctx.waitForIdle()).then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function registerCommands(pi, { core, guard }) {
  const { scanMs, scanMb, beatMs } = guard.config;

  const statusText = (ctx) => {
    const file = ctx.sessionManager.getSessionFile() ?? null;
    if (!file) return "🛟 ephemeral session（--no-session）：没有会话文件，也不会有多写风险。";
    if (!core.enabled()) return "🛟 已关闭（PI_SESSION_INTEGRITY_OFF=off）。";
    const state = guard.state();
    const claim = core.readClaim(file);
    const others = core
      .listClaims()
      .filter((row) => row.claim.sessionFile === file && row.alive)
      .map((row) => ({ pid: row.claim.pid, cmdline: "", ageMs: Date.now() - Date.parse(row.claim.updatedAt), source: "claim" }));
    const conflicts = core.listConflicts();
    const legacy = core.legacyHistory();
    const legacyActive = core.legacyShadowActivity(file);
    const roles = core.electOwner(file);
    const ownerRec = roles.owner ?? roles.pointer;
    const role = state.amOwner
      ? "owner（写者：持有本会话）"
      : state.viewer
        ? "viewer（只是打开看的；首次输入才抢 owner，不占写者位）"
        : state.lastRoleFollow
          ? "follower（只登记；本插件不拦输入）"
          : "未选主";
    const parts = [
      `🛟 会话写者守卫（不复制历史，只查「谁在写」）`,
      `文件：${file}`,
      `我的角色：${role}`,
      `会话主人：${
        ownerRec
          ? `pid ${ownerRec.pid}${
              roles.owner ? (roles.owner.mode === "viewer" ? "（viewer：只是打开看了一眼，还没写）" : "（活）") : "（指针已过期，下一个进程可接管）"
            }`
          : "无（可接管）"
      }`,
      `跟随者：${roles.followers.length ? roles.followers.map((row) => `pid ${row.claim.pid}`).join("、") : "无"}`,
      `我的 claim：${claim ? `${core.claimPath(file)}（pid ${claim.pid}，心跳 ${Math.max(0, Math.round((Date.now() - Date.parse(claim.updatedAt)) / 1000))}s 前）` : "未登记"}`,
      `其他写者：${
        [
          others.length ? core.describeOthers(others) : "",
          legacyActive ? `旧版 0.3.0 进程（旧影子 ${Math.round((legacyActive.ageMs ?? 0) / 1000)}s 前同步过）` : "",
        ]
          .filter(Boolean)
          .join("；") || "无"
      }`,
      `本次冲突：${state.episode ? `进行中（快照 ${state.checkpoint ?? "无"}）` : "无"}`,
      `分歧点快照：${conflicts.sessions} 个会话 / ${conflicts.snapshots} 份 / ${fmtBytes(conflicts.bytes)}`,
      `旧影子库（0.3.0 遗留，本版本不再写）：${legacy.exists ? `${legacy.dirs} 个目录 / ${fmtBytes(legacy.bytes)}，用 /session-integrity-legacy purge 清` : "无"}`,
      `心跳 ${beatMs}ms / claim TTL ${core.claimTtlMs({ beatMs })}ms / proc 扫描 ${scanMs}ms`,
    ];
    return parts.join("\n");
  };

  const forkEscape = async (args, ctx) => {
    const file = ctx.sessionManager.getSessionFile() ?? null;
    if (!file) return notify(ctx, "🛟 ephemeral session（--no-session）：没有会话文件可让位。", "info");
    if (!core.enabled()) return notify(ctx, "🛟 已关闭（PI_SESSION_INTEGRITY_OFF=off）。", "info");
    const detection = core.detectConflicts(file, { scanProc: true, legacyShadow: true, selfPid: process.pid });
    if (!detection.risk && !/\B--force\b/.test(` ${args} `)) {
      return notify(ctx, `🛟 现在没有别的活进程在写这份会话（${core.describeOthers(detection.others)}），不需要让位。要强制 fork 加 --force。`, "info");
    }
    const leaf = ctx.sessionManager.getLeafId();
    if (!leaf) return notify(ctx, "🛟 这个会话还没有可 fork 的条目（空会话）。", "info");
    // 让位前必须等到 idle，但 `waitForIdle()` 本身没有上界：宿主不发 settled 就永久挂住，命令看上去
    // 「没反应」也不落任何提醒。超时只放弃**本次**让位（不 fork、不 throw、不动会话文件）。
    const waitMs = waitTimeoutMs();
    if (!(await waitForIdleBounded(ctx, waitMs))) {
      return notify(
        ctx,
        `🛟 等了 ${waitMs}ms 还没 idle（还有一轮在跑？），本次不让位：没有 fork、会话文件没动。等这一轮结束再 /session-integrity-fork。`,
        "warning",
      );
    }
    // fork 会写会话文件：显式写命令同样要延迟认领 owner（打开会话时不抢，真要写时才抢）。
    guard.claimForWrite(ctx, "fork");
    const legacyWho = detection.legacy?.active ? "还有一个仍在跑 0.3.0 的 pi 进程" : "";
    const who = [detection.risk ? core.describeOthers(detection.others) : "", legacyWho].filter(Boolean).join("；") || "（--force）";
    notify(ctx, `🛟 让位：fork 到新会话文件继续，当前文件留给 ${who}。`, "info");
    const result = await ctx.fork(leaf, {
      position: "at",
      withSession: async (next) => {
        notify(next, "🛟 已在新会话文件里继续（旧文件没有停留的双写者）。", "info");
      },
    });
    if (result?.cancelled) {
      notify(ctx, "🛟 fork 被取消（另一个扩展拦住了），没有切换会话文件。", "warning");
    }
  };

  const commands = [
    {
      names: ["session-integrity", "session-guard"],
      description: "查看会话写者守卫状态（claim / 其他写者 / 分歧点快照）",
      handler: async (_args, ctx) => notify(ctx, statusText(ctx), "info"),
    },
    {
      names: ["session-integrity-check", "session-guard-check"],
      description: "立即检测：claim 心跳 + /proc 写 fd + 空闲期增长/截短 + 会话文件体检",
      handler: async (_args, ctx) => {
        const file = ctx.sessionManager.getSessionFile() ?? null;
        if (!file) return notify(ctx, "🛟 当前会话不落盘（--no-session）。", "info");
        if (!core.enabled()) return notify(ctx, "🛟 已关闭（PI_SESSION_INTEGRITY_OFF=off）。", "info");
        const info = core.inspect(file, { maxScanBytes: scanMb * 1024 * 1024 });
        const writers = core.openWriters(file);
        const claims = core.listClaims().filter((row) => row.claim.sessionFile === file && row.claim.pid !== process.pid);
        const mine = core.readClaim(file);
        const liveClaims = claims.filter((row) => row.alive);
        const result = guard.scan(ctx, "manual", { force: true });
        notify(
          ctx,
          [
            `🛟 现场：${file}`,
            `文件：${info.missing ? "不见了" : `${fmtBytes(info.size ?? 0)} / ${info.lines ?? 0} 行；坏行 ${info.badLines ?? 0}，NUL 行 ${info.nulLines ?? 0}，尾行${info.tailPartial ? (info.tailFresh ? "不完整（刚被写，可能是活进程）" : "不完整") : "完整"}（最后写入 ${Math.round((info.lastWriteMs ?? 0) / 1000)}s 前）`}`,
            `我的 claim：${mine ? `pid ${mine.pid}，心跳 ${Math.round((Date.now() - Date.parse(mine.updatedAt)) / 1000)}s 前` : "未登记"}`,
            `claim 冲突：${liveClaims.length ? core.describeOthers(liveClaims.map((row) => ({ pid: row.claim.pid, cmdline: "", ageMs: Date.now() - Date.parse(row.claim.updatedAt), source: "claim" }))) : "无"}（另有过期 claim ${claims.length - liveClaims.length} 个）`,
            `/proc 写 fd：${writers.length ? writers.map((row) => `pid ${row.pid}${row.cmdline ? ` \`${row.cmdline}\`` : ""}（fd ${row.fd}）`).join("；") : "无"}`,
            `空闲期观察：${result?.growth ? "文件变长了" : result?.truncated ? "文件被截短了" : "无异常"}`,
            `旧版（0.3.0）进程：${
              result?.detection.legacy?.active
                ? `刚同步过旧影子（${Math.round((result.detection.legacy.ageMs ?? 0) / 1000)}s 前）⇒ 它很可能正在写这份会话`
                : "无活动"
            }`,
            `结论：${result?.detection.risk ? "有活进程在同写这份文件（硬信号）" : "当前没有硬信号；软信号只作参考"}`,
          ].join("\n"),
          result?.detection.risk ? "warning" : "info",
        );
      },
    },
    {
      names: ["session-integrity-fork", "session-guard-fork"],
      description: "让位：fork 到自己的新会话文件继续（不复制历史到影子，只是换写目标）",
      handler: async (args, ctx) => {
        await forkEscape(args, ctx);
      },
    },
    {
      names: ["session-integrity-conflicts", "session-guard-conflicts"],
      description: "盘点多写冲突留下的分歧点快照（默认只报告）",
      handler: async (args, ctx) => {
        const keepDays = /--older-than=(\d+)/.exec(args)?.[1];
        const write = /\B--clean\b/.test(` ${args} `);
        const report = write
          ? core.cleanConflicts({ olderThanDays: keepDays ? Number(keepDays) : 14, write: true })
          : core.listConflicts();
        const lines = report.rows.slice(0, 8).map((row) => {
          const at = row.at ? row.at.slice(0, 19).replace("T", " ") : "时间未知";
          const who = row.others?.length ? core.describeOthers(row.others) : "未知写者";
          return `  · ${at} — ${row.snapshots} 份 / ${fmtBytes(row.size)} — ${who}${row.sessionFile ? ` — ${row.sessionFile}` : ""}`;
        });
        if (report.rows.length > 8) lines.push(`  … 另有 ${report.rows.length - 8} 个`);
        const removed = "removed" in report ? `\n清理：删了 ${report.removed} 个目录（${fmtBytes(report.removedBytes)}），阈值 ${report.olderThanDays} 天` : "";
        notify(
          ctx,
          `🛟 分歧点快照：${report.sessions} 个会话 / ${report.snapshots} 份 / ${fmtBytes(report.bytes)}\n${report.rows.length ? lines.join("\n") : "  （还没有冲突记录）"}${removed}\n目录：${report.root}`,
          "info",
        );
      },
    },
    {
      names: ["session-integrity-legacy", "session-guard-legacy"],
      description: "盘点/清理 0.3.0 遗留的影子库（session-history）",
      handler: async (args, ctx) => {
        const purge = /\Bpurge\b/.test(` ${args} `);
        if (!purge) {
          const legacy = core.legacyHistory();
          if (!legacy.exists) return notify(ctx, "🛟 没有旧影子库（session-history 不存在）。", "info");
          return notify(
            ctx,
            `🛟 旧影子库（0.3.0 遗留，本版本不再写）：${legacy.dirs} 个目录 / ${fmtBytes(legacy.bytes)}\n${legacy.root}\n确认不再需要后：/session-integrity-legacy purge（不可恢复）。`,
            "info",
          );
        }
        const result = core.purgeLegacyHistory({ write: true });
        notify(
          ctx,
          result.removed
            ? `🛟 已删除旧影子库：${result.dirs} 个目录 / ${fmtBytes(result.bytes)}（${result.root}）。`
            : `🛟 删除失败：${result.error ?? "未知原因"}${result.exists ? `（${result.root} 仍在，${fmtBytes(result.bytes)}）` : ""}`,
          result.removed ? "info" : "error",
        );
      },
    },
  ];

  for (const command of commands) {
    for (const name of command.names) {
      pi.registerCommand(name, { description: command.description, handler: command.handler });
    }
  }

  // 离线审计：`/session-integrity-audit` 保留为「只读扫全库找坏行」，不再对应任何恢复副本。
  const auditHandler = async (_args, ctx) => {
    notify(ctx, "🛟 正在扫描会话库（只读，大库要几秒）…", "info");
    const report = core.auditSessions({});
    const lines = report.rows
      .slice(0, 8)
      .map(
        (row) =>
          `  · ${row.file.split("/").slice(-1)[0]} — NUL ${row.nulLines} / 坏行 ${row.badLines}${row.writing ? " / 正在写" : row.tailPartial ? " / 尾半行" : ""}`,
      );
    if (report.rows.length > 8) lines.push(`  … 另有 ${report.rows.length - 8} 个`);
    notify(
      ctx,
      `🛟 扫描 ${report.scanned} 个会话：坏行 ${report.damaged}，正在写 ${report.writing}。${
        lines.length ? `\n${lines.join("\n")}` : ""
      }\n（本版本不做历史副本：这些只报告，不再有「从影子恢复」这条路。）`,
      report.damaged ? "warning" : "info",
    );
  };
  for (const name of ["session-integrity-audit", "session-guard-audit"]) {
    pi.registerCommand(name, { description: "只读扫会话库，列出坏行/尾半行（没有恢复副本）", handler: auditHandler });
  }
}
