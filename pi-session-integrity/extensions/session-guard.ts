/**
 * session-guard（pi 侧适配层）—— 会话历史完整性保护。逻辑全在 ../core.mjs。
 *
 * 设计口径（2026-12-07 重定位）：
 *   - **不持锁、不弹窗、不拦任何输入**：没有 input / user_bash / agent_start 钩子。
 *   - 只在会话边界做三件事：影子副本追平、尾巴自检与必要修复、损坏时给一条可行动的告警。
 *   - 原始会话文件只做一种修改：截掉「最后一条没写完的半行」（先落证再截）。
 *
 * 钩子：session_start（自检+追平） / agent_settled / session_before_compact / session_shutdown / 定时。
 * 命令：/session-guard、/session-guard-check、/session-guard-restore。
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  auditSessions,
  enabled,
  envValue,
  inspect,
  listSnapshots,
  repairTail,
  restore,
  pruneShadows,
  salvageFile,
  shadowDir,
  shadowPath,
  sync,
} from "../core.mjs";

const SYNC_MS = Number(process.env.PI_SESSION_GUARD_SYNC_MS ?? 30_000);
const SCAN_MB = Number(process.env.PI_SESSION_GUARD_SCAN_MB ?? 32);
const DEBUG = process.env.PI_SESSION_GUARD_DEBUG === "1";
const DEBUG_LOG = process.env.PI_SESSION_GUARD_DEBUG_LOG ?? "/tmp/pi-session-integrity-debug.log";

type Level = "info" | "warning" | "error";

export default function sessionGuard(pi: ExtensionAPI) {
  let sessionFile: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastCtx: ExtensionContext | null = null;
  let lastSync: { at: number; bytes: number; appended: number } | null = null;
  let reported = false;

  const dbg = (tag: string, detail = "") => {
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

  const notify = (ctx: ExtensionContext | null, message: string, level: Level) => {
    if (!ctx) return;
    try {
      ctx.ui.notify(message, level);
    } catch {
      /* notify 不是关键路径 */
    }
  };

  const stopTimer = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  /** 增量追平影子；只在「原始文件被截短」这种真损坏上告警。 */
  const syncNow = (ctx: ExtensionContext | null, reason: string) => {
    if (!sessionFile) return null;
    let result;
    try {
      result = sync(sessionFile);
    } catch (error) {
      dbg("sync_error", `${reason} ${String(error)}`);
      return null;
    }
    dbg("sync", `${reason} state=${result.state} appended=${result.appended ?? 0} bytes=${result.bytes ?? 0}`);
    if (result.state === "ok" || result.state === "baseline" || result.state === "rebased") {
      if (typeof result.bytes === "number") {
        lastSync = { at: Date.now(), bytes: result.bytes, appended: result.appended ?? 0 };
      }
      return result;
    }
    if (result.state === "truncated") {
      notify(
        ctx,
        `🛟 会话文件被截短了 ${result.lostBytes} 字节（重写或损坏）：截短前的完整历史已存到 ${
          result.archived ?? shadowDir(sessionFile)
        }，需要时用 /session-guard-restore 找回。`,
        "warning",
      );
    }
    return result;
  };

  /** 启动自检：完整度扫描 → 必要修复 → 追平影子 → 一条汇总告警（不打扰就什么都不说）。 */
  const selfCheck = (ctx: ExtensionContext | null, origin: string) => {
    if (!sessionFile || !enabled()) return;
    if (!fs.existsSync(sessionFile)) {
      dbg("check", `${origin} no-file-yet`);
      return;
    }
    const info = inspect(sessionFile, { maxScanBytes: SCAN_MB * 1024 * 1024 });
    let repair: { repaired?: boolean; removedBytes?: number; orphanPath?: string } = {};
    if (info.missing) return;
    if (info.tailPartial) {
      try {
        repair = repairTail(sessionFile);
      } catch (error) {
        notify(ctx, `🛟 尾行修复失败（${String(error)}）：原文件未改动，可用 /session-guard-restore 从影子恢复。`, "error");
        return;
      }
    }
    const synced = syncNow(ctx, `check:${origin}`);
    dbg(
      "check",
      `${origin} nulLines=${info.nulLines} badLines=${info.badLines} tailPartial=${info.tailPartial} repaired=${
        repair.repaired ?? false
      }`,
    );

    if (repair.repaired) {
      notify(
        ctx,
        `🛟 会话尾行不完整（${repair.removedBytes} 字节，通常是上次进程被杀）：已把孤儿字节存到 ${
          repair.orphanPath
        } 并截到最后一个完整行；磁盘上的历史条目不受影响。`,
        "info",
      );
    }
    if (info.nulLines > 0 || info.badLines > 0) {
      reported = true;
      const shadow = shadowPath(sessionFile);
      notify(
        ctx,
        `🛟 这个会话有 ${info.nulLines} 行被清零 / ${info.badLines} 行无法解析${info.salvageable ? `（其中 ${info.salvageable} 行是崩溃半行粘连，可抢救）` : ""}（pi 加载时会静默跳过）。影子副本：${shadow}${
          synced && synced.state !== "missing" ? "（已建立/已追平）" : "（还没建立，先跑 /session-guard-check）"
        }。用 /session-guard-restore 可重建一份完整会话。`,
        "warning",
      );
    }
  };

  const startTimer = () => {
    stopTimer();
    if (!sessionFile || !enabled() || SYNC_MS <= 0) return;
    timer = setInterval(() => syncNow(lastCtx, "timer"), SYNC_MS);
    timer.unref?.();
  };

  pi.on("session_start", (_event, ctx) => {
    lastCtx = ctx;
    sessionFile = ctx.sessionManager.getSessionFile() ?? null;
    reported = false;
    lastSync = null;
    stopTimer();
    if (!sessionFile || !enabled()) return;
    selfCheck(ctx, "session_start");
    startTimer();
  });

  // 轮次结束是主要同步点：一条消息刚写完就该进影子。
  pi.on("agent_settled", (_event, ctx) => {
    lastCtx = ctx;
    if (!enabled()) return;
    if (!sessionFile) sessionFile = ctx.sessionManager.getSessionFile() ?? null;
    syncNow(ctx, "agent_settled");
  });

  // 切到另一个会话之前：那是唯一「目标文件还没被 pi 打开、可以安全整份重写」的窗口。
  // 只做两件事：修不完整的尾行、抢救崩溃粘连行；**从不 cancel 切换**。
  pi.on("session_before_switch", (event, ctx) => {
    lastCtx = ctx;
    if (!enabled() || !event.targetSessionFile) return;
    const target = event.targetSessionFile;
    if (!fs.existsSync(target)) return;
    const info = inspect(target, { maxScanBytes: SCAN_MB * 1024 * 1024 });
    if (info.missing) return;
    try {
      if (info.tailPartial) {
        const rep = repairTail(target);
        if (rep.repaired) {
          notify(
            ctx,
            `🛟 目标会话尾行不完整（${rep.removedBytes} 字节）：已先修好再打开（孤儿字节存 ${rep.orphanPath}）。`,
            "info",
          );
        }
      }
      if (info.salvageable > 0) {
        const sal = salvageFile(target, { write: true });
        if (sal.recovered > 0) {
          notify(ctx, `🛟 目标会话有 ${sal.recovered} 行崩溃粘连：已抢救成独立条目（备份 ${sal.backup}）。`, "info");
        }
      }
    } catch (error) {
      dbg("before_switch_error", String(error));
    }
  });

  // 上游压缩是追加（1.8.0），但压缩前先落一次影子，防将来改成重写。
  pi.on("session_before_compact", (_event, ctx) => {
    lastCtx = ctx;
    if (!enabled()) return;
    syncNow(ctx, "before_compact");
  });

  pi.on("session_shutdown", (_event, ctx) => {
    lastCtx = ctx;
    stopTimer();
    if (enabled()) syncNow(ctx, "shutdown");
    sessionFile = null;
  });

  const statusText = (ctx: ExtensionContext): string => {
    const file = ctx.sessionManager.getSessionFile() ?? null;
    if (!file) return "🛟 ephemeral session（--no-session）：没有历史可保护。";
    if (!enabled()) return "🛟 已关闭（PI_SESSION_GUARD=off）。";
    const dir = shadowDir(file);
    const shadow = shadowPath(file);
    const snapshots = listSnapshots(dir);
    const meta = (() => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
      } catch {
        return null;
      }
    })();
    const parts = [
      `🛟 会话保护：${fs.existsSync(shadow) ? "影子已建立" : "影子尚未建立（下个同步点会建）"}`,
      `文件：${file}`,
      `影子：${shadow}${meta ? `（记录 ${meta.size} 字节）` : ""}`,
      `快照：${snapshots.length} 个${snapshots.length ? `（最新 ${path.basename(snapshots[snapshots.length - 1])}）` : ""}`,
      `上次同步：${lastSync ? `${Math.max(0, Math.round((Date.now() - lastSync.at) / 1000))}s 前，+${lastSync.appended} 字节` : "尚未同步"}`,
      `同步间隔：${SYNC_MS}ms（0 = 只在轮次边界）`,
    ];
    return parts.join("\n");
  };

  // 命令名：`/session-integrity*` 是正名，`/session-guard*` 保留为别名（改名前的肌肉记忆）。
  const commands: Array<{ names: string[]; description: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> }> = [
    {
      names: ["session-integrity", "session-guard"],
      description: "查看会话历史保护状态（影子/快照/上次同步）",
      handler: async (_args, ctx) => notify(ctx, statusText(ctx), "info"),
    },
    {
      names: ["session-integrity-check", "session-guard-check"],
      description: "立即自检当前会话：尾部修复 + 影子追平 + 损坏行统计",
      handler: async (_args, ctx) => {
        const file = ctx.sessionManager.getSessionFile() ?? null;
        if (!file) return notify(ctx, "🛟 当前会话不落盘（--no-session）。", "info");
        selfCheck(ctx, "manual");
        const info = inspect(file, { maxScanBytes: SCAN_MB * 1024 * 1024 });
        if (info.missing) return notify(ctx, "🛟 会话文件不在了（可能刚被删除/替换）。", "warning");
        notify(
          ctx,
          `🛟 自检：${info.size ?? 0} 字节 / ${info.lines ?? 0} 行；坏行 ${info.badLines ?? 0}${
            info.salvageable ? `（可抢救 ${info.salvageable}）` : ""
          }，NUL 行 ${info.nulLines ?? 0}，尾行${
            info.tailPartial ? (info.tailFresh ? "不完整（活进程正在写，不动）" : "不完整（已尝试修复）") : "完整"
          }${info.truncatedScan ? "（大文件只扫了前段）" : ""}。`,
          info.badLines || info.nulLines ? "warning" : "info",
        );
      },
    },
    {
      names: ["session-integrity-restore", "session-guard-restore"],
      description: "从影子/快照重建当前会话（默认写到新文件，不动原文件）",
      handler: async (args, ctx) => {
        const file = ctx.sessionManager.getSessionFile() ?? null;
        if (!file) return notify(ctx, "🛟 当前会话不落盘（--no-session），没有可恢复的历史。", "info");
        syncNow(ctx, "restore:pre");
        const inPlace = /\B--in-place\b/.test(` ${args} `);
        const result = restore(file, { inPlace });
        if (!result.out) {
          return notify(
            ctx,
            `🛟 没有可恢复的内容：影子/快照都不存在或为空（条目 0，丢弃 ${result.dropped}）。先跑 /session-integrity-check 建立影子。`,
            "warning",
          );
        }
        const how = inPlace
          ? `已原地写回（备份 ${result.backup ?? "无"}）；当前进程内存里的会话不会自动刷新，用完这一轮请 /resume 或重开。`
          : `已写到新文件：${result.out}\n用 \`pi --session ${result.out}\` 打开；需要原地覆盖再用 --in-place。`;
        notify(
          ctx,
          `🛟 恢复完成：${result.entries} 条（抢救 ${result.salvaged} 行、丢弃 ${result.dropped} 行、去重 ${result.duplicates} 条、悬空父节点 ${
            result.danglingParents
          }，来源 ${result.sources.length} 个）。\n${how}`,
          result.dropped > 0 ? "warning" : "info",
        );
      },
    },
    {
      names: ["session-integrity-audit", "session-guard-audit"],
      description: "离线扫全部会话文件，列出损坏/可恢复清单（只读，不动任何文件）",
      handler: async (_args, ctx) => {
        notify(ctx, "🛟 正在扫描会话库（只读，大库要几秒）…", "info");
        const report = auditSessions({});
        const lines = report.rows
          .slice(0, 8)
          .map(
            (row) =>
              `  · ${path.basename(row.file)} — NUL ${row.nulLines} / 坏行 ${row.badLines}${
                row.writing ? " / 正在写" : row.tailPartial ? " / 尾半行" : ""
              }${row.recoverable ? "（有影子）" : ""}`,
          );
        if (report.rows.length > 8) lines.push(`  … 另有 ${report.rows.length - 8} 个`);
        notify(
          ctx,
          `🛟 扫描 ${report.scanned} 个会话：损坏 ${report.damaged}，正在写 ${report.writing}，有影子 ${report.restorable}（可重建现存条目）。${
            lines.length ? `\n${lines.join("\n")}` : ""
          }\n逐个恢复用：pi-session-integrity restore <session.jsonl>`,
          report.damaged ? "warning" : "info",
        );
      },
    },
    {
      names: ["session-integrity-prune"],
      description: "盘点影子库（只读）：原始会话已消失的孤儿影子、占用大小",
      handler: async (_args, ctx) => {
        const report = pruneShadows({});
        notify(
          ctx,
          `🛟 影子 ${report.scanned} 个 / ${(report.bytes / 1024 / 1024 / 1024).toFixed(2)} GB；孤儿 ${report.orphan} 个（${
            (report.orphanBytes / 1024 / 1024).toFixed(1)
          } MB，原会话已不存在）。清理走离线：\`pi-session-integrity prune --delete-orphan-days 30\``,
          "info",
        );
      },
    },
  ];
  for (const command of commands) {
    for (const name of command.names) {
      pi.registerCommand(name, { description: command.description, handler: command.handler });
    }
  }
}
