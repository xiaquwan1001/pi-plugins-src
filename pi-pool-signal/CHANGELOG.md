# Changelog

## 0.1.0

- 首发（内部实现）：`ustc_pool_signal` deferred 只读工具（namespace `ustc_pool`，readOnly annotations）。
- 取数：`execFile ustc-pool signal --json` 为主（1.5 s 超时），失败兜底契约文件 `state/pool-signal.json`；exit 2 / 坏 JSON / 过期（>60 s）→ 本地 unknown/degraded，不编造、不抛。
- 渲染：默认 ≤6 行固定 k=v 摘要 + `summary:` 行；`detail:"full"` 返回完整 `ustc-pool-signal/1` JSON；`details` 落完整 JSON + `_meta`。
- 无副作用：不写盘、不发网络、不自动唤醒、不读 litellm 内部 state 格式。
- 用例 11（`node --test`：路径解析/校验/六态渲染/CLI 成功与 group/兜底/超时/坏文件/过期/exit2/扩展注册面）。
