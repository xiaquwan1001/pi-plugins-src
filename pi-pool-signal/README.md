# pi-pool-signal

**只读的 ustc-pool 网关信号插件（独立 L2 包）**：注册一个 `deferred` 工具 `ustc_pool_signal`，
把 litellm 侧的额度冷却 / 短时限流 / 上游阻塞 / 偶发波动 / 未知状态做成 agent 可机判的一次调用。

- **只读、零副作用**：不写盘、不发网络、不自动唤醒、不重算阈值。
- **真源在 litellm 侧**：`ustc-pool signal --json`（schema `ustc-pool-signal/1`）；本包只消费契约。
- **fail-open**：CLI 失败/超时/坏 JSON → 读契约发布文件 `~/litellm/state/pool-signal.json`；
  两者都不可用 → 返回本地 `state=unknown confidence=degraded`，**不编造** quota/rpm、不抛错。

## 安装

```bash
pi install npm:pi-pool-signal
```

依赖 `pi-plugin-kit`。工具默认 `exposure:"deferred"`：不占常驻工具面，`tool_search` 可发现、
`codemode` 可直接调 `tools.ustc_pool_signal(...)` / namespace `ustc_pool`。

## 用法

```text
ustc_pool_signal({ detail?: "summary"|"full", group?: "ustc-dsf" })
```

- `detail:"summary"`（默认）：≤6 行固定 `k=v` 结论 + litellm 的 `summary:` 一行，适合直接进上下文：

```text
state=rpm_throttled severity=warn confidence=authoritative
retry.meaningful=true retry.after_s=12 retry.until=null retry.until_in_s=null retry.reason=rpm
quota.binding=none pool_pct=[3h:9.4,12h:43,24h:56.1] exhausted_keys=0 rpm.available_keys=6 rpm.saturated=true degraded_groups=[] inflight=4
summary: per-key rate limit: every key is at the 20 req/60s ceiling
```

- `detail:"full"`：完整 `ustc-pool-signal/1` JSON。
- `group`：只收窄 `signal.upstream.groups` 视图（池级 quota/rpm 不变）；未知 group 时 CLI exit 2 → 工具返回 unknown/degraded。

典型形态（agent 侧）：大批量派发前或遇到 `429` / `502` / `out of budget` 后调一次；按 `state` + `retry` 决定
「退避重试 / 等 `retry.until` / 换组 / 停派发」。不要每轮无脑调；需要等待时用 `retry.until_in_s` 喂 `auto_timer`。

## state 与 retry（litellm 判，本包只展示）

- `healthy` / `flaky` / `rpm_throttled` / `quota_cooldown` / `upstream_blocked` / `unknown`
- `retry: { meaningful, after_s, until, until_in_s?, reason }`；`until` 为 epoch 秒。

## 取数通道与降级

1. 主：`execFile($HOME/bin/ustc-pool, ["signal","--json", ...])`（`PI_USTC_POOL_BIN` 可覆盖，超时 1.5 s，不经 shell）。
2. 兜底：读 `$HOME/litellm/state/pool-signal.json`（`USTC_POOL_SIGNAL_FILE` 可覆盖）；仅当 CLI 失败且未指定 `group`。
3. CLI exit 2（参数/未知 group）：直接返回 unknown/degraded（不回退成池级答案）。
4. 契约 `ts` 超过 60 s（`MAX_AGE_S`）：判 `state=unknown`、`confidence=degraded`，保留 `meta.original_state` / `age_s`。

## 环境变量

| 变量 | 默认 | 含义 |
|---|---|---|
| `PI_USTC_POOL_BIN` | `$HOME/bin/ustc-pool` | CLI 路径（测试夹具可注入假脚本） |
| `USTC_POOL_SIGNAL_FILE` | `$HOME/litellm/state/pool-signal.json` | 契约发布文件路径（CLI 失败时兜底） |

## 限制

- 只消费 litellm 契约；**不读** `~/litellm` 内部 `state/*` / `logs/key-sched.jsonl`。
- 不做事件推送/自动唤醒；工具无 `session_start` 钩子、不注册命令、不改活跃工具面。
- `details` 含完整 JSON + `_meta`（仅落 session.jsonl）；模型只读 `content[].text`。

## 排障

- 返回 `state=unknown ... source=none error=...`：先跑 `~/bin/ustc-pool signal --json` 看 CLI 是否就绪/返回合法 JSON；
  再看契约文件是否存在且未过期。
- `source=file`：CLI 不可用（缺失/超时/非零），已回退契约文件；`error` 字段带原因。
- `group` 查询返回 `cli usage error (exit 2)`：litellm 侧不认识该 group 名（或尚未实现 `--group`）。
