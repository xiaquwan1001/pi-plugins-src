#!/usr/bin/env node
/**
 * pi-session-integrity CLI —— 离线入口（不需要 pi 在跑）。
 *
 *   pi-session-integrity status [session]          本周期的 claim/其他写者/冲突快照/旧影子库
 *   pi-session-integrity owner <session> [--json]   会话主人指针 + 写者/follower（给 hub 与排障用）
 *   pi-session-integrity scan <session> [--proc]   立即检测多写风险（claim + /proc 写 fd）
 *   pi-session-integrity claims                    列出所有 claim 心跳（含已失效）
 *   pi-session-integrity conflicts [--clean --older-than=N]
 *   pi-session-integrity audit [--json] [--root <dir>]
 *   pi-session-integrity inspect <session>
 *   pi-session-integrity repair <session>
 *
 * 兼容别名（1.0 前保留）：`legacy [--purge]` 盘点/清理 0.3.0 遗留影子库（默认 dry-run）。
 *
 * 公共参数：--agent-dir <dir>（默认 $PI_CODING_AGENT_DIR 或 ~/.pi/agent）
 */
import fs from "node:fs";
import path from "node:path";
// CLI 直接读职责模块（core.mjs 的 re-export 面是给外部消费者的契约，不是 CLI 的入口）。
import { claimAlive, claimTtlMs, listClaims, readClaim } from "../src/claim.mjs";
import { auditSessions, inspect, legacyHistory, purgeLegacyHistory } from "../src/inspect.mjs";
import { describeOthers, detectConflicts, electOwner } from "../src/owner.mjs";
import { claimPath } from "../src/paths.mjs";
import { openWriters } from "../src/proc.mjs";
import { cleanConflicts, listConflicts, repairTail } from "../src/salvage.mjs";

const argv = process.argv.slice(2);
const flags = new Map();
const positional = [];
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg.startsWith("--")) {
    const inline = arg.slice(2).split("=");
    if (inline.length > 1) flags.set(inline[0], inline.slice(1).join("="));
    else if (i + 1 < argv.length && !argv[i + 1].startsWith("--") && ["agent-dir", "root", "older-than", "scan-mb"].includes(arg.slice(2))) {
      flags.set(arg.slice(2), argv[++i]);
    } else flags.set(arg.slice(2), true);
  } else positional.push(arg);
}

const agentDir = flags.get("agent-dir");
const opts = agentDir && agentDir !== true ? { agentDir: String(agentDir) } : {};
const [cmd, target] = positional;

const fmt = (n) => `${n}`.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const fmtBytes = (bytes) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
};
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};
const needSession = () => {
  if (!target) fail("缺少会话文件参数：<session.jsonl>");
  if (!fs.existsSync(target)) fail(`会话文件不存在：${target}`);
  return path.resolve(target);
};

function printClaims() {
  const rows = listClaims(opts);
  if (!rows.length) {
    console.log("没有 claim 心跳（当前没有 pi 实例开着本插件）。");
    return;
  }
  for (const row of rows) {
    const claim = row.claim;
    const age = Math.max(0, Math.round((Date.now() - Date.parse(claim.updatedAt ?? "")) / 1000));
    console.log(
      `${row.alive ? "LIVE " : "stale"} pid ${claim.pid} 心跳 ${age}s 前  ${claim.sessionFile}` +
        `${claim.cwd ? `  cwd=${claim.cwd}` : ""}`,
    );
  }
}

function printStatus(file) {
  if (!file) {
    printClaims();
    const conflicts = listConflicts(opts);
    const legacy = legacyHistory(opts);
    console.log(`分歧点快照：${conflicts.sessions} 个会话 / ${conflicts.snapshots} 份 / ${fmtBytes(conflicts.bytes)}`);
    console.log(`旧影子库（0.3.0 遗留，不再写）：${legacy.exists ? `${legacy.dirs} 个目录 / ${fmtBytes(legacy.bytes)}` : "无"}`);
    return;
  }
  const claim = readClaim(file, opts);
  const writers = openWriters(file);
  const detection = detectConflicts(file, { ...opts, scanProc: true, legacyShadow: true });
  console.log(`会话：    ${path.resolve(file)}`);
  console.log(`大小：    ${fmt(fs.existsSync(file) ? fs.statSync(file).size : 0)} 字节`);
  console.log(
    `我的/最新 claim：${claim ? `pid ${claim.pid}，${claimAlive(claim) ? "LIVE" : "stale"}，心跳 ${Math.max(0, Math.round((Date.now() - Date.parse(claim.updatedAt)) / 1000))}s 前` : "无"}`,
  );
  console.log(`claim 文件：${claimPath(file, opts)}`);
  console.log(`claim TTL：${claimTtlMs(opts)}ms`);
  console.log(`其他活写者：${detection.others.length ? describeOthers(detection.others) : "无"}`);
  console.log(`/proc 写 fd：${writers.length ? writers.map((row) => `pid ${row.pid}${row.cmdline ? ` (${row.cmdline})` : ""}`).join("；") : "无"}`);
  console.log(
    `旧版 0.3.0 进程：${detection.legacy?.active ? `刚同步过旧影子（${Math.round((detection.legacy.ageMs ?? 0) / 1000)}s 前）` : "无活动"}`,
  );
  const legacy = legacyHistory(opts);
  console.log(`旧影子库（0.3.0 遗留，不再写）：${legacy.exists ? `${legacy.dirs} 个目录 / ${fmtBytes(legacy.bytes)}（${legacy.root}）` : "无"}`);
  console.log(`结论：${detection.risk ? "有活进程在同写这份文件" : "没有硬信号"}`);
}

switch (cmd) {
  case "status":
    printStatus(target ? path.resolve(target) : null);
    break;
  case "scan": {
    const file = needSession();
    const detection = detectConflicts(file, { ...opts, scanProc: true, legacyShadow: true });
    if (flags.get("json")) {
      console.log(JSON.stringify(detection, null, 2));
    } else {
      console.log(`文件：${detection.sessionFile}`);
      console.log(`风险：${detection.risk ? "有（硬信号）" : "无"}`);
      console.log(`信号：${detection.reasons.length ? detection.reasons.join(", ") : "-"}`);
      console.log(`其他写者：${describeOthers(detection.others)}`);
    }
    process.exitCode = detection.risk ? 2 : 0;
    break;
  }
  case "claims":
    printClaims();
    break;
  case "owner": {
    const file = needSession();
    const roles = electOwner(file, { ...opts, selfPid: -1 });
    if (flags.get("json")) {
      console.log(
        JSON.stringify(
          {
            sessionFile: path.resolve(file),
            owner: roles.owner
              ? {
                  pid: roles.owner.pid,
                  alive: true,
                  // 0.6.0：viewer = 只是打开会话、还没写；hub 读到 viewer 不应 spawn 第二个 pi
                  mode: roles.owner.mode === "viewer" ? "viewer" : "owner",
                  cwd: roles.owner.cwd,
                  updatedAt: roles.owner.updatedAt,
                }
              : null,
            stalePointer: roles.pointer && !roles.owner ? { pid: roles.pointer.pid, updatedAt: roles.pointer.updatedAt } : null,
            writers: roles.writers.map((row) => ({ pid: row.claim.pid, mode: row.claim.mode ?? "session", cwd: row.claim.cwd ?? null })),
            followers: roles.followers.map((row) => ({ pid: row.claim.pid, cwd: row.claim.cwd ?? null })),
            viewers: roles.viewers.map((row) => ({ pid: row.claim.pid, cwd: row.claim.cwd ?? null })),
          },
          null,
          2,
        ),
      );
      process.exitCode = roles.owner ? 0 : roles.pointer ? 3 : 0;
      break;
    }
    console.log(`文件：    ${path.resolve(file)}`);
    console.log(`主人：    ${roles.owner ? `pid ${roles.owner.pid}（${roles.owner.mode === "viewer" ? "viewer：只是打开看了一眼，还没写" : "活"}，心跳 ${Math.max(0, Math.round((Date.now() - Date.parse(roles.owner.updatedAt)) / 1000))}s 前）` : "无"}`);
    if (roles.pointer && !roles.owner) {
      console.log(`死指针：  pid ${roles.pointer.pid}（心跳 ${roles.pointer.updatedAt ?? "?"}）—— 下一个进程可接管`);
    }
    console.log(
      `写者 claim：${roles.writers.length ? roles.writers.map((row) => `pid ${row.claim.pid}`).join("、") : "无"}`,
    );
    console.log(
      `跟随者：  ${roles.followers.length ? roles.followers.map((row) => `pid ${row.claim.pid}`).join("、") : "无"}`,
    );
    process.exitCode = roles.owner ? 0 : roles.pointer ? 3 : 0;
    break;
  }
  case "conflicts": {
    const clean = Boolean(flags.get("clean"));
    const days = Number(flags.get("older-than") ?? 14);
    const report = clean ? cleanConflicts({ ...opts, olderThanDays: days, write: true }) : listConflicts(opts);
    if (flags.get("json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `分歧点快照：${report.sessions} 个会话 / ${report.snapshots} 份 / ${fmtBytes(report.bytes)}（${report.root}）`,
      );
      for (const row of report.rows) {
        console.log(`  · ${row.at ?? "时间未知"} — ${row.snapshots} 份 / ${fmtBytes(row.size)} — ${describeOthers(row.others)}`);
        if (row.sessionFile) console.log(`    ${row.sessionFile}`);
      }
      if ("removed" in report) console.log(`清理：删了 ${report.removed} 个目录（${fmtBytes(report.removedBytes)}），阈值 ${report.olderThanDays} 天`);
      else console.log("（只报告；加 --clean --older-than=N 才删）");
    }
    break;
  }
  // 1.0 前兼容别名：legacy 子命令已并入 status（盘点一行由 status 报）；`--purge` 仍从这里走。
  case "legacy": {
    if (!flags.get("purge")) {
      const legacy = legacyHistory(opts);
      if (!legacy.exists) {
        console.log("没有旧影子库（session-history 不存在）。");
        break;
      }
      console.log(`旧影子库（0.3.0 遗留，本版本不再写）：${legacy.dirs} 个目录 / ${fmtBytes(legacy.bytes)}`);
      console.log(legacy.root);
      console.log("（dry-run：加 --purge 才删，删了不可恢复；还在跑 0.3.0 的进程会重建影子，它们全部退出/重载后再删一次）");
      break;
    }
    const result = purgeLegacyHistory({ ...opts, write: true });
    if (result.removed) console.log(`已删除旧影子库：${result.dirs} 个目录 / ${fmtBytes(result.bytes)}（${result.root}）`);
    else {
      console.error(`删除失败：${result.error ?? "未知原因"}`);
      process.exitCode = 1;
    }
    break;
  }
  case "audit": {
    const report = auditSessions({
      ...opts,
      root: flags.get("root") && flags.get("root") !== true ? String(flags.get("root")) : undefined,
    });
    if (flags.get("json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `扫描 ${report.scanned} 个会话（${(report.bytesScanned / 1024 / 1024).toFixed(1)} MB）：坏行 ${report.damaged}，正在写 ${report.writing}`,
      );
      for (const row of report.rows) {
        const badges = [];
        if (row.nulLines) badges.push(`NUL ${row.nulLines}`);
        if (row.badLines) badges.push(`坏行 ${row.badLines}${row.salvageable ? `（粘连可救 ${row.salvageable}）` : ""}`);
        if (row.tailPartial) badges.push(`尾半行 ${row.tailBytes}B`);
        if (row.writing) badges.push("正在写");
        console.log(`  ${row.file}\n    ${badges.join(" · ")}`);
      }
      console.log("（本版本不留历史副本：这些只报告。）");
    }
    process.exitCode = report.damaged ? 2 : 0;
    break;
  }
  case "inspect": {
    const file = needSession();
    const info = inspect(file, { maxScanBytes: Number(flags.get("scan-mb") ?? 256) * 1024 * 1024 });
    if (info.missing) fail(`会话文件不存在：${file}`);
    console.log(JSON.stringify({ file, ...info }, null, 2));
    break;
  }
  case "repair": {
    const file = needSession();
    const info = inspect(file, { maxScanBytes: 256 * 1024 * 1024 });
    const result = repairTail(file, opts);
    console.log(
      JSON.stringify(
        { before: { tailPartial: info.tailPartial, nulLines: info.nulLines, badLines: info.badLines }, repair: result },
        null,
        2,
      ),
    );
    break;
  }
  default:
    console.log(
      [
        "用法：pi-session-integrity <command> [args]",
        "",
        "  status [session]               claim 心跳 / 其他写者 / 冲突快照 / 旧影子库",
        "  scan <session> [--json]        立即检测多写风险（claim + /proc 写 fd；有硬信号退出码 2）",
        "  claims                         列出所有 claim 心跳（含已失效）",
        "  owner <session> [--json]        会话主人指针 + 写者/follower（无主=0，死指针=3）",
        "  conflicts [--clean --older-than=N]  分歧点快照盘点/清理（默认只报告）",
        "  audit [--json] [--root <dir>]  扫全部会话，列坏行/尾半行（只读，无恢复副本）",
        "  inspect <session>              完整性检查（NUL/坏行/尾半行）",
        "  repair <session>               先把孤儿尾字节落证，再截到最后一个完整行",
        "",
        "兼容别名（1.0 前保留）：legacy [--purge] = 0.3.0 遗留影子库盘点/清理（默认 dry-run）",
        "公共参数：--agent-dir <dir>（默认 $PI_CODING_AGENT_DIR 或 ~/.pi/agent）",
        "退出码：0 正常 / 1 失败 / 2 audit 或 scan 发现风险",
      ].join("\n"),
    );
    if (!cmd) process.exitCode = 1;
}
