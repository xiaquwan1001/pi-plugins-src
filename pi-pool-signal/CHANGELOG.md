# Changelog

## 未发布

- 常规查询推荐 `pool-gate signal --json`。插件给 CLI 的 1.5 s HTTP 超时和内置回退留出余量（外层 2.5 s），按返回时刻校验读数。
- 文件兜底跟随 `POOL_SIGNAL_STATE_DIR`，仍以 `PI_POOL_SIGNAL_FILE` 为先。两条路径的 `full` 与 `details` 均不再包含顶层 `keys` 明细。`group` 由网关解释，不保证筛选。

## 0.2.2 — 2026-12-29（毫秒/未来 ts 判 unknown stale）

- 新增 `FUTURE_TOLERANCE_S=5` / `TS_MS_THRESHOLD=1e11`：`ts` 超过 1e11 视为毫秒单位（`ts-unit`），`age < -5s` 视为未来时间（`future-ts`），均降级为 unknown/degraded 并保留 `original_state`，不再因负 age 被静默当作新鲜；负 `age_s` 不再被归零（`payloadAgeSeconds` 同）。用例 11 → 14。

## 0.2.1 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.2.0

- 泛化命名：工具 `pool_signal`、namespace `pool`、契约 `pool-signal/1`。
- 环境变量 `PI_POOL_SIGNAL_BIN` / `PI_POOL_SIGNAL_FILE`；默认 CLI `~/bin/pool-signal`，兜底文件 `~/.local/state/pool-signal/signal.json`。
- 文档与 npm 元数据移除专有名称；逻辑与测试口径不变（fail-open unknown、60s 过期降级、summary ≤6 行）。

## 0.1.0

- 首发：deferred 只读池信号工具（readOnly annotations）。
- 取数：exec CLI `signal --json` 为主（1.5 s 超时），失败兜底契约文件；exit 2 / 坏 JSON / 过期（>60 s）→ 本地 unknown/degraded，不编造、不抛。
- 渲染：默认 ≤6 行固定 k=v 摘要 + `summary:` 行；`detail:"full"` 返回完整 JSON；`details` 落完整 JSON + `_meta`。
