# Changelog

## 0.2.8 — 2027-01-01（静默长任务尊重显式时限）

- 修复静默长任务在显式 `timeout` 或 long 档到期前被 idle 看门狗终止的问题。总时限、最大上限、用户取消及默认档静默保护不变。`!` / `!!` 带 shell 前缀时也识别原命令首行的 `#pi:long`。
- 将 `pi-plugin-kit` 最低版本修正为 `0.6.17`，这是首次导出本插件所用 `audit` 的版本。

## 0.2.7 — 2026-12-29（README 启用状态同步）

- README 同步：已在 `~/.pi/agent/settings.json` 启用 `npm:pi-bash-timeout-guard@latest`；行为与用例不变（63）。

## 0.2.6 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.2.5 — 2026-12-24（审计走 pi-plugin-kit；看门狗拆 idle-watchdog）

- 审计改走 `pi-plugin-kit#audit`（`<agentDir>/state/auto/audit.log`，同一路径口径），移除对 `pi-auto-core` 的运行时依赖；新增 audit 解耦回归用例。
- 看门狗计时核心与共享包装 `withIdleWatchdog` 抽到 `src/idle-watchdog.ts`，`src/watchdog.ts` 保留再导出；`src/userbash.ts` 复用 `withIdleWatchdog`；`describeValue` 合并到 `src/config.ts` 导出；行为不变，用例 61→63。

## 0.2.4 — 2026-12-24（ConfigCache 方案 B-lite：缓存机制改复用 pi-plugin-kit 原语）

- `src/config.ts`：`BashTimeoutConfigCache` 内部改用 `pi-plugin-kit#createFingerprintCache`（实例级 key+指纹快照，`minIntervalMs: 0` 不节流）；`bashTimeoutConfigFingerprint` 的 mtime 部分改用 `pi-plugin-kit#fileFingerprint`，路径+env 指纹组成不变。构造选项 `agentDir`/`env`/`readText` 与 `get(cwd, env)`/`invalidate` 接口不变。
- 本包配置语义不变：key=cwd、指纹含两份文件 mtime + 用户路径 + 相关 env、不节流、返回 `{config,issues,paths}`。
- 依赖 `pi-plugin-kit` 下限 `^0.6.13` → `^0.6.16`；行为零变化，用例数不变（61）。

## 0.2.3 — 2026-12-24（内部符号改名：消除与 pi-file-write-guard 的同名异义）

- 仅内部符号改名：`src/config.ts` 的 `ConfigCache` → `BashTimeoutConfigCache`、`configPaths` → `bashTimeoutConfigPaths`、`configFingerprint` → `bashTimeoutConfigFingerprint`，并同步本包调用点（`extensions/pi-bash-timeout.ts`、`test/config.test.mjs`）与 `README.md` 中的符号名；注释补充缓存语义（cwd+mtime+env 指纹、不节流、带 `issues` 回报、仅 `invalidate()`/`session_start` 失效）。
- 行为零变化；用例数不变（61）。

## 0.2.2 — 2026-12-21

- 普通默认注入（`timeout` 未设）不再追加到 `tool_result` 的模型可见回执，改为同会话首次默认注入时 `ctx.ui.notify(..., "info")` 只提醒用户（`formatDefaultInjectNotice`）；非法值回落仍保留模型可见提示（`formatVerdictNote`）；用例 61 未变。
- 移除 idle 看门狗「生效/关闭/未生效」的 `ctx.ui.setStatus` 常驻状态栏写入（它是单次命令行为，不常驻状态）；冲突仍 `ctx.ui.notify` warning + 审计 `bash-idle-conflict`。

## 0.2.1 — 2026-12-21

- 文档同步：README 标注 npm 名 `pi-bash-timeout-guard` 已发布 0.2.1 及安装方式（无行为变化；用例 61 未变）。

## 0.2.0 — 2026-12-21（阶段 2：无输出静默看门狗）

- 默认启用 idle 看门狗：`PI_BASH_IDLE_TIMEOUT_SEC=600`（10min 无输出）、`PI_BASH_WARN_BEFORE_SEC=60`（到点前 60s 一次可见警告，约束 ≤ idle/2）；`PI_BASH_IDLE_TIMEOUT_SEC=0` 或 `PI_BASH_TIMEOUT_OFF=1` 显式关闭默认注入/不覆写 bash。
- `src/watchdog.ts`：纯逻辑 `createIdleWatchdog`（可注入时钟）、`createWatchdogOperations`（`onData` 重置计时、到点 abort 走原生 `killProcessTree`、独立 kill 标记/退出码 137、不与墙钟 `Command timed out after N` 混淆）；`src/userbash.ts` 单一 `user_bash` handler 叠加 idle 看门狗，区分 124 timeout / 137 idle kill / 外层 abort。
- `extensions/pi-bash-timeout.ts`：idle 开启时经 `createBashToolDefinition` + `registerTool` 覆写内置 `bash`（仅一次）；`getAllTools` 预检/后验 + 冲突/注册失败/无法确认 ⇒ warning + `setStatus` 未生效 + 审计 `bash-idle-conflict`，不覆盖他人工具、不静默装作生效；`tool_result` 对 idle kill 追加恢复提示；审计 `bash-idle-warn`/`bash-idle-kill`/`bash-idle-conflict`。
- 配置：新增 `idleTimeoutSec`/`warnBeforeSec` 用户/项目 JSON 字段，项目只能收紧（用户 idle=0 时项目启用正数属收紧、允许；项目把正数改 0 或改大才是放宽、拒），坏值回落并产 issue/一次 warning；热改 env/配置生效。
- README 补阶段 2 行为/默认值/限制盲区（detached `setsid` 杀不到、仅 bash/user_bash、覆写 bash 与其他覆写扩展互斥且有冲突检测、codemode 嵌套已实测覆盖、用户 abort 不误报）；用例 40→59。
- 注意：npm 包名改为 `pi-bash-timeout-guard`（`pi-bash-timeout` 已被他人占用，目录名保持 `pi-bash-timeout`）。
- 复查修复：覆写 bash 继承 `settings.shellCommandPrefix`（不再静默丢弃）；`warnBeforeSec=0` 不再在 kill 瞬间发 idle-warn；package/catalog/registry 描述更新为阶段 2 口径；用例 59→61。

## 0.1.0

- 首发（阶段 1 主防线；内部实现，未 npm 发布）：给 pi `bash` 调用注入硬超时保底，不覆写 `bash`、不做 idle 看门狗。
- `src/config.ts`：默认 `PI_BASH_TIMEOUT_DEFAULT_SEC=1800` / `PI_BASH_TIMEOUT_MAX_SEC=21600` / `PI_BASH_TIMEOUT_LONG_SEC=14400`；可选 `<agentDir>/bash-timeout.json` + `<cwd>/.pi/bash-timeout.json`（项目只能收紧不能放宽）；非法/≤0/NaN/非数字回落默认并产出 issue；配置文件读取异常（路径是目录/无权限）同样落 `source:"user"|"project"` issue 并回落默认，不抛错；`ConfigCache` 按文件 mtime + env 即时失效。
- `src/policy.ts`：纯函数 `resolvePolicy`（unset/坏值 ⇒ inject default；显式 ≤MAX ⇒ keep 不改；>MAX ⇒ cap；`#pi:long` / `PI_BASH_LONG=1` ⇒ long 档；`PI_BASH_TIMEOUT_OFF=1` 显式关闭默认注入，未设即无上限，显式仍 cap、哨兵仍 long）；`#pi:long` 仅命令首 token（`^` 锚点为主 + `pi-bash-guard#maskQuoted` 双保险）；提示文案与超时恢复提示。
- `extensions/pi-bash-timeout.ts`：`tool_call`（`isToolCallEventType("bash")`，含 codemode 嵌套 `tools.bash()`）改 `event.input.timeout`；`sessionId+toolCallId` pending 兼容并行/乱序/嵌套与 session 隔离（`session_start`/`session_shutdown` 清）；`tool_result` 追加可见提示并保留 `details`/`structuredContent`；审计 `bash-timeout-cap`/`bash-timeout-long`/`bash-timeout-invalid`/`bash-timeout-timeout`（走 `pi-auto-core#audit`，不记每次 inject）；启动配置非法 `ctx.ui.notify` warning + 审计一次。
- `user_bash`：包 `createLocalBashOperations({ shellPath })` 的 `exec` 补 timeout 兜底（`shellPath` 取 `pi.getSettings().shellPath`；宿主 `executeBashWithOperations` 不传 timeout），合并外层 `signal`，原生超时转 `{exitCode:124}` 并写输出说明；不调 `ctx.abort()`、不打断 turn。
- 用例 40（`node --test`：config 9 / policy 11 / extension 11 / user_bash 6 / 真实子进程 3，含配置路径是目录回落不抛、进程组无残留、`#pi:long` 首 token 负例、项目配置放宽被拒、并行乱序不串号）。
