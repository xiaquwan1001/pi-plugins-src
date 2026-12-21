# pi-bash-timeout

给 pi 的 `bash` 调用加**硬超时保底**：模型不传 `timeout` 或传坏值时注入默认上限，显式传得过大时压到硬上限；同时覆盖 codemode 内嵌 `tools.bash()`（阶段 0 实测走同一个 `tool_call`）和用户 `!`/`!!` 命令（`user_bash` operations 补 timeout 兜底）。

> **当前是阶段 1（主防线）**：只做纯策略 + 薄扩展，**不覆写 `bash` 工具、不做 idle 看门狗、不检查 bash 覆写冲突**。阶段 2（`operations` 层无输出看门狗 + 启动冲突检测）见下方「阶段 2 未实现」。

## 行为（真源）

| 输入 | 动作 | 生效 timeout | `tool_result` 追加提示 | 审计 |
|---|---|---:|---|---|
| `timeout` 未设 | `inject` | `defaultSec`（默认 1800） | 是（说明已注入及放宽方式） | 不落（避免每次 inject 刷日志） |
| `timeout` 为 `0` / `-1` / `NaN` / `null` / 不可 coerce 的非数字（真机 `"300"` 会被宿主 coerce，见下方补充） | `inject`（坏值必红，绝不变成无上限） | `defaultSec` | 是（说明非法值已忽略） | `bash-timeout-invalid`（`source:"input"`） |
| 显式正整数且 ≤ `maxSec` | `keep`（**不改不提示**） | 原值 | 否 | 不落 |
| 显式正整数且 > `maxSec` | `cap` | `maxSec`（默认 21600） | 是（说明已压到上限） | `bash-timeout-cap` |
| `#pi:long`（仅命令首个非空白 token）或 env `PI_BASH_LONG=1` 且无显式 timeout | `long` | `longSec`（默认 14400） | 是 | `bash-timeout-long` |
| `#pi:long` / `PI_BASH_LONG=1` **且** 显式 timeout | 显式优先（≤max keep / >max cap） | 显式值（上限 `maxSec`） | 按 keep/cap | 按 keep/cap |
| `PI_BASH_TIMEOUT_OFF=1` 且无显式 timeout | `keep`（显式豁免） | 不注入（`undefined`；非法 timeout 键会被删除以免宿主报错） | 仅非法值场景提示 | 非法值仍记 `bash-timeout-invalid` |
| 任一 bash 结果出现 `Command timed out after N seconds`（`isError`） | 结果后置提示 | — | 是（恢复路径：不要盲目重跑 / `#pi:long` / `auto_bg`） | `bash-timeout-timeout`，并 `ctx.ui.notify` warning |

补充：

- **`PI_BASH_TIMEOUT_OFF=1` 语义**：**显式关闭默认注入**——未设 timeout 时不注入（无上限，`effectiveTimeoutSec:undefined`）；显式 timeout 仍受 `maxSec` 上限约束，`#pi:long` / `PI_BASH_LONG=1` 仍给 `longSec` 档（它只豁免默认档保底，不是全局关上限）。布尔真值认 `1/true/yes/on`。
- **`#pi:long` 只在命令位置算**：主判据是命令首个非空白 token 的 `^` 锚点（通常写成单独一行 `#pi:long`，下一行再写命令；同一行写会被 shell 当注释把整行注释掉），已排除 `echo "#pi:long"`、`echo hi #pi:long`、`cat <<EOF\n#pi:long\nEOF` 等负例；再复用 `pi-bash-guard#maskQuoted` 抹掉引号/heredoc 正文作双保险（单测钉住负例不豁免，不声称单独证明遮罩判别力）。
- **宿主参数校验先于 hook**：宿主 `bash` schema 带 `coerce`，真机链路里 `{"timeout":"300"}` 会先被校验 coerce 成 `300`（到 hook 时是合法数字，走 `keep`，不会走策略的字符串非法分支）；不可 coerce 的字符串（如 `"abc"`）在 hook 前就被宿主 `Validation failed for tool "bash"` 拒绝，根本不会执行；`null` 会被丢弃（hook 看到 `undefined` ⇒ 注入默认 1800）。`src/policy.ts` 单测直接调 `resolvePolicy`，把 `"300"` 当非法字符串只是绕过宿主 schema 时的防御性兜底口径，**与真机链路不同**。
- **`tool_result` 只动匹配的 bash 结果**：按 `sessionId + toolCallId` 找 pending（并行、乱序、codemode 嵌套 `<parentId>/<n>` 都不串号）；只追加一个 `{type:"text"}` 块到 `content`，原 `content` / `details` / `structuredContent` 原样保留；不相关或非 bash 结果原样返回 `undefined`。超时判定看 `isError` 且文本含 `Command timed out after N seconds`。
- **`user_bash` 包装**：扩展给 `user_bash` 返回包了 `createLocalBashOperations({ shellPath })` 的 `operations`（`shellPath` 取自 `pi.getSettings().shellPath`，即宿主合并后的全局+项目设置并做 `~` 展开；宿主 `executeBashWithOperations` 调 exec 时**不传 timeout**，阶段 0 实测）。包装层按同一 policy 把 `effectiveTimeoutSec` 作为 `timeout` 传给原生 exec（原生 `setTimeout` → `killProcessTree` 杀进程组），并把外层 `signal` 合并进自己的 `AbortController`。原生抛 `timeout:<N>` 时转成正常结果 `{exitCode:124}` 并把说明写入输出流；外层 abort 仍原样抛 `aborted`（不算超时、不吞成 124）。超时只终止该命令，不打断当前 turn（**不调用 `ctx.abort()`**，阶段 0 实证它 abort 整轮）。
- **配置非法**：启动（`session_start`）或首次调用时发现 issue ⇒ `ctx.ui.notify(..., "warning")` + 审计 `bash-timeout-invalid`（`source:"config"`），同一组 issue 签名只报一次，不刷屏。
- 审计统一走 `pi-auto-core#audit`（`<agentDir>/state/auto/audit.log`，`PI_AUTO_AGENT_STATE` 可覆盖根）；事件字段带 `via`（`tool_call` / `user_bash`）、`sessionId`、`cwd`、`toolCallId`，命令只记前 120 字符。

## 默认值与配置

### 环境变量（最高优先，可放宽）

| 变量 | 默认 | 说明 |
|---|---:|---|
| `PI_BASH_TIMEOUT_DEFAULT_SEC` | `1800`（30min） | 未设/坏 timeout 时注入的默认硬上限 |
| `PI_BASH_TIMEOUT_MAX_SEC` | `21600`（6h） | 任何显式 timeout 的硬上限（也约束 default/long 档） |
| `PI_BASH_TIMEOUT_LONG_SEC` | `14400`（4h） | `#pi:long` / `PI_BASH_LONG=1` 档 |
| `PI_BASH_TIMEOUT_OFF` | 未设（false） | 显式关闭默认注入（未设 timeout 即无上限）；显式仍受 max 上限、`#pi:long` 仍 long；语义见上 |
| `PI_BASH_LONG` | 未设 | `1`（或 true/yes/on）生效为 long 档 |

合法值必须为有限正数且 ≤ 宿主硬上限 `2147483.647` 秒；非法/≤0/NaN/非数字回落上一层值并产出 issue。空白字符串按未设处理。

### JSON 文件（可选）

- 用户配置：`<agentDir>/bash-timeout.json`（默认 `~/.pi/agent/bash-timeout.json`，尊重 `PI_CODING_AGENT_DIR`）
- 项目配置：`<cwd>/.pi/bash-timeout.json`

```json
{
  "defaultSec": 1800,
  "maxSec": 21600,
  "longSec": 14400,
  "off": false
}
```

- 优先级：内置默认 < 用户文件 < 项目文件 < 环境变量。
- **项目配置只能收紧不能放宽**：`defaultSec`/`maxSec`/`longSec` 大于当前值，或 `off: true`（当前为 false）⇒ 该键被拒并产出 issue（`source:"project"`，文案含「只能收紧不能放宽」）。用户 `off:true` 时项目写 `off:false` 是收紧，允许。
- 文件读取失败（路径是目录/无权限）/ JSON 解析失败 / 非对象 / 字段类型错误 ⇒ 忽略该来源并按上一层回落 + issue（不抛、不影响会话）；`session_start`/`tool_call` 不再因坏配置报错。
- 关系约束：`defaultSec` 或 `longSec` 超过 `maxSec` 时压到 `maxSec` 并产出 `source:"relation"` issue。
- 配置缓存按「文件 mtime + 相关 env」即时失效（编辑配置无需 `/reload`），每次调用最多两次 stat。

## 阶段 0 实测依据与 blind spot 结论

阶段 0（真 pi 1.10.0，隔离临时 agentDir）实测：

1. `pi.on("tool_call")` 对 `bash` 触发且 `event.input` 可变；注入 `timeout: 2` 跑 `sleep` 在 2s 内以 `Command timed out after 2 seconds` 结束，`pgrep` 无残留（原生 `killProcessTree` 杀整个进程组）。
2. **codemode 不是盲区**：脚本里 `tools.bash({ command })` 会触发嵌套 `tool_call`（`toolCallId="call_.../2"`, `parentToolCallId="call_..."`），注入的 `timeout` 被宿主执行。本包用 `sessionId + toolCallId` 索引因此自动覆盖嵌套调用。
3. `ctx.abort()`（工具超时回调里调用）会 abort 整个 agent turn ⇒ **阶段 1 不使用 `ctx.abort()`**；`user_bash` 超时走原生 timeout（内部 `killProcessTree`），只终止该命令。
4. `user_bash` 的 `executeBashWithOperations` 调 `operations.exec(command, cwd, { onData, signal })` 时**没有 timeout 参数**；因此用户 `!`/`!!` 必须由本包包装 `createLocalBashOperations()` 补 `timeout`（已实现并单测 + 真实子进程测试）。
5. 宿主 `bash` 无默认 timeout（`timeout` 是 optional，无 timeout 即不设计时器）；可注入 `event.input.timeout` 且不重新校验。

## 限制与盲区

- **不覆写 `bash`**：阶段 1 只改 `event.input.timeout` 值；若别的扩展覆写了 bash 且忽略 `event.input.timeout`，本包无法强制。阶段 2 再做覆写冲突检测。
- **不做 idle（无输出）看门狗**：静默 `sleep` 只能等墙钟 `timeout`；`PI_BASH_IDLE_TIMEOUT_SEC` 等静默阈值**未实现**（阶段 2）。
- **进程组边界**：`setsid` / 双重 fork 脱离进程组的后代杀不到（原生同一边界）；`&` 后台但仍在同组的进程会被组杀带走。确需与 pi 脱离的长任务用 `auto_bg({action:"run", command, timeout:"12h"})`。
- **Windows**：阶段 0 仅 Linux 实测；宿主 Windows 走 `taskkill /F /T`，未实测。
- **超时检测启发式**：`tool_result` 以 `isError` + 文本 `Command timed out after N seconds` 判定超时；若命令自己 echo 出同样文案且以错误码退出，可能被误判（只多一条提示/审计，不改结果）。
- **codemode 嵌套结果的可见性**：嵌套 `tool_result` 会带提示，但是否呈现给模型取决于 codemode 脚本如何使用嵌套结果；审计与注入本身已覆盖。
- **用户配置/项目配置**：项目配置信任边界是「只能收紧」；不防同 uid 手改用户配置或 env。
- **`user_bash` 的 `shellPath`**：取自 `pi.getSettings().shellPath`（1.8.0 `ExtensionAPI` 已暴露 `getSettings()`，返回合并后的全局+项目设置）；旧宿主没有该 API 或 `getSettings()` 抛错时回落宿主默认 shell（不自行读 `settings.json`、不静默改行为）。自定义 `shellPath` 现已不再被 `user_bash` 丢弃。
- **`inject` 每次也会在结果追加一行提示**（阶段 1 契约要求）；审计不记每次 inject，仅记 `cap` / `long` / `invalid` / `timeout`。

## 阶段 2 未实现（本包明确声明）

- `operations` 层无输出静默看门狗（`PI_BASH_IDLE_TIMEOUT_SEC` / 先警告再停）与覆写 `createBashTool` 的 `operations`；
- 启动时检测「另一扩展已覆写 bash」冲突并报警 / `setStatus`；
- 分类默认表与历史自适应抬限；
- 会话级 inject 汇总审计。

## 文件

```
pi-bash-timeout/
  src/config.ts        # 默认值/env/JSON 两层配置 + 项目只收紧 + issues + ConfigCache
  src/policy.ts        # 纯函数 resolvePolicy + #pi:long 检测 + 提示文案
  src/userbash.ts      # user_bash operations 包装（timeout 兜底 + signal 合并 + 124 转换）
  extensions/pi-bash-timeout.ts  # 薄扩展：tool_call / tool_result / user_bash / session_*
  test/*.test.mjs      # node:test（40 用例，无宿主 import 的假 pi 测试 + 真实子进程）
```

## 验证

```bash
npm run test -w pi-bash-timeout   # 40 tests, 0 fail
npm run typecheck                 # 根 tsconfig 全仓
bash tools/verify.sh              # pass=6 fail=0
python3 build.py --check
proj-audit --check                # FAIL=0
```

当前未发布 npm（registry 记 `npm:pi-bash-timeout（未发布）`），也未写入 `~/.pi/agent/settings.json`；试用可用 `pi -e ./pi-bash-timeout`。
