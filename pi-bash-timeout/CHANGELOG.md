# Changelog

## 0.1.0

- 首发（阶段 1 主防线；内部实现，未 npm 发布）：给 pi `bash` 调用注入硬超时保底，不覆写 `bash`、不做 idle 看门狗。
- `src/config.ts`：默认 `PI_BASH_TIMEOUT_DEFAULT_SEC=1800` / `PI_BASH_TIMEOUT_MAX_SEC=21600` / `PI_BASH_TIMEOUT_LONG_SEC=14400`；可选 `<agentDir>/bash-timeout.json` + `<cwd>/.pi/bash-timeout.json`（项目只能收紧不能放宽）；非法/≤0/NaN/非数字回落默认并产出 issue；`ConfigCache` 按文件 mtime + env 即时失效。
- `src/policy.ts`：纯函数 `resolvePolicy`（unset/坏值 ⇒ inject default；显式 ≤MAX ⇒ keep 不改；>MAX ⇒ cap；`#pi:long` / `PI_BASH_LONG=1` ⇒ long 档；`PI_BASH_TIMEOUT_OFF=1` 只关默认注入，显式仍 cap、哨兵仍 long）；`#pi:long` 仅命令位置，复用 `pi-bash-guard#maskQuoted` 遮罩引号/heredoc；提示文案与超时恢复提示。
- `extensions/pi-bash-timeout.ts`：`tool_call`（`isToolCallEventType("bash")`，含 codemode 嵌套 `tools.bash()`）改 `event.input.timeout`；`sessionId+toolCallId` pending 兼容并行/乱序/嵌套与 session 隔离（`session_start`/`session_shutdown` 清）；`tool_result` 追加可见提示并保留 `details`/`structuredContent`；审计 `bash-timeout-cap`/`bash-timeout-long`/`bash-timeout-invalid`/`bash-timeout-timeout`（走 `pi-auto-core#audit`，不记每次 inject）；启动配置非法 `ctx.ui.notify` warning + 审计一次。
- `user_bash`：包 `createLocalBashOperations()` 的 `exec` 补 timeout 兜底（宿主 `executeBashWithOperations` 不传 timeout），合并外层 `signal`，原生超时转 `{exitCode:124}` 并写输出说明；不调 `ctx.abort()`、不打断 turn。
- 用例 36（`node --test`：config 8 / policy 11 / extension 11 / user_bash 5 / 真实子进程 3，含进程组无残留与 `#pi:long` 引号/heredoc 负例、项目配置放宽被拒、并行乱序不串号）。
