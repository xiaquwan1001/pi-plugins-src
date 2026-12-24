/**
 * 信箱路径口径（契约 D1）：唯一解析入口是 `mailboxRoot()`，其余子目录都由它派生。
 *
 * 全部是**函数**而不是模块级常量（2026-12-07 审计 §2.4）：模块级常量在 import 时求值，于是 import
 * 之后再改 `PI_MAILBOX_DIR` 一律不生效 —— 测试要 cache-busting 重新 import、诊断/单元换根也做不到。
 * 调用点现取（家目录展开走 kit `expandHome`）。
 *
 * 本文件是纯 JS（`.mjs`）+ 手写 `paths.d.mts`（2026-12-07 审计 L0 追加待办）：`pi-mailbox/contract`
 * 要从 `node_modules` 里被纯 Node 直接 import，那儿 Node 不剥离 `.ts`（ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING）。
 */
import fs from "node:fs";
import path from "node:path";

import { expandHome } from "pi-plugin-kit";
import { presenceDir, registryRoot } from "pi-session-registry/lib";

/**
 * `~` / `~/x` 展开成 `<home>/x`（薄包装 kit `expandHome`；`~user` 不支持，原样返回）。
 * 不展开的话 `PI_MAILBOX_DIR=~/mbox` 在两侧是字面量目录 `<cwd>/~/mbox`，与另一个写方算的不是一个地方。
 * @param {string} p
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env] 默认 `process.env`
 * @returns {string}
 */
export function expandHomeTilde(p, env = process.env) {
	return expandHome(p, env);
}

/**
 * 信箱根 —— 薄包装转出 `pi-session-registry/lib` 的 `registryRoot()`（唯一 owner，契约 D2）：
 *   `PI_MAILBOX_DIR` > `~/.pi/agent/mailbox`
 * 旧 env 别名（`PI_AUTO_MAILBOX_DIR` / `PI_WECHAT_MAILBOX`）已按 2026-12-24 决定删除，不再识别。
 * 默认**不跟** `PI_CODING_AGENT_DIR`：保持现状，不迁移任何已有数据。
 * `~` 前缀两侧都展开，否则同一个变量两边落点不同。
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function mailboxRoot(env = process.env) {
	return registryRoot(env);
}

/**
 * `<root>/presence`：每个交互会话一份 `<pid>.json` —— 唯一实现是 `pi-session-registry/lib#presenceDir`
 * （2026-12-24 单一真源），这里只再导出；默认根同样走 `registryRoot()`，与 `mailboxRoot()` 同值。
 */
export { presenceDir };

/**
 * `<root>/inbox`：按 `<pid>/` 分箱，投递件落在这里。
 * @param {string} [root]
 * @returns {string}
 */
export function inboxRoot(root = mailboxRoot()) {
	return path.join(root, "inbox");
}

/**
 * `<root>/pending`：离线排队（`pending/<sessionId>/<id>.json`）。
 * @param {string} [root]
 * @returns {string}
 */
export function pendingDir(root = mailboxRoot()) {
	return path.join(root, "pending");
}

/**
 * `<root>/logs`：`delivered.log` / `error.log` 等证据文件。
 * @param {string} [root]
 * @returns {string}
 */
export function logsDir(root = mailboxRoot()) {
	return path.join(root, "logs");
}

/**
 * 三个子目录都建出来（幂等）；session_start / 写名册前调用。
 * @param {string} [root]
 * @returns {void}
 */
export function ensureDirs(root = mailboxRoot()) {
	for (const dir of [presenceDir(root), inboxRoot(root), logsDir(root), pendingDir(root)]) fs.mkdirSync(dir, { recursive: true });
}
