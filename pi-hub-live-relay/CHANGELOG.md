# CHANGELOG

## 0.1.0 — 2026-12-24（首发）

- 新增薄扩展包 `pi-hub-live-relay`：桌面 TUI 会话通过本机 Unix socket JSONL 向 pi-hub attach relay ingress 转发冻结事件子集。
- 协议面 `src/protocol.mjs`：hello/ready/event/ping/ack/error 帧、`MAX_FRAME_BYTES=65536`、`replayWindow=0`、错误码域与 `validateRelayFrame`/`validateRelayEvent` 本地 schema/序列化校验（正控 + 负控）。
- 发现面 `src/discovery.mjs`：`PI_HUB_RELAY_SOCKET` > `listen.json.relay.socket` > XDG/`/tmp` 默认；token 显式 `relay.tokenFile` > `relay-token` > `token` 回退，重连重读（轮换不重启 TUI）；目录 0700/socket 0600/token 0600/同 uid/拒符号链接。
- 索引面 `src/relay-events.mjs`：严格同 `normalizeEvent` 的 `(turnIndex,messageIndex,blockIndex)` 计数、tool 块反查、`index===blockIndex`、`turn_end` 无索引；过滤 `assistant_message`/`user_message` 与未知/坏字段；`createIndexTracker({turnIndex,messageIndex})` 支持初值，扩展在 `session_start` 用 `countersFromEntries` 按历史活动路径条目种入（同 hub `countersFromMessages`/`advanceCounters` 口径：user⇒turnIndex+1、assistant⇒messageIndex+1，忽略 toolResult/非消息条目）。
- 客户端 `src/relay-client.mjs`：每连接 `relaySeq` 从 0、重连 `epoch+1`、心跳 ping/ack 与 60s 读超时、背压/写失败直接断连不缓存、异步退避 1s→2s→5s（ready 重置、无本地队列）；发送前用 `frameByteLength` 做 64KiB 自检（超大 `tool_start.args` 本地截断/降级保留形状，其余放不下则本地丢弃该帧，绝不发超限行、不断连）。
- 扩展入口 `extensions/pi-hub-live-relay.ts`：仅 TUI 且非 `PI_HUB=1` 启用，不注册 tool/command，fail-open。
- 测试 28 例（真实 Unix socket fake hub 集成 + 调度注入 + 阴性控制，含 resume 种子口径正/阴控与发送前 64KiB 自检）；contract-check 增加 C36 本地协议 schema/序列化对拍与 C37 hub fixture 条件对拍（fixture 目录不存在=不注册不计 SKIP；存在则空夹具 SKIP / 坏 FAIL / 好 PASS）。
