# pi-pool-signal

**只看一次模型池状态，不用装 Pi 插件。** 有 `pool-gate` 时直接运行：

```bash
pool-gate signal --json
```

`pool-gate` 0.10.1 会先查配置的网关，失败时读本地快照。退出码 0 不保证数据新鲜，也不代表池健康。核对 `schema`、`ts`（Unix 秒）、`state`、`confidence` 和 `retry`，不要把整份输出贴进会话。`pool-signal` 是同一 CLI 的别名。

需要让模型按需查询、自动识别过期快照，或 CLI 不可用时仍能读取本地契约，再选装本包。它不接管网关调度，不写状态、不发通知，也不自动重试或唤醒。**调用 CLI 可能查询网关**，不是纯离线读取。

## 安装与回退

```bash
pi install npm:pi-pool-signal
```

重载后可通过 `tool_search` 发现 `pool_signal`（`deferred`，命名空间 `pool`）。工具默认执行 `~/bin/pool-signal`，不搜索 `PATH`。若通过 npm 安装的 CLI 不在这里，把 `PI_POOL_SIGNAL_BIN` 设为可信 `pool-gate` 可执行文件的绝对路径，再启动 Pi。

改用 CLI 前，确认没有工作流调用 `pool_signal`，记下包来源、版本和作用域。按原作用域 `pi remove <原来源>`（项目加 `--local`）并重载，不必移除网关。需要回退时按原版本和作用域装回，恢复工具白名单与路径配置。

## 返回什么

```text
pool_signal({ detail?: "summary" | "full", group?: string })
```

- 默认 `summary` 返回简短的 `state`、重试建议、可用量和网关摘要。可在批量派发前或遇到 429、502 时查询，不需要每轮调用。
- `full` 返回 `pool-signal/1` JSON。两种模式的 `details` 都包含信号和 `_meta`。两条取数路径都与 CLI 的 `--json` 对齐，去掉顶层 `keys` 明细；**并非匿名数据**，聚合字段仍可能包含组名或账号标识。
- 通常省略 `group`。参数原样交给 CLI；网关 0.10.1 的 `default` 仍返回全池，其他组名退出 2，不要把结果当作分组额度。
- `healthy`、`flaky`、`rpm_throttled`、`quota_cooldown`、`upstream_blocked` 由网关判断。`unknown` 不代表健康或额度耗尽。`retry.until` 是 Unix 秒；`until_in_s` 是快照生成时的剩余时间，不能直接当作当前倒计时。

## 取数与排障

1. 插件调用 `signal --json`，外层超时 2.5 s，给网关 CLI 自己的 1.5 s HTTP 超时和文件回退留出时间。`_meta.source=cli` 只说明 CLI 返回了数据，不表示实时联网成功。
2. CLI 缺失、超时或输出无效且未指定组时，插件尝试直接读契约文件（`source=file`）。路径优先级：`PI_POOL_SIGNAL_FILE` → `$POOL_SIGNAL_STATE_DIR/signal.json` → `~/.local/state/pool-signal/signal.json`。CLI 退出 2 或指定组时，插件不再自行读文件。
3. 两条路径都检查结构和时间戳。超过 60 s、超前超过 5 s 或疑似毫秒值时，返回 `unknown/degraded`，在 `_meta` 保留 `original_state`；不拿另一份快照覆盖已判过期的读数。取数失败也返回未知，可检查 `_meta.source` 和 `_meta.error`。
