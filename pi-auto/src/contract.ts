/**
 * 稳定公共出口：测试与跨仓契约门只认这里（文件内部结构可以动，这里的面尽量不动）。
 *
 * 这里只导出**纯函数 / 文件契约**（不导出 pi 宿主对象，也不导出单元闭包）。
 */
export * from "./kit/paths.ts";
export * from "./kit/state.ts";
export * from "./kit/wake.ts";
export * from "./kit/duration.ts";
export * from "./policy/handoff-policy.ts";
export * from "./policy/handoff-brief.ts";
export * from "./policy/reminder.ts";
export * from "./policy/error-class.ts";
export * from "./policy/boot-brief.ts";
export * from "./units/session/idle.ts";
export * from "./units/timer/store.ts";
export * from "./units/bg/store.ts";
export * from "./units/night.ts";
