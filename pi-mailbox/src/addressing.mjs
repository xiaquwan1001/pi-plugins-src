/**
 * 信箱的**寻址面**单一入口（`pi-mailbox/addressing`，2026-12-12 职责收敛）：
 * 「信箱在哪」+「谁在线」这两件事读方只需要记这一个 import。
 *
 * 为什么单独一个出口，而不是让读方 import 三个文件：
 *   - `paths.mjs`（根/子目录）与 `presence.mjs`（谁在线）是**同一件事的两半**：根算错，名册就扫不到；
 *     以前读方要自己组合两处，`wechat-gateway-cli` 就是那么抄出第二份根解析的（见 `docs/OWNERSHIP.md` §2）。
 *   - 与 `pi-mailbox/contract` 的分工：`contract` 是**写方**契约（根解析 + 原子写 + 投递件 + 名册写），
 *     `addressing` 是**读方**面（只读、无副作用），读方不应当为了「谁在线」去拿一份含写函数的契约。
 *
 * 约束（与 `contract.mjs` 同一条）：本文件是发布面，从 `node_modules` 里被纯 Node 直接 import，
 * 所以必须是纯 `.mjs` + 手写 `addressing.d.mts`，**不 import `pi-plugin-kit`、不 import 宿主 pi**。
 * 类型真源是 `addressing.d.mts`；改签名两侧一起改。
 *
 * 与 `wechat-gateway-cli` 的关系：它**故意**保持独立实现（卖点是「不装 pi-mailbox 也能用」），
 * 两份根解析/名册扫描由 `tests/contracts/contract-check.mjs` 的 C1 / C27 对拍 —— 那是刻意的双实现 + 机检，
 * 不是漏掉的重构。
 */
export {
	expandHomeTilde,
	inboxRoot,
	logsDir,
	mailboxRoot,
	presenceDir,
} from "./paths.mjs";
export { pidAlive, PRESENCE_REQUIRED, listPresence, readPresence } from "./presence.mjs";
