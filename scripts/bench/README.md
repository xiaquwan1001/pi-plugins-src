# scripts/bench —— 插件启动/登记开销与真实常驻成本基线

只新增测量脚本，不扩展 Pi harness、不改任何包源码。分两层测：

- **静态面**（timing/registration）：全新子进程里 `import(extensionEntry)` → `default(pi)`（假宿主登记），
  计时器被虚拟化，不调用 `session_start`、不建会话、不启动模型、不联网。
- **真实常驻面**（residency）：另一个隔离子进程里启用真实 `setTimeout`/`setInterval`，调用
  `session_start`（假 ctx、临时 agentDir/cwd），短窗口观察真实触发，再调用 `session_shutdown`
  检查清理/取消与自然退出；不启动模型、不联网。

## 用法

```bash
# 人类摘要（默认测全部带 pi.extensions 的入口，每条入口跑 3 次独立子进程）
node scripts/bench/bench-plugins.mjs

# 机读 JSON（stdout 只有 JSON；不会写任何仓内文件）
node scripts/bench/bench-plugins.mjs --json

# 只测指定包（workspace 目录名或 npm 名），跑 1 次
node scripts/bench/bench-plugins.mjs --plugins pi-last-report,context-meter --runs 1

# 看计划：哪些入口会测 / 哪些包没有扩展入口（n/a）
node scripts/bench/bench-plugins.mjs --list

# 需要留档时显式写文件（路径由调用方给，默认不落盘）
node scripts/bench/bench-plugins.mjs --json --out /tmp/pi-bench.json

# 调真实常驻观察窗口（默认 250ms，范围 50..5000）
node scripts/bench/bench-plugins.mjs --residency-window-ms 500 --plugins pi-mailbox

# 测试（含 Web Search 双探针、隔离/脱敏、可重跑、CLI 负控、真实心跳与泄漏夹具）
node --test scripts/bench/test/*.test.mjs
```

选项：`--json` / `--human`（默认）/ `--both`、`--plugins <a,b>`、`--runs <1..50>`（默认 3）、
`--timeout-ms <1000..300000>`（默认 20000）、`--residency-window-ms <50..5000>`（默认 250）、
`--out <file>`、`--list`、`--strict`（选中包有扩展入口
但没测成 `measured` 时退出 1）。退出码：`0` 完成（n/a 如实列出）/ `1` `--strict` 有 n/a / `2` 用法或环境错误。

## 隔离与安全

- 每个入口每次运行是一个**新子进程**，用新的临时 `HOME`、`PI_CODING_AGENT_DIR`、`TMPDIR`、cwd；
  跑完立即删除临时根（`scripts/bench/bench-plugins.mjs` 的 `runProbeOnce`）。
- 子进程 env 是**最小白名单**（`PATH`/`HOME`/`TMPDIR`/`PI_CODING_AGENT_DIR`/`LANG`/`TZ` + 探针参数），
  不继承父进程的 API key、`PI_SUBAGENT_*`、`PI_RUNTIME_*` 等变量。
- 仅 Web Search 的两个探针在计时前从扩展入口解析并注册 `web-search-core/ts-strip`，以便加载
  `node_modules` 中的 TS；其 PATH 仅含[假 secret-tool](shims/secret-tool)，不连真实 keyring。
  加载器注册本身不计入 `importMs`，加载依赖及擦类型仍计时，资源快照和自然退出检查照常保留。
- 静态探针禁用 `fetch`、拦截 `setTimeout`/`setInterval` 为虚拟句柄（只计数，不真正计时），
  `pi.exec` 返回失败且不启动进程；真实常驻探针启用真实计时器、禁用 `fetch` 与 `net.Socket.connect`、
  `pi.exec` 同样禁用，并在 `session_shutdown` 后由 unref 看门狗兜底退出（退出码 86 表示有 ref 句柄阻止自然退出）。
- 输出里的临时目录、家目录、仓根路径被替换成 `<tmp>` / `<home>` / `<repo>`；工具只输出说明**字符数**，
  不输出说明正文/凭据。
- **不要把基准输出提交进仓**：耗时是机器相关值，只适合当次对比或本地留档。

## 指标口径

| 字段 | 口径 |
|---|---|
| `timing.importMs` | 子进程内 `import(entry)` 的墙钟时间（模块求值，含静态依赖加载） |
| `timing.registerMs` | 调用扩展 `default(pi)` 注册到假宿主的墙钟时间 |
| `timing.totalMs` | `importMs + registerMs`；每项报告 `min/median/max`（`runs` 次独立子进程） |
| `registration.tools[].descriptionChars` | `String(tool.description).length`（工具说明字符数；正文不外泄） |
| `registration.toolDescriptionChars` / `toolParametersChars` | 已登记工具说明 / 参数 schema JSON 的字符总数 |
| `registration.eventListeners` / `eventListenerCount` | 登记阶段 `pi.on(event, handler)` 的次数（按 handler 计数，含事件名分布） |
| `registration.commandCount` / `shortcutCount` | `registerCommand` / `registerShortcut` 次数 |
| `resourceRegistrations.timersAtLoad` / `timerCount` | 导入+登记阶段拦截到的 `setTimeout`/`setInterval`/`setImmediate` 调用次数与延迟 |
| `resourceRegistrations.pluginGlobals` / `globalRegistrations` | 新增且符合 `pi.*` 命名约定的全局登记（如 `pi.handoff.provider`、`pi.session.spawn.provider`） |
| `resourceRegistrations.otherGlobalsAdded` | 其它新增全局（如依赖惰性初始化 `undici`/`graceful-fs`），单独列出、不计入插件登记 |
| `resourceRegistrations.networkAttempts` / `execCalls` | 导入+登记阶段被拦截的 `fetch` / `pi.exec` 次数 |
| `resourceRegistrations.diskWrites` | 探针退出后隔离临时根里的普通文件数/字节数（含 agentDir 子集） |
| `registrationConsistent` | 多次运行的非耗时登记量是否一致（事件/工具/命令/计时器/插件全局/网络） |
| `residency.status` / `measured` / `reason` | 真实常驻测量结果：`measured` 或诚实 `n/a` + 原因（如 `session_start` handler 抛错、静态加载失败、探针失败） |
| `residency.windowMs` | 短窗口观察时长（`--residency-window-ms`） |
| `residency.static.*` | 加载/登记后的静态常驻面：`eventListenerCount`、`sessionStartHandlers`、`sessionShutdownHandlers`、`timersCreatedAtLoad`、`activeTimersAtRegister` / `refdTimersAtRegister` / `unrefedTimersAtRegister`、`activeResourcesAtRegister`（`process.getActiveResourcesInfo()` 计数） |
| `residency.runtime.*` | 假宿主 `session_start` 后的真实常驻：`sessionStartInvoked` / 错误、`timersCreatedDuringSessionStart`、`activeTimersAfterStart` / `refd` / `unrefed`、延迟清单、`activeResourcesAfterStart`；`observation.firedTotal` / `firedTimers` / `firedByKind` / `firedTimersDetail`（短窗口内真实触发次数） |
| `residency.cleanup.*` | `session_shutdown` 的清理/取消行为：`sessionShutdownInvoked` / 错误、`clearedByShutdown`、`activeTimersAfterShutdown` / `refd` / `unrefed`、`leakedTimers[]`（`kind/delayMs/phase/refed`）、`blocksExit`、`naturalExit`、`forcedExit`、`timedOut`、`exitCode` |
| `residency.eventListenersByEvent` / `networkAttempts` / `execCalls` | 登记期 `pi.on` 事件分布、被拦截的网络/exec 次数 |
| `summary.totals.residency*` | 各入口 `activeTimersAfterStart` / `firedInWindow` / `clearedByShutdown` / `leakedTimers` / `blocksExit` 汇总 |
| `packagesWithoutExtension[]` | 没有 `pi.extensions` 的库/CLI 包：`status: "n/a"` + 原因 |

## 限制

- 真实常驻面是**假宿主**：`session_start` 只触发扩展注册的 handler，使用假 `ctx`（`tui` 模式、空会话/名册），
  不复现真实 pi 会话的完整生命周期（如真实工具调用、模型回合、`/reload`、多进程名册交互）。
- 默认窗口 250ms 内，默认 4s/15s 心跳不会触发（`firedTotal=0` 是真实结果）；需要观察慢心跳请显式加大
  `--residency-window-ms`，或用测试夹具的 20ms 心跳验证触发计数与泄漏判据。
- 不测真实工具执行/模型调用/网络延迟。
- 不测宿主（pi）加载扩展本身的 jiti/编译开销；这里走的是 Node 原生 TS strip 的直接 `import`。
- 每个入口独占冷进程，不能把整个宿主依赖图算成扩展在 Pi 中的增量成本。例如 Bash Timeout 静态导入
  宿主的工具工厂与事件判据；对照时可在独立进程先导入 `@earendil-works/pi-coding-agent`，再单独计时入口导入。
  不宜为降低冷进程数字而推迟守卫注册：会影响启动时的覆写冲突检查、首次调用保护和加载失败时机。
- 导入耗时包含机器负载与文件系统缓存差异；多次运行取 `min/median/max` 只能降低噪声，不能跨机器比较。
- 假宿主覆盖了仓内扩展在静态登记阶段用到的 API；未知宿主方法会被记录到 `unknownHostCalls` 而不是抛错。
  若未来扩展在登记阶段调用新的宿主 API，需要同步探针假宿主。
