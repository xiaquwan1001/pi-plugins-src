/**
 * paseo 集成（**可选**）：识别「本进程是不是被 paseo daemon 托管的 pi 子进程」。
 *
 * 2026-12-07 审计 §2.5：这两个函数原在 `core.mjs` 里，与锁算法混在一起；本包只做锁，
 * paseo 只是**可选的宿主环境探测**，所以抽到 `lib/integrations/`。`core.mjs` 用
 * `export *` 把 `detectPaseo` / `paseoManaged` 继续暴露出去，`CORE_API` 名字不变。
 *
 * 为什么需要它（2026-12-04 实测）：paseo daemon 给每个 agent 常驻一个 pi 子进程（空闲也活着），
 * 照「启动即持锁」会永久占住会话。所以 paseo 托管的进程按轮持锁（`idleYield`），
 * 空转的一方看到 `yield-request.json` 就主动让锁（协议本身仍在 `core.mjs`）。
 *
 * 不装 paseo / 不在 paseo 里跑时，这里只是两个恒返回 null 的纯函数，不影响锁。
 */
import fs from "node:fs";

/**
 * paseo 托管识别（纯函数）：daemon 直接 spawn 的 pi 子进程带 PASEO_AGENT_ID。
 * 只认「父进程命令行含 paseo」的那种 —— agent 内部用 bash 起 pi 会继承同一变量。
 * @param {Record<string,string|undefined>} env
 * @param {string} parentCmdline
 * @returns {{agentId:string,label:string}|null}
 */
export function detectPaseo(env, parentCmdline) {
  const agentId = (env?.PASEO_AGENT_ID ?? "").trim();
  if (!agentId) return null;
  if (!/paseo/i.test(parentCmdline ?? "")) return null;
  return { agentId, label: `paseo:${agentId.slice(0, 8)}` };
}

/** 本进程是否被 paseo daemon 托管；是则返回 {agentId,label}。 */
export function paseoManaged(env = process.env, ppid = process.ppid) {
  let parentCmdline = "";
  try {
    parentCmdline = fs.readFileSync(`/proc/${ppid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
  } catch {
    return null;
  }
  return detectPaseo(env, parentCmdline);
}
