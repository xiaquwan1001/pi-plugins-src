#!/usr/bin/env node
/**
 * pi-session-integrity CLI —— 离线入口（不需要 pi 在跑）。
 *
 *   pi-session-integrity status [session]
 *   pi-session-integrity audit [--json] [--root <sessions>]
 *   pi-session-integrity inspect <session>
 *   pi-session-integrity sync <session>
 *   pi-session-integrity repair <session>
 *   pi-session-integrity restore <session> [--out <path>] [--in-place]
 *
 * 公共参数：--agent-dir <dir>（默认 $PI_CODING_AGENT_DIR 或 ~/.pi/agent）
 */
import fs from "node:fs";
import path from "node:path";
import {
  auditSessions,
  inspect,
  listSnapshots,
  readMeta,
  repairTail,
  pruneShadows,
  restore,
  salvageFile,
  syncAll,
  shadowDir,
  shadowPath,
  sync,
} from "../core.mjs";

const argv = process.argv.slice(2);
const flags = new Map();
const positional = [];
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg.startsWith("--")) {
    const name = arg.slice(2);
    const takesValue = ["agent-dir", "root", "out"].includes(name) || !name.includes("=");
    const inline = name.split("=");
    if (inline.length > 1) flags.set(inline[0], inline.slice(1).join("="));
    else if (takesValue && i + 1 < argv.length && !argv[i + 1].startsWith("--")) flags.set(name, argv[++i]);
    else flags.set(name, true);
  } else positional.push(arg);
}

const agentDir = flags.get("agent-dir");
const opts = agentDir && agentDir !== true ? { agentDir: String(agentDir) } : {};
const [cmd, target] = positional;

const fmt = (n) => `${n}`.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};
const needSession = () => {
  if (!target) fail("缺少会话文件参数：<session.jsonl>");
  if (!fs.existsSync(target)) fail(`会话文件不存在：${target}`);
  return path.resolve(target);
};

function printStatus(file) {
  if (!file) {
    console.log("影子根目录：", path.join(process.env.PI_CODING_AGENT_DIR || path.join(process.env.HOME || "", ".pi/agent"), "session-history"));
    return;
  }
  const dir = shadowDir(file, opts);
  const meta = readMeta(dir);
  const snapshots = listSnapshots(dir);
  const shadow = shadowPath(file, opts);
  console.log(`会话：  ${path.resolve(file)}`);
  console.log(`大小：  ${fmt(fs.existsSync(file) ? fs.statSync(file).size : 0)} 字节`);
  console.log(`影子：  ${fs.existsSync(shadow) ? shadow : "(未建立)"}`);
  console.log(`记录：  ${meta ? `${fmt(meta.size)} 字节 @ ${meta.updatedAt}` : "-"}`);
  console.log(`快照：  ${snapshots.length} 个`);
  for (const snap of snapshots.slice(-3)) console.log(`  · ${path.basename(snap)}`);
}

function printInspect(file) {
  const info = inspect(file, { maxScanBytes: Number(flags.get("scan-mb") ?? 256) * 1024 * 1024 });
  if (info.missing) fail(`会话文件不存在：${file}`);
  console.log(JSON.stringify({ file, ...info }, null, 2));
  return info;
}

switch (cmd) {
  case "status":
    printStatus(target ? path.resolve(target) : null);
    break;
  case "audit": {
    const report = auditSessions({ ...opts, root: flags.get("root") && flags.get("root") !== true ? String(flags.get("root")) : undefined });
    if (flags.get("json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `扫描 ${report.scanned} 个会话（${(report.bytesScanned / 1024 / 1024).toFixed(1)} MB）：损坏 ${report.damaged}，正在写 ${report.writing}，有影子 ${report.restorable}（可重建现存条目；已清零的字节救不回来）`,
      );
      for (const row of report.rows) {
        const badges = [];
        if (row.nulLines) badges.push(`NUL ${row.nulLines}`);
        if (row.badLines) badges.push(`坏行 ${row.badLines}${row.salvageable ? `（可抢救 ${row.salvageable}）` : ""}`);
        if (row.tailPartial) badges.push(`尾半行 ${row.tailBytes}B`);
        badges.push(row.recoverable ? "有影子" : "无影子");
        console.log(`  ${row.file}\n    ${badges.join(" · ")}`);
      }
    }
    process.exitCode = report.damaged ? 2 : 0;
    break;
  }
  case "inspect":
    printInspect(needSession());
    break;
  case "sync": {
    const file = needSession();
    const result = sync(file, opts);
    printStatus(file);
    console.log(`同步：${result.state}${result.appended ? `，新增 ${fmt(result.appended)} 字节` : ""}${result.archived ? `，旧影子归档 ${result.archived}` : ""}`);
    break;
  }
  case "repair": {
    const file = needSession();
    const info = inspect(file, { maxScanBytes: 256 * 1024 * 1024 });
    const result = repairTail(file, opts);
    console.log(JSON.stringify({ before: { tailPartial: info.tailPartial, nulLines: info.nulLines, badLines: info.badLines }, repair: result }, null, 2));
    break;
  }
  case "baseline": {
    const started = Date.now();
    const report = syncAll({
      ...opts,
      root: flags.get("root") && flags.get("root") !== true ? String(flags.get("root")) : undefined,
      onProgress: flags.get("quiet")
        ? null
        : (row) => {
            if (row.state === "error") process.stderr.write(`  ! ${row.file}: ${row.error}\n`);
          },
    });
    console.log(
      `扫描 ${fmt(report.scanned)} 个会话：新建/重建基线 ${fmt(report.baselined)}，增量 ${fmt(report.appended)}，` +
        `跳过超大 ${fmt(report.skipped)}，失败 ${fmt(report.failed)}；影子合计 ${fmt(report.bytes)} 字节` +
        `（新增 ${fmt(report.appendedBytes)}），耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`,
    );
    for (const row of report.rows) console.log(`  · ${row.file} — ${row.state}${row.lostBytes ? ` 少 ${row.lostBytes} 字节（旧影子已归档）` : ""}`);
    process.exitCode = report.failed ? 1 : 0;
    break;
  }
  case "prune": {
    const days = Number(flags.get("delete-orphan-days") ?? flags.get("older-than") ?? 0) || 0;
    const report = pruneShadows({ ...opts, deleteOrphanDays: days });
    if (flags.get("json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `影子目录 ${fmt(report.scanned)} 个 / ${(report.bytes / 1024 / 1024 / 1024).toFixed(2)} GB：` +
          `原始会话已不存在 ${fmt(report.orphan)} 个（${(report.orphanBytes / 1024 / 1024).toFixed(1)} MB）` +
          `${days ? `，删除 ${fmt(report.removed)} 个（${(report.removedBytes / 1024 / 1024).toFixed(1)} MB）` : "（dry-run：加 --delete-orphan-days N 才删）"}`,
      );
      for (const row of report.rows.slice(0, 10)) console.log(`  · ${row.dir} — ${row.ageDays}d ${row.action}`);
    }
    process.exitCode = 0;
    break;
  }
  case "salvage": {
    const file = needSession();
    const write = Boolean(flags.get("write"));
    const result = salvageFile(file, { ...opts, write });
    console.log(
      JSON.stringify(
        {
          file,
          dryRun: !write,
          recovered: result.recovered,
          skipped: result.skipped,
          backup: result.backup,
          orphansPath: result.orphansPath,
          orphanPreview: result.orphans.slice(0, 3),
        },
        null,
        2,
      ),
    );
    if (!write && result.recovered > 0) console.log("\n（dry-run：加 --write 才落盘；落盘前会整份备份成快照）");
    break;
  }
  case "restore": {
    const file = needSession();
    const result = restore(file, {
      ...opts,
      out: flags.get("out") && flags.get("out") !== true ? String(flags.get("out")) : undefined,
      inPlace: Boolean(flags.get("in-place")),
    });
    console.log(
      JSON.stringify(
        { out: result.out, entries: result.entries, salvaged: result.salvaged, dropped: result.dropped, duplicates: result.duplicates, danglingParents: result.danglingParents, sources: result.sources, backup: result.backup },
        null,
        2,
      ),
    );
    if (!result.out) process.exitCode = 1;
    break;
  }
  default:
    console.log(
      [
        "用法：pi-session-integrity <command> [args]",
        "",
        "  status [session]                 影子/快照/记录状态",
        "  audit [--json] [--root <dir>]    扫全部会话，列损坏/可恢复",
        "  inspect <session>                完整性检查（NUL/坏行/尾半行）",
        "  sync <session>                   立即把新增内容追进影子",
        "  baseline [--root <dir>] [--quiet] 给整个会话库建基线（只读原文件、只写影子）",
        "  repair <session>                 先把孤儿尾字节落证，再截到最后一个完整行",
        "  salvage <session> [--write]      离线抢救「崩溃半行粘连」的条目（默认 dry-run）",
        "  prune [--delete-orphan-days N]   盘点影子库；原会话已消失的孤儿影子可显式清理（默认 dry-run）",
        "  restore <session> [--out p] [--in-place]  从影子/快照重建",
        "",
        "公共参数：--agent-dir <dir>（默认 $PI_CODING_AGENT_DIR 或 ~/.pi/agent）",
        "退出码：0 正常 / 1 失败 / 2 audit 发现损坏",
      ].join("\n"),
    );
    if (!cmd) process.exitCode = 1;
}
