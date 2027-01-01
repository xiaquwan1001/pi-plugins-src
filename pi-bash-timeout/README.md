# pi-bash-timeout-guard（目录 pi-bash-timeout）

给 pi 的 `bash` 调用加**两层兜底**：

- **阶段 1（硬超时保底）**：模型不传 `timeout` 或传坏值时注入默认上限，显式传得过大时压到硬上限；同时覆盖 codemode 内嵌 `tools.bash()`（阶段 0 实测走同一个 `tool_call`）和用户 `!`/`!!` 命令（`user_bash` operations 补 timeout 兜底）。
- **阶段 2（无输出静默看门狗）**：只对未指定有效 `timeout` 且未选 long 档的命令，在连续无输出时先警告一次、到点终止并清理进程组；默认 `PI_BASH_IDLE_TIMEOUT_SEC=600`（10min）、`PI_BASH_WARN_BEFORE_SEC=60`。`idle=0` 或 `PI_BASH_TIMEOUT_OFF=1` 时**不覆写 bash**（只保留阶段 1）。

静默长任务可直接传 `timeout: 2400`（40 分钟），即使连续 10 分钟没有输出也不会被提前终止。也可以在命令首行单写 `#pi:long`，下一行写命令。两种方式都不需要心跳输出，仍受 `maxSec` 和手动取消约束。

## 行为（真源）

### 阶段 1：超时 policy

| 输入 | 动作 | 生效 timeout | `tool_result` 追加提示 | 审计 |
|---|---|---:|---|---|
| `timeout` 未设 | `inject` | `defaultSec`（默认 1800） | 否；同会话首次默认注入给用户一次 `ctx.ui.notify` info（不进模型回执） | 不落（避免每次 inject 刷日志） |
| `timeout` 为 `0` / `-1` / `NaN` / `null` / 不可 coerce 的非数字（真机 `"300"` 会被宿主 coerce，见下方补充） | `inject`（坏值必红，绝不变成无上限） | `defaultSec` | 是（说明非法值已忽略） | `bash-timeout-invalid`（`source:"input"`） |
| 显式正整数且 ≤ `maxSec` | `keep`（**不改不提示**） | 原值 | 否 | 不落 |
| 显式正整数且 > `maxSec` | `cap` | `maxSec`（默认 21600） | 是（说明已压到上限） | `bash-timeout-cap` |
| `#pi:long`（仅命令首个非空白 token）或 env `PI_BASH_LONG=1` 且无显式 timeout | `long` | `longSec`（默认 14400） | 是 | `bash-timeout-long` |
| `#pi:long` / `PI_BASH_LONG=1` **且** 显式 timeout | 显式优先（≤max keep / >max cap） | 显式值（上限 `maxSec`） | 按 keep/cap | 按 keep/cap |
| `PI_BASH_TIMEOUT_OFF=1` 且无显式 timeout | `keep`（显式豁免；同时不启用 idle 看门狗/不覆写 bash） | 不注入（`undefined`；非法 timeout 键会被删除以免宿主报错） | 仅非法值场景提示 | 非法值仍记 `bash-timeout-invalid` |
| 任一 bash 结果出现 `Command timed out after N seconds`（`isError`） | 结果后置提示 | — | 是（恢复路径：不要盲目重跑 / `#pi:long` / `auto_bg`） | `bash-timeout-timeout`，并 `ctx.ui.notify` warning |

### 阶段 2：idle 看门狗

- **逐次判定**：有效的显式 `timeout`（含压到 `maxSec` 的情况）、`#pi:long` 或 `PI_BASH_LONG=1` 只计总时长，不产生 idle 警告或终止。工具按 `sessionId + toolCallId` 查注入前的决策，不按秒数猜测；显式传 `1800` 与默认注入 `1800` 不同。`!`/`!!` 从添加 `shellCommandPrefix` 前的原始命令识别标记。
- **注册条件**：`idleTimeoutSec > 0` 且 `off=false`。启动时（`session_start`）用 `createBashToolDefinition` + `pi.registerTool(...)` **覆写 `bash` 恰好一次**（保留内置 schema / description / `promptSnippet` / `promptGuidelines` / 渲染）。`idle=0` 或 `PI_BASH_TIMEOUT_OFF=1` ⇒ 不覆写，继续用宿主内置 bash。
- **活动定义**：只有 `operations.exec` 的 `onData`（stdout/stderr 任意输出）算活动；每次输出只更新时间戳，不重建计时器（高频输出不会抖动）。宿主 `executeBashWithOperations` 调 `exec` **不传 timeout**，idle 计时基于 `onData`，并在 `finally` 清理。
- **警告一次**：距上次输出达到 `idleTimeoutSec - warnBeforeSec` 时向输出流写一行 `[pi-bash-timeout] idle-warn ...` 并审计 `bash-idle-warn`；同一段静默期只警告一次。`warnBeforeSec` 解析后保证 `≤ idleTimeoutSec/2`（`idle=0` 时为 0）。
- **到点终止**：静默达到 `idleTimeoutSec` 时向输出流写 `[pi-bash-timeout] idle-kill ...`、审计 `bash-idle-kill`（`exitCode:137`）、abort 合并后的 `AbortController`，由原生 `createLocalBashOperations` 的 abort 路径 `killProcessTree` 杀进程组。operations 返回 `{exitCode:137}`。
- **独立分类（不混墙钟超时）**：idle kill 不抛 `timeout:<N>`，宿主不会打印 `Command timed out after N seconds`；扩展 `tool_result` 用 `IDLE_KILL_RE`（`[pi-bash-timeout] idle-kill`）识别，追加 `formatIdleRecoveryNote()`（idle 看门狗、exit 137、进程组已清理、恢复路径），**不落入 `TIMEOUT_STATUS_RE` 超时分类**，保留原 `details` / `structuredContent`。idle 与墙钟 timeout 谁先到谁触发，文案/审计各自独立；idle kill 也会 `ctx.ui.notify(..., "warning")` 一次。
- **user_bash 单 handler 合并**：仍只有一个 `user_bash` handler，`createUserBashOperations` 内同时做 timeout 兜底 + idle 看门狗（不新增第二个 handler，避免宿主 `emitUserBash` 取第一个非 undefined 结果时被短路）。idle kill 返回 `{exitCode:137}` 并写输出说明，不报 124；用户外层 abort（Esc）原样抛 `aborted`，不误报 timeout/idle。
- **覆写冲突检测**：注册前用 `pi.getAllTools()` 找 `bash`：
  - `sourceInfo.path` 不是 `builtin:bash`（已被别的扩展占用）⇒ 不覆盖他人工具；
  - `getAllTools` 不可用/不返回数组/抛错（无法确认）或未发现内置 `bash` ⇒ 视为无法确认；
  - `registerTool` 缺失/抛错，或注册后 `getAllTools()` 里 `bash` 来源不是本扩展 ⇒ 注册未生效。
  以上任一情况都 **不静默假装生效**：`ctx.ui.notify(..., "warning")` 说明原因、审计 `bash-idle-conflict`（同一签名只报一次，不刷屏），只保留阶段 1 的 `tool_call` timeout 兜底。idle 看门狗是单次命令行为，不在状态栏常驻任何「生效/未生效」状态。

补充：

- **`PI_BASH_TIMEOUT_OFF=1` 语义**：**显式关闭默认注入与 idle 看门狗**——未设 timeout 时不注入（无上限，`effectiveTimeoutSec:undefined`）；显式 timeout 仍受 `maxSec` 上限约束，`#pi:long` / `PI_BASH_LONG=1` 仍给 `longSec` 档（它只豁免默认档保底与 idle，不是全局关上限）。布尔真值认 `1/true/yes/on`。
- **`#pi:long` 只在命令位置算**：主判据是命令首个非空白 token 的 `^` 锚点（通常写成单独一行 `#pi:long`，下一行再写命令；同一行写会被 shell 当注释把整行注释掉），已排除 `echo "#pi:long"`、`echo hi #pi:long`、`cat <<EOF\n#pi:long\nEOF` 等负例；再复用 `pi-bash-guard#maskQuoted` 抹掉引号/heredoc 正文作双保险（单测钉住负例不豁免，不声称单独证明遮罩判别力）。
- **宿主参数校验先于 hook**：宿主 `bash` schema 带 `coerce`，真机链路里 `{"timeout":"300"}` 会先被校验 coerce 成 `300`（到 hook 时是合法数字，走 `keep`，不会走策略的字符串非法分支）；不可 coerce 的字符串（如 `"abc"`）在 hook 前就被宿主 `Validation failed for tool "bash"` 拒绝，根本不会执行；`null` 会被丢弃（hook 看到 `undefined` ⇒ 注入默认 1800）。`src/policy.ts` 单测直接调 `resolvePolicy`，把 `"300"` 当非法字符串只是绕过宿主 schema 时的防御性兜底口径，**与真机链路不同**。
- **`tool_result` 只动匹配的 bash 结果**：按 `sessionId + toolCallId` 找 pending（并行、乱序、codemode 嵌套 `<parentId>/<n>` 都不串号）；只有 `cap` / `long` / 非法值回落 / 超时 / idle kill 才追加一个 `{type:"text"}` 块到 `content`，原 `content` / `details` / `structuredContent` 原样保留；普通默认注入（`timeout` 未设）与不相关/非 bash 结果原样返回 `undefined`。
- **`user_bash` 包装**：扩展给 `user_bash` 返回包了 `createLocalBashOperations({ shellPath })` 的 `operations`（`shellPath` 取自 `pi.getSettings().shellPath`，即宿主合并后的全局+项目设置并做 `~` 展开；宿主 `executeBashWithOperations` 调 exec 时**不传 timeout**，阶段 0 实测）。包装层按同一 policy 把 `effectiveTimeoutSec` 作为 `timeout` 传给原生 exec（原生 `setTimeout` → `killProcessTree` 杀进程组），并把外层 `signal` 合并进自己的 `AbortController`。原生抛 `timeout:<N>` 时转成正常结果 `{exitCode:124}` 并把说明写入输出流；外层 abort 仍原样抛 `aborted`（不算超时、不吞成 124）。超时只终止该命令，不打断当前 turn（**不调用 `ctx.abort()`**，阶段 0 实证它 abort 整轮）。
- **配置非法**：启动（`session_start`）或首次调用时发现 issue ⇒ `ctx.ui.notify(..., "warning")` + 审计 `bash-timeout-invalid`（`source:"config"`），同一组 issue 签名只报一次，不刷屏。
- 审计统一走 `pi-plugin-kit#audit`（`<agentDir>/state/auto/audit.log`，`PI_AUTO_AGENT_STATE` 可覆盖根）；事件字段带 `via`（`tool_call` / `user_bash`）、`sessionId`、`cwd`、`toolCallId`，idle 事件额外带 `idleSec` / `warnBeforeSec` / `silentSec`（kill 带 `exitCode:137`）；命令只记前 120 字符。

## 默认值与配置

### 环境变量（最高优先，可放宽）

| 变量 | 默认 | 说明 |
|---|---:|---|
| `PI_BASH_TIMEOUT_DEFAULT_SEC` | `1800`（30min） | 未设/坏 timeout 时注入的默认硬上限 |
| `PI_BASH_TIMEOUT_MAX_SEC` | `21600`（6h） | 任何显式 timeout 的硬上限（也约束 default/long 档） |
| `PI_BASH_TIMEOUT_LONG_SEC` | `14400`（4h） | `#pi:long` / `PI_BASH_LONG=1` 档 |
| `PI_BASH_IDLE_TIMEOUT_SEC` | `600`（10min） | 默认档的无输出静默看门狗阈值；`0` = 关闭看门狗（不覆写 `bash`）；`off=1` 时同样不启用 |
| `PI_BASH_WARN_BEFORE_SEC` | `60` | idle 到点前多少秒先警告一次；解析后 `≤ idle/2`，`0` = 不警告，`idle=0` 时强制归零 |
| `PI_BASH_TIMEOUT_OFF` | 未设（false） | 显式关闭默认注入与 idle 看门狗；显式 timeout 仍受 max 上限、`#pi:long` 仍 long；语义见上 |
| `PI_BASH_LONG` | 未设 | `1`（或 true/yes/on）生效为 long 档 |

合法值：`default/max/long` 为有限正数，`idle/warn` 为有限非负数，且都 `≤` 宿主硬上限 `2147483.647` 秒；非法/NaN/非数字/超上限回落上一层值并产出 issue。空白字符串按未设处理。

### JSON 文件（可选）

- 用户配置：`<agentDir>/bash-timeout.json`（默认 `~/.pi/agent/bash-timeout.json`，尊重 `PI_CODING_AGENT_DIR`）
- 项目配置：`<cwd>/.pi/bash-timeout.json`

```json
{
  "defaultSec": 1800,
  "maxSec": 21600,
  "longSec": 14400,
  "idleTimeoutSec": 600,
  "warnBeforeSec": 60,
  "off": false
}
```

- 优先级：内置默认 < 用户文件 < 项目文件 < 环境变量。
- **项目配置只能收紧不能放宽**：`defaultSec`/`maxSec`/`longSec` 大于当前值，`idleTimeoutSec` 变大或改成 `0`（关闭看门狗），`warnBeforeSec` 变大，或 `off: true`（当前为 false）⇒ 该键被拒并产出 issue（`source:"project"`，文案含「只能收紧不能放宽」）。用户 `off:true` 时项目写 `off:false` 是收紧，允许；用户 `idle=0` 时项目启用正数 idle 是收紧，允许。
- 文件读取失败（路径是目录/无权限）/ JSON 解析失败 / 非对象 / 字段类型错误 ⇒ 忽略该来源并按上一层回落 + issue（不抛、不影响会话）；`session_start`/`tool_call` 不再因坏配置报错。
- 关系约束：`defaultSec` 或 `longSec` 超过 `maxSec` 时压到 `maxSec`；`warnBeforeSec > idleTimeoutSec/2` 时压到 `idle/2`，均产出 `source:"relation"` issue；`idleTimeoutSec=0` 时 `warnBeforeSec` 归零（不报 issue）。
- 配置缓存按「文件 mtime + 相关 env」即时失效（编辑配置无需 `/reload`），每次调用最多两次 stat。idle 看门狗的阈值在**每次 exec 时**经 `resolveIdle` 读取最新配置，所以热改 `PI_BASH_IDLE_TIMEOUT_SEC` / `PI_BASH_WARN_BEFORE_SEC` 对下一次调用立即生效。

## 实测依据

阶段 0（真 pi，隔离临时 agentDir）实测：

1. `pi.on("tool_call")` 对 `bash` 触发且 `event.input` 可变；注入 `timeout: 2` 跑 `sleep` 在 2s 内以 `Command timed out after 2 seconds` 结束，`pgrep` 无残留（原生 `killProcessTree` 杀整个进程组）。
2. **codemode 不是盲区**：脚本里 `tools.bash({ command })` 会触发嵌套 `tool_call`（`toolCallId="call_.../2"`, `parentToolCallId="call_..."`），注入的 `timeout` 被宿主执行。本包用 `sessionId + toolCallId` 索引因此自动覆盖嵌套调用。
3. `ctx.abort()`（工具超时回调里调用）会 abort 整个 agent turn ⇒ **不使用 `ctx.abort()`**；`user_bash` 超时/idle 走原生 abort → `killProcessTree`，只终止该命令。
4. `user_bash` 的 `executeBashWithOperations` 调 `operations.exec(command, cwd, { onData, signal })` 时**没有 timeout 参数**；因此用户 `!`/`!!` 必须由本包包装 `createLocalBashOperations()` 补 `timeout`（已实现并单测 + 真实子进程测试）。
5. 宿主 `bash` 无默认 timeout（`timeout` 是 optional，无 timeout 即不设计时器）；可注入 `event.input.timeout` 且不重新校验。

阶段 2 真实子进程与假时钟实测（`test/watchdog.test.mjs` + `test/subprocess.test.mjs`，均为 1s 级短用例）：

- 假时钟：`onData/touch` 重置静默窗口；warn 在 `idle - warn` 只触发一次；`warn > idle/2` 被压到 `idle/2`；到点 abort 且返回 exit 137，不落 `Command timed out`；外层 abort 原样抛 `aborted`。
- 真实子进程（扩展覆写后的 bash，`PI_BASH_IDLE_TIMEOUT_SEC=1`）：无输出 `sleep` 约 1s 被终止（exit 137）且进程组无子/孙残留；每 200ms 输出的长任务跨过 1s 阈值不被杀；墙钟 timeout=1 与 idle=5 共存时仍报 `Command timed out after 1 seconds`；与 idle=1 共存时 idle 先杀且 `tool_result` 走 idle note；`user_bash` idle 杀返回 137 不报 124，用户 abort 抛 `aborted` 且无 idle/timeout 审计；先以 600s 注册后热改 `PI_BASH_IDLE_TIMEOUT_SEC=1`，下一次调用即按 1s 杀。

## 限制与盲区

- **detached（`setsid`/双重 fork）后代杀不到**：原生按进程组清理；`setsid` / 双重 fork 脱离进程组的后代仍可能存活（原生同一边界）。`&` 后台但仍在同组的进程会被组杀带走。确需与 pi 脱离的长任务用 `auto_bg({action:"run", command, timeout:"12h"})`。
- **仅覆盖 `bash` 与 `user_bash`**：`powershell` 等其他 shell 工具不覆盖；若用户/项目改用 `powershell` 工具，本包不生效。codemode 嵌套 `tools.bash()` 走同一 `tool_call`，已由阶段 0 实测与单测覆盖。
- **覆写 `bash` 与其他覆写扩展互斥**：宿主对同名扩展工具采用「先注册者生效」且无 unregister。本包只在 `session_start` 用 `pi.getAllTools()` 预检/后验并报 `bash-idle-conflict`；如果另一个扩展在本包之后（或稍后的事件里）注册 `bash`，或宿主未来改变注册优先级导致来源变化，本包无法阻止，只能诚实报未生效（已有冲突时不会覆盖他人工具）。冲突时 idle 不生效，但阶段 1 的 `tool_call` timeout 仍生效（前提是那个覆写实现尊重 `event.input.timeout`）。
- **热变更限制**：`idle`/`warn` 阈值每次 exec 重新读取，热改 env/配置文件即时生效；但「是否覆写 bash」在首次 `session_start` 且 `idle>0` 时决定。已注册覆写后，运行中把 `idle` 改回 `0`/`OFF` 只是让每次调用不再启看门狗，`bash` 仍是本包覆写版（宿主无 unregister），**需要 `/reload` 或新会话才可能恢复内置 bash**；反过来 `idle=0` 启动的会话之后热改 `idle>0`，要等下一次 `session_start` 才会注册覆写。`shellPath` 与工具定义 cwd 兜底在注册时取一次。
- **多 session**：扩展实例只注册一次 bash 覆写；`resolveIdle` 按每次 exec 的 `cwd` 取配置（`BashTimeoutConfigCache` 单进程只缓存一个 cwd 快照，多 session 不同 cwd 会退化为每次重读，无正确性问题）；idle kill 审计的 `sessionId` 按 cwd 最近一次的 `session_start`/`tool_call` 推断（`operations.exec` 不携带 sessionId），并发多 session 同 cwd 时审计字段可能指向最近会话，不影响终止/提示行为。
- **Windows**：仅 Linux 实测；宿主 Windows 走 `taskkill /F /T`，未实测。
- **超时/idle 检测启发式**：`tool_result` 以 `isError` + 文本 `Command timed out after N seconds` 判定墙钟超时；若命令自己 echo 出同样文案且以错误码退出，可能被误判（只多一条提示/审计，不改结果）。idle kill 用输出标记 `[pi-bash-timeout] idle-kill` 判定，命令自行打印同样标记也可能多一条 idle 提示（不改结果、不额外审计）。
- **codemode 嵌套结果的可见性**：嵌套 `tool_result` 会带提示，但是否呈现给模型取决于 codemode 脚本如何使用嵌套结果；审计与注入本身已覆盖。
- **用户配置/项目配置**：项目配置信任边界是「只能收紧」；不防同 uid 手改用户配置或 env。
- **`user_bash` 的 `shellPath`**：取自 `pi.getSettings().shellPath`（`ExtensionAPI` 已暴露 `getSettings()`，返回合并后的全局+项目设置）；旧宿主没有该 API 或 `getSettings()` 抛错时回落宿主默认 shell（不自行读 `settings.json`、不静默改行为）。
- **普通 `inject`（`timeout` 未设）不追加模型可见回执**，只在同会话首次默认注入时给用户一次 `ctx.ui.notify` info；非法值回落仍给模型一行提示。审计不记每次 inject，仅记 `cap` / `long` / `invalid` / `timeout` / `idle-warn` / `idle-kill` / `idle-conflict`。

## 仍未实现（明确声明）

- 按命令分类的默认阈值表与历史自适应抬限；
- 会话级 inject 汇总审计。

## 文件

```
pi-bash-timeout/
  src/config.ts        # 默认值/env/JSON 两层配置 + 项目只收紧 + issues + BashTimeoutConfigCache
  src/policy.ts        # 纯函数 resolvePolicy + #pi:long 检测 + 提示文案
  src/watchdog.ts      # 阶段 2 纯逻辑 idle 看门狗（可注入时钟）+ operations 包装 + 文案/审计
  src/userbash.ts      # user_bash operations 包装（timeout 兜底 + idle 看门狗 + signal 合并）
  extensions/pi-bash-timeout.ts  # 薄扩展：bash 覆写/冲突检测 + tool_call / tool_result / user_bash / session_*
  test/*.test.mjs      # node:test（假 pi 单测 + 假时钟看门狗 + 真实子进程）
```

## 验证

```bash
npm run test -w pi-bash-timeout-guard
npm run validate -w pi-bash-timeout-guard
npm run typecheck                 # 根 tsconfig 全仓
bash tools/verify.sh
python3 build.py --check
proj-audit --check                # FAIL=0
```

npm 名 `pi-bash-timeout-guard`（`pi-bash-timeout` 已被他人占用并已发布且 content 对拍一致）；已在 `~/.pi/agent/settings.json` 启用（`npm:pi-bash-timeout-guard@latest`）；也可用 `pi -e ./pi-bash-timeout` 本地试用或 `pi install npm:pi-bash-timeout-guard@latest`。

> Pi SDK 隔离验证：直接 `bash` 和 codemode 嵌套 `tools.bash()` 并发运行相同静默命令，显式 timeout 和 long 档正常完成，未指定时限的对照组触发 idle 137。
