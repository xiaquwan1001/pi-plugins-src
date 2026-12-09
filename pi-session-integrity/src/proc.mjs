/**
 * src/proc.mjs —— /proc 取证：进程判活（排除 pid 复用）与「谁以写方式打开着这个文件」。
 *
 * `pid + starttime` 是硬判据：pid 被复用不算同一个进程。`/proc/<pid>/stat` 的解析口径在
 * `pi-plugin-kit`（与其它插件同一实现），这里只保留本包的契约：读不到 = null / 空。
 */
import fs from "node:fs";
import { pidAlive as kitPidAlive, procStart } from "pi-plugin-kit";
import { canonicalSessionPath } from "./paths.mjs";

/** 进程的 starttime（/proc/<pid>/stat 第 22 字段）；进程不在返回 null。用于排除 pid 复用。 */
export function procStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  // `/proc/<pid>/stat` 的解析口径在 pi-plugin-kit（与其它插件同一实现）；这里保持本包契约：读不到 = null。
  return procStart(pid) ?? null;
}

export function procCmdline(pid) {
  try {
    return fs
      .readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .split("\u0000")
      .filter(Boolean)
      .join(" ")
      .slice(0, 300);
  } catch {
    return "";
  }
}

/**
 * 进程是否活着且（可选）starttime 对得上。
 * 口径只在 `pi-plugin-kit` 一处：读不到 `/proc/<pid>/stat` 且错误是 `EACCES/EPERM`（进程在、本 uid 读不到）
 * 时 kit 判**活**——这里曾自己写「读不到即死」，会让别的用户的活进程被当成死主接管。
 */
export function pidAlive(pid, startTime = null) {
  return kitPidAlive(pid, startTime === null ? null : String(startTime));
}

/** 写方式打开（O_WRONLY / O_RDWR）的 fd 才算 writer；只读者不算风险。 */
function fdIsWrite(fdInfoPath) {
  let info;
  try {
    info = fs.readFileSync(fdInfoPath, "utf8");
  } catch {
    return false;
  }
  const m = /^flags:\s*([0-7]+)/m.exec(info);
  if (!m) return false;
  const access = parseInt(m[1], 8) & 3; // 0 = O_RDONLY, 1 = O_WRONLY, 2 = O_RDWR
  return access === 1 || access === 2;
}

/**
 * 扫 /proc 找「以写方式打开着这个文件的活进程」（不含自己）。
 * pi 是逐行 appendFileSync（写一行就关 fd），所以这里抓的是长持有者；瞬时写靠 claim/增长信号。
 * @returns {Array<{pid:number, fd:number, cmdline:string}>}
 */
export function openWriters(file, opts = {}) {
  const target = canonicalSessionPath(file);
  const self = opts.selfPid ?? process.pid;
  const out = [];
  let pids;
  try {
    pids = fs.readdirSync("/proc");
  } catch {
    return out; // 没有 /proc：诚实返回空，不假装检测过
  }
  const skip = opts.skipPids ?? new Set();
  for (const name of pids) {
    if (name.charCodeAt(0) < 48 || name.charCodeAt(0) > 57) continue;
    const pid = Number(name);
    if (pid === self || skip.has(pid)) continue;
    let fds;
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue; // 别的用户的进程 / 已退出
    }
    for (const fd of fds) {
      let link;
      try {
        link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      const candidate = link.endsWith(" (deleted)") ? link.slice(0, -10) : link;
      if (candidate !== target) continue;
      if (!fdIsWrite(`/proc/${pid}/fdinfo/${fd}`)) continue;
      out.push({ pid, fd: Number(fd), cmdline: procCmdline(pid) });
      break;
    }
  }
  return out;
}
