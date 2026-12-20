/**
 * `src/paths.mjs` 的类型声明（2026-12-07 审计 L0 追加待办）：
 * 实现是纯 JS，发布面要被 TS 消费（`index.ts` / `src/delivery.ts` / `src/gc.ts`），所以手写这一份。
 * 形状与 `src/paths.mjs` 的 JSDoc 一一对应；改签名时两侧一起改。
 */

/** `~` / `~/x` 展开成 `<home>/x`；`~user` 不支持，原样返回。 */
export function expandHomeTilde(p: string, env?: NodeJS.ProcessEnv | Record<string, string | undefined>): string;

/** 信箱根：`PI_MAILBOX_DIR` > `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `<agent dir>/mailbox`。 */
export function mailboxRoot(env?: NodeJS.ProcessEnv | Record<string, string | undefined>): string;

/** `<root>/presence`。 */
export function presenceDir(root?: string): string;

/** `<root>/inbox`。 */
export function inboxRoot(root?: string): string;

/** `<root>/pending`：离线排队目录。 */
export function pendingDir(root?: string): string;

/** `<root>/logs`。 */
export function logsDir(root?: string): string;

/** 三个子目录都建出来（幂等）。 */
export function ensureDirs(root?: string): void;
