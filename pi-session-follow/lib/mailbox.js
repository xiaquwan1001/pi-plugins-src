/**
 * pi-mailbox 的文件协议（只读名册 + 写 inbox），供跟随窗口「替人说话」。
 *
 * 唯一写盘：`<mailboxRoot>/inbox/<pid>/<ts>-<rand>.json`（交给持有会话的 pi-mailbox
 * 用 sendUserMessage(deliverAs="steer") 注入）。绝不碰会话文件。
 *
 * 2026-12-07 审计 §2.2：目录根口径、名册读、原子写**不再各自实现一份**，全部来自 pi-mailbox 的
 * `contract` 出口（`mailboxRoot` / `readPresence` / `writeMessage`）；本文件只保留跟随特有的语义
 * （按 sessionFile 找持有者、投递前的存活/心跳前置检查），并把老名字继续 re-export 出去 ——
 * `lib/index.js`、扩展与 pi-session-lock 都按 `pi-session-follow/mailbox` 的旧名 import。
 *
 * 目录根口径（契约 D1）：`PI_MAILBOX_DIR` > 旧名 `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` >
 * `<home>/.pi/agent/mailbox`。默认**不跟** `PI_CODING_AGENT_DIR`：读方 pi-mailbox 固定在 home，
 * 跟了反而读不到名册。
 */
import fs from "node:fs";
import path from "node:path";

import { mailboxRoot, readPresence, writeMessage } from "pi-mailbox/contract";

export { mailboxRoot, readPresence };

/** 名册心跳超过这个时间视为僵尸（与 mailbox-send 的默认 --stale 一致）。 */
export const PRESENCE_STALE_MS = 90_000;

/**
 * 按会话文件找持有者 pid（名册里 sessionFile 相同、心跳未过期）。用于没有会话锁时的跟随。
 * 名册可能把路径写成相对路径（历史 bug），两种都认。
 */
export function findPresenceBySession(sessionFile, opts = {}) {
  const mailboxDir = opts.mailboxDir ?? mailboxRoot();
  const now = opts.now ?? Date.now();
  const want = path.resolve(sessionFile);
  let names;
  try {
    names = fs.readdirSync(path.join(mailboxDir, "presence"));
  } catch {
    return null;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const pid = Number(name.slice(0, -5));
    if (!Number.isFinite(pid)) continue;
    const presence = readPresence(pid, mailboxDir);
    if (!presence?.sessionFile) continue;
    const beat = Date.parse(presence.heartbeatAt ?? "");
    if (!Number.isFinite(beat) || now - beat > PRESENCE_STALE_MS) continue;
    const have = path.resolve(presence.cwd ?? process.cwd(), presence.sessionFile);
    if (have === want || path.resolve(presence.sessionFile) === want) return { pid, presence };
  }
  return null;
}

/**
 * 把一句话投给持有会话的 pi 进程（等同用户在他那边敲一句）。
 * 只写 mailbox 的 inbox 文件，不碰会话文件。
 * @param {{pid:number, text:string, from?:string, ttlMs?:number, mailboxDir?:string, now?:number}} opts
 * @returns {{ok:boolean, reason:string, file?:string}}
 */
export function sendToMailbox(opts) {
  const pid = opts.pid;
  const text = String(opts.text ?? "").trim();
  if (!Number.isFinite(pid)) return { ok: false, reason: "没有持有者 pid" };
  if (!text) return { ok: false, reason: "空消息" };
  const mailboxDir = opts.mailboxDir ?? mailboxRoot();
  const presence = readPresence(pid, mailboxDir);
  if (!presence) return { ok: false, reason: `pid ${pid} 没有 mailbox 名册（可能不是交互会话）` };
  const now = opts.now ?? Date.now();
  const beat = Date.parse(presence.heartbeatAt ?? "");
  if (!Number.isFinite(beat) || now - beat > PRESENCE_STALE_MS) {
    return { ok: false, reason: `pid ${pid} 的名册心跳已过期（进程可能已经不在）` };
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code !== "EPERM") return { ok: false, reason: `pid ${pid} 已经不在` };
  }
  try {
    // 原子写（tmp + rename）由 contract.writeMessage() 统一做：读方按 *.json 扫，半截文件会被扣成 .bad。
    const file = writeMessage({
      pid,
      text,
      from: opts.from ?? "session-follow",
      now,
      expiresAt: new Date(now + (opts.ttlMs ?? 3600_000)).toISOString(),
      root: mailboxDir,
    });
    return { ok: true, reason: "已投递", file };
  } catch (error) {
    return { ok: false, reason: `写入信箱失败：${String(error)}` };
  }
}
