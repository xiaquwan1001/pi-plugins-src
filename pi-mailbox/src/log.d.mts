/**
 * `src/log.mjs` 的类型声明（2026-12-07 审计 L0 追加待办）：
 * 实现是纯 JS，发布面要被 TS 消费（`index.ts` / `src/delivery.ts` / `src/gc.ts`），所以手写这一份。
 * 形状与 `src/log.mjs` 的 JSDoc 一一对应；改签名时两侧一起改。
 */

/** 单个日志文件的轮转阈值（2 MiB）。 */
export const LOG_MAX_BYTES: number;

/** `<kind>.log` 的绝对路径。 */
export function logPath(kind: string, root?: string): string;

/** 超过 `maxBytes` 就把当前文件挪到唯一名字（`<file>.<pid>`）；不存在的文件静默跳过。 */
export function rotateLog(file: string, maxBytes?: number, now?: number): void;

/** 追加一条结构化日志；任何失败都吞掉（信箱坏了不能影响会话本身）。 */
export function logLine(kind: string, fields: Record<string, unknown>, root?: string): void;
