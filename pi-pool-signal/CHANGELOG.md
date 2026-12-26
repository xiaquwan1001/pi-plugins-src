# Changelog

## 0.2.0

- 泛化命名：工具 `pool_signal`、namespace `pool`、契约 `pool-signal/1`。
- 环境变量 `PI_POOL_SIGNAL_BIN` / `PI_POOL_SIGNAL_FILE`；默认 CLI `~/bin/pool-signal`，兜底文件 `~/.local/state/pool-signal/signal.json`。
- 文档与 npm 元数据移除专有名称；逻辑与测试口径不变（fail-open unknown、60s 过期降级、summary ≤6 行）。

## 0.1.0

- 首发：deferred 只读池信号工具（readOnly annotations）。
- 取数：exec CLI `signal --json` 为主（1.5 s 超时），失败兜底契约文件；exit 2 / 坏 JSON / 过期（>60 s）→ 本地 unknown/degraded，不编造、不抛。
- 渲染：默认 ≤6 行固定 k=v 摘要 + `summary:` 行；`detail:"full"` 返回完整 JSON；`details` 落完整 JSON + `_meta`。
