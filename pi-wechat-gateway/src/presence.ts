/**
 * 在线名册（`<mailboxRoot>/presence/<pid>.json`）只读面：**只服务 status 与 `wechat_send pid=`**。
 *
 * 2026-12-18 名册独立成运行时状态服务后，扫描判据唯一真源是 `pi-session-registry/lib`
 * （与 `pi-mailbox/src/presence.mjs` 同一个实现）；本文件保留 `listPresence(dir, staleMs)` 形参包装，
 * 既有调用方与 C27 对拍不用改。
 *
 * 2026-12-07 起网关的入站落点只有一条（`stateDir/inbox-queue`，由 `wechat_pull` 拉取）：
 * mailbox 直接投递与 pending 补投都删了，所以本文件**不再参与任何投递决策** ——
 * 名册坏了/没有名册都不影响收消息，只是 `pid` 参数与 `status.online` 会空。
 */
import { listPresence as listPresenceOf } from "pi-session-registry/lib";

export type Presence = { pid: number; cwd: string; sessionId?: string; boot?: boolean; heartbeatAt?: string };

export function listPresence(presenceDir: string, staleMs = 90_000): Presence[] {
	return listPresenceOf(presenceDir, { staleMs }) as Presence[];
}
