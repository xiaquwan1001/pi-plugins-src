# pi-auto-timer

**`pi-auto` 拆出的会话内计时器（独立 L2 插件包）**：注册 `auto_timer` 工具与 `/timer` 命令；
到点叫醒排它的那个会话。**不做 loop**；跨天请用 systemd timer + `mailbox-send`。

状态根 `<agentDir>/state/auto/timers/**`（`timers/<pid>.json`，本包是唯一写方；`PI_AUTO_AGENT_STATE` 可覆盖根）。
共享运行时（状态根/唤醒合并/会话归属/共享槽）来自 `pi-auto-core`；消息注入走 `pi-session-inject`。

## 安装

```bash
pi install npm:pi-auto-timer
```

`pi-auto-core` / `pi-plugin-kit` / `pi-session-inject` 作为依赖自动安装。可独立使用；若同时装了
`pi-auto`，`auto_switch off/on` 会通过 `pi-auto-core` 的进程内 waiting port 清场/重新武装本包的计时器。

`session_start` 的等待件对齐：同装 `pi-auto` 时由它作为单一 owner 经 `pi-auto-core#reconcileWaitingUnits` 编排，
本包只更新 local fallback 后直接返回；独立运行时本包也调用同一个 `reconcileWaitingUnits`（收养 / 清死件 / 对齐，
并因此也写 `wait-adopted` 汇总审计；同装 `pi-auto-bg` 且无 owner 时同一 `session_start` event 对象经共享槽去重只编排一次）。

## 用法

| 入口 | 作用 |
|---|---|
| `auto_timer({action:"set", after:"25m", note:"接着看什么", stack?:false, shared?:false})` | 排一个到点唤醒（相对时长：`25m`/`90s`/`2h`/`150min`，最长 7 天）；同 cwd 默认只留一个，`stack:true` 才并存 |
| `auto_timer({action:"list"})` | 看本会话计时器；另列一行休眠条目（其他会话的） |
| `auto_timer({action:"cancel", id:"all"\|"tm-…"})` | 取消指定/全部计时器 |
| `/timer 25m 备注`、`/timer list`、`/timer cancel <id\|all>` | TUI 入口；`/timer` 排的是 `origin:"shared"`（用户显式意图跨会话保留） |

条目自带归属（`sessionId` + `origin`）：`auto_timer` 默认 `origin:"session"`（换会话即休眠，不删、不 arm）；
`shared:true` / `/timer` 是显式跨会话的 `"shared"`。`/new` 无血缘休眠、`fork` / 交棒收养、
`reload`/`resume` 按 sessionId 继承；v1 老条目（无 `sessionId`）读完即退休并从盘上移除。

## 环境变量

| 变量 | 默认 | 含义 |
|---|---|---|
| `PI_AUTO_AGENT_STATE` | `<agentDir>/state/auto` | 状态根（`timers/<pid>.json` 与 `audit.log` 在此根下） |
| `PI_AUTO_WAKE_MS` | `50` | 唤醒合并窗口（毫秒，`0` = 立即投递） |

## 限制

- 只吃相对时长（`parseAfter`）；绝对时点/跨天用 systemd timer + `mailbox-send`。
- 计时器跟进程走：进程死了就不再有唤醒；最长 7 天。
- 不做 loop、不拉起会话、不做跨进程投递（跨进程投递归 `pi-mailbox`）。
- 同一 pid 只有本包一个写方（`timers/<pid>.json`）；别的包不得直接写这个根。

## 排障

- **到点没叫醒**：看 `<agentDir>/state/auto/audit.log` 的 `timer-fired` / `timer-set` / `timer-dormant`；
  确认 `auto_switch` 开关仍为 `on`（off 的会话即使有 `shared` 条目也不 arm）。
- **坏件**：解析失败会把 `<pid>.json` 挪成 `<pid>.json.bad` 并落 `timers-corrupt` 审计（不静默吞）。
- **重启后孤儿**：`session_start` 会清掉死 pid 的 `timers/<pid>.json` 与 `.bad`（审计 `timer-prune` / `timers-bad-pruned`）。
