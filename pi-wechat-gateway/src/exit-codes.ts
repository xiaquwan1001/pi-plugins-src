/**
 * 全包统一退出码口径（审计 §2.10）：0 成功 / 1 操作失败 / 2 用法 / 3 前置不满足 / 4 环境不可用 / 78 配置错。
 * 只在本模块与内部 CLI 模块用命名常量，别再写字面量 —— `run` 的 3/78 与 systemd 单元的
 * RestartPreventExitStatus 是同一套契约。2026-12-16 从 main.ts 收进内部模块（不再由包根出口暴露）。
 */
export const EXIT_OK = 0;
/** 命令本身失败（systemctl 报错、配对进程失败…）：可能自愈，不算配置错。 */
export const EXIT_FAILURE = 1;
/** 用法错：参数不对、非交互终端缺 `--yes`。 */
export const EXIT_USAGE = 2;
/** 前置不满足：没凭据、单元没装 —— 人跑一条命令就能解决。 */
export const EXIT_PRECONDITION = 3;
/** 环境不可用：没有 systemd user 会话 / systemd 操作失败。 */
export const EXIT_ENV = 4;
/** 配置错：vendor 探针缺符号、当前 node 没有内置 TypeScript 支持、生成的单元自检失败。 */
export const EXIT_CONFIG = 78;
