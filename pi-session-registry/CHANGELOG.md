# CHANGELOG

## 0.2.5 — 2026-12-30（重复能力下沉：isDescendantProcess 改用 pi-plugin-kit procPpid）

- `src/registry.mjs#isDescendantProcess` 的单步 `/proc/<pid>/stat` 解析改为 `pi-plugin-kit#procPpid`（唯一实现）；
  保留 `depth` 上限（默认 16）、自环短路与 `ppid === 1`（init）短路，业务判据不动。
- 依赖下限 `pi-plugin-kit >=0.6.7` → `>=0.6.22`。`REGISTRY_API_VERSION` 与导出面不变；用例 26 未变。

## 0.2.4 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.2.3 — 2026-12-27（名册契约抽到 pi-presence-contract）

- 纯名册契约（`registryRoot` / `presenceDir` / `PRESENCE_REQUIRED` / `PRESENCE_CONTRACT_VERSION` / 心跳与 GC 常量 / `pidAlive` / `readProcStart` / `readPresence` / `listPresence` / `listLivePresence` / `resolveLabels` / `writePresenceFile` / `collectPresenceGarbage`）改由零依赖 `pi-presence-contract` 唯一实现；本包 `pi-session-registry/lib` 原样转出，保持既有导入路径与行为。
- 本包只保留 pi 会话语义的 peer 判据（`canonPath` / `peersInCwd` / `isSubagentRunSessionFile` / `isDescendantProcess` / `peerSessionPresence` / `pickReusablePeer`）与 writer 扩展。
- 新增依赖 `pi-presence-contract`（caret 范围）；行为不变；用例 26 未变。

## 0.2.2 — 2026-12-24（writer 日志落本包 state 根）

- writer 扩展日志改落本包自己的 `<agentDir>/state/session-registry/logs/`（不再写 pi-mailbox 的 `<root>/logs`）；README 同步。

## 0.2.1 — 2026-12-24（改为纯内部库：不再自带 pi.extensions）

- 移除 `pi.extensions` 与 `exports["."]`（原指向 writer 扩展），新增 `exports["./extension"]` 供 `pi-mailbox` 的薄入口加载；本包不再被单独配置/自动加载，避免双载。
- 描述/README 更新为：writer 入口由 `pi-mailbox` 提供；库出口 `pi-session-registry/lib` 不变。
## 0.2.0 — 2026-12-24（删除旧名册根 env 别名；迁移已完成）

- 删除旧 env 别名 `PI_AUTO_MAILBOX_DIR` / `PI_WECHAT_MAILBOX`：`registryRoot()` 只认 `PI_MAILBOX_DIR` > `~/.pi/agent/mailbox`；README/类型注释/用例同步移除。未设 `PI_MAILBOX_DIR` 的机器不受影响。用例 26 未变。

## 0.1.9 — 2026-12-21（日志轮转阈值走 pi-plugin-kit）

- `extensions/pi-session-registry.ts` 本地 `LOG_MAX_BYTES = 2*1024*1024` 改调 `pi-plugin-kit#DEFAULT_LOG_MAX_BYTES`（同值 2 MiB）；无行为变化；用例 26 未变。

## 0.1.8 — 2026-12-20（版本漂移修复：补发已合并的 registry 改动）

- 补发内容：`src/registry.mjs` 等 592e83c 已合并改动随本版进入 npm tarball；无新增行为变化。

## 0.1.7 — 2026-12-19（轮询开关 + stale ctx 判据复用 pi-session-inject）

- writer 扩展新增轮询关闭开关：`PI_SESSION_REGISTRY_OFF=off/0/false/no` 或统一静默键 `PI_RUNTIME_QUIET=1/on/true/yes` 时不装 15s 心跳/GC 定时器（事件写名册与启动自愈仍在）；默认不变。
- stale ctx 判据改用 `pi-session-inject#isStaleContextError`（删本地正则副本；`dependencies.pi-session-inject` 保持 `^0.1.1`）；无行为变化；用例 26 未变。


## 0.1.6 — 2026-12-19（注释与 README 引用清理）

- 清理 `src/registry.mjs` 注释与 README 旧引用；无代码/行为变化；用例 26 未变。

## 0.1.5 — 2026-12-19（新增 pickReusablePeer：可复用会话判据唯一实现）

- 新增导出 `pickReusablePeer(peers, { cwd, excludeSessionIds } = {})`（用本库 `isSubagentRunSessionFile` + `canonPath`；返回 `{pid,sessionId,cwd,labels}`）；消费方 pi-peer-agent 与 pi-taskboard 改薄；用例 26（+ pullReusablePeer 断言）。

## 0.1.4 — 2026-12-18（内部依赖改 caret 范围）

- 内部依赖改为 caret 范围（`^x.y.z`；仅在内部 API 不兼容变更时抬下限，不再精确 pin）；无代码/行为变化；用例 25 未变。

## 0.1.3 — 2026-12-18（描述/README 刷新）

- kit pin 0.6.7（无代码/行为变化）；用例 25 未变。

## 0.1.2 — 2026-12-18（capability-converge3 收口）

- canonPath 改薄委托 kit canonPath(p, env?)；kit pin 0.6.6；用例 25 未变。

## 0.1.1 — 2026-12-18（capability-converge2：去本地副本）

- 去本地副本：`pidAlive` / `readProcStart` / `expandHomeTilde` / `writePresenceJsonAtomic` 改委托 `pi-plugin-kit` 0.6.5（薄包装保持签名与旧口径；`registryRoot` 仍是 D2 `mailboxRoot` 唯一 owner）。
- 新增依赖 `pi-plugin-kit` 0.6.5；README 口径改为「仅依赖零依赖 pi-plugin-kit」。
- 用例 25（未变）。

## 0.1.0 — 2026-12-18

- 首发：把在线名册（presence）独立成运行时状态服务。
- **零依赖库** `pi-session-registry/lib`（`src/registry.mjs` + `registry.d.mts`）：根解析 `registryRoot` 与
  pi-mailbox 同优先级（`PI_MAILBOX_DIR` > `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `~/.pi/agent/mailbox`）、
  `presenceDir`、`pidAlive`、`readProcStart`、`readPresence`、`listPresence`、`listLivePresence`、`canonPath`、
  `peersInCwd`、`isSubagentRunSessionFile`、`isDescendantProcess`、`peerSessionPresence`、
  `writePresenceFile`（tmp+rename 原子写）、`resolveLabels`（env 覆盖 `<cwd>/.pi/mailbox-target`）、
  `collectPresenceGarbage`（死 pid + 5min 宽限，自己的 pid 永不删）。
- **writer 扩展** `extensions/pi-session-registry.ts`：只在 `tui` / `rpc` 会话写名册；15s 心跳；`session_info_changed` /
  `agent_start` / `agent_settled` 刷新（不发消息）；`session_shutdown` 先校验盘上 `token === 本实例 token` 才删；
  启动自愈 + 60s 节流 GC；stale ctx 只 teardown 不刷屏；labels 丢弃/截断告警落 `<root>/logs/error.log`；
  不注册任何 tool / command。
- 磁盘路径/字段保持 `<mailboxRoot>/presence/<pid>.json` 兼容（`contractVersion: 2`）；`delivered` 不再计算（省略，读方按可选）。
- 依赖 pin `pi-plugin-kit` 0.6.3（writer 扩展的审计落盘走其 `appendAuditLine`）。
- 用例：库判据 + 扩展生命周期 + 异常退出样本（死 pid / 过期心跳 / procStart 不符 / 半截 JSON / token 不符不删）。
