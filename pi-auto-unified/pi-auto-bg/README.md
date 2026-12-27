# pi-auto-bg

**`pi-auto` 拆出的后台长命令（独立 L2 插件包）**：注册 `auto_bg` 工具 —— 跑一条长命令（跑批/编译/长测试），
命令**真的结束**（rc 落盘）时带 rc 与日志路径指针叫醒排它的会话；支持超时保底杀进程组。

状态根 `<agentDir>/state/auto/bg/**`（`bg/<pid>.json` 索引 + `bg/<id>/out.log|rc`，本包是唯一写方；
`PI_AUTO_AGENT_STATE` 可覆盖根）。共享运行时来自 `pi-auto-core`；消息注入走 `pi-session-inject`。

## 安装

```bash
pi install npm:pi-auto-bg
```

`pi-auto-core` / `pi-plugin-kit` / `pi-session-inject` 作为依赖自动安装。可独立使用；若同时装了
`pi-auto`，`auto_switch off/on` 会通过 `pi-auto-core` 的进程内 waiting port 撤掉/重装轮询。

`session_start` 的等待件对齐：同装 `pi-auto` 时由它作为单一 owner 经 `pi-auto-core#reconcileWaitingUnits` 编排，
本包只更新 local fallback 后直接返回；独立运行时本包也调用同一个 `reconcileWaitingUnits`（收养 / 清孤儿 / 刷新，
并因此也写 `wait-adopted` 汇总审计；同装 `pi-auto-timer` 且无 owner 时同一 `session_start` event 对象经共享槽去重只编排一次）。

## 用法

| 入口 | 作用 |
|---|---|
| `auto_bg({action:"run", command:"…", timeout?:"12h", shared?:false})` | 起一条与 pi 脱离的命令（`bash -c`），立即返回；结束/超时时唤醒本会话 |
| `auto_bg({action:"list"})` | 看本会话后台命令（含 running 读数与剩余超时时间） |
| `auto_bg({action:"tail", id:"bg-…"})` | 看该命令日志尾 4000 字符 |
| `auto_bg({action:"cancel", id:"bg-…"\|"all"})` | 向进程组发 SIGTERM 并从索引移除 |

唤醒正文只给 rc、短命令摘要与 `日志：<path>`（+ `auto_bg tail` 提示），**不内联日志尾**，保持消息短小；
需要尾部时用 `auto_bg({action:"tail", id})` 或直接读 `out.log`。超时/丢失/完成三种唤醒同口径。

条目自带归属（`sessionId` + `origin`）：默认 `origin:"session"`；`shared:true` 才跨会话。别的会话的命令照样轮询/超时保底，
但终态只写 `settledAt` 结单留档（审计 `bg-done-foreign` / `bg-lost foreign:true`），不叫醒本会话。

## 环境变量

| 变量 | 默认 | 含义 |
|---|---|---|
| `PI_AUTO_AGENT_STATE` | `<agentDir>/state/auto` | 状态根（`bg/` 与 `audit.log` 在此根下） |
| `PI_AUTO_BG_POLL_MS` | `5000` | 轮询间隔（毫秒）；只在有未结单任务且本会话收件时挂 unref 句柄 |
| `PI_AUTO_BG_TIMEOUT_MS` | `21600000`（6h） | 超时保底默认值；非法/≤0 回落默认（保底不能关掉） |
| `PI_AUTO_WAKE_MS` | `50` | 唤醒合并窗口（毫秒，`0` = 立即投递） |
| `PI_AUTO_STARTUP_WAKE_MS` | `1000` | `session_start` 里 `prune()` 的启动收货/尸检 wake 延后（毫秒，`0` = 立即）；避免抢用户 kickoff |

## 限制

- 唤醒只来自「命令结束/超时」的 5s 级轮询；会话进程被 kill 会丢唤醒（命令照跑，`out.log`/`rc` 留在状态根）。
- 超时保底杀进程组前按 `/proc/<pid>/stat` starttime 核对身份；缺 `procStart` 的旧条目只能按 pid 尽力。
- 不做 loop、不拉起会话；进程与 pi 脱离但不做托管守护。
- 同一 pid 只有本包一个写方（`bg/<pid>.json`）；`bg/<id>/` 现场目录保留 1 天后按年龄回收。

## 排障

- **命令结束没叫醒**：看 `<agentDir>/state/auto/audit.log` 的 `bg-start` / `bg-done` / `bg-done-foreign` / `bg-lost` /
  `bg-timeout`；确认开关仍为 `on`。
- **残留 running**：宿主退出/命令被杀时 rc 文件不会落盘；`session_start` 会清死条目（`bg-lost` + `bg-prune`）。
- **目录回收**：死会话索引回收落 `bg-index-pruned`；超过 1 天且无人认领的 `bg/<id>/` 按年龄清掉。
