# Changelog

## [0.1.2] - 2026-12-04

- 修：看门狗超时现在会 **abort 底层 getUpdates 请求**。此前只忽略 promise，被放弃的请求仍会跑完并推进 `cursor` / `_seenMessageIds`，取回的消息无人消费 → 「已读丢弃」。同时超时重发改为 1/2/4s 指数退避（原实现立即重发，且 3 次重试全挤在一次 `getUpdates` 里）。
- 修：**裸消息别名只认中文**。原来整条消息只发 `new` / `stop` / `help` 等英文单词会被当命令，可能直接新建会话或中断生成；英文别名现在必须写成 `/new`、`/stop`。
- 修：环境变量现在**优先于** `config.json`（与 README 口径一致），四个键语义统一（`startupHint` 原来就是 env 优先）。
- 修：`/wechat-plus status` 改为从磁盘读 `config.json`，装载后立即查不会再显示默认值（此前用同步缓存，`session_start` 之前为空）；`verifyPatches` 按有效分片上限算期望片数，config 改成非 4000 也不会误报「补丁未生效」。
- 修：停桥时 `pauseSending` 先等节流队列排空，避免节流等待中的回复在发送开关关闭后才失败。
- 修：上游存在但没导出 extension factory 时，`/wechat-plus status` 与 `session_start` 如实报错（此前 status 会假装全绿）。
- 修：`/wechat-plus config` 补全在 `config `（带尾空格）时给出键名；`config`/`show` 写盘/读盘失败给出可读错误而非抛出。
- 修：装载前清掉上游模块的 require 缓存，`/reload` 后不会复用上一轮已打补丁的实例（旧 state 健康台账永远收不到数据）。
- 测试：23 项（新增看门狗 abort、pauseSending、env 优先级、config=2500 自检、磁盘状态、补全）。

## [0.1.1] - 2026-12-03

- 修：真实部署环境（`~/.pi/agent/npm`）里 `@sinclair/typebox` 不是本包依赖，导致上游 `send-tools.ts` 解析失败、扩展加载直接崩。现在按「本包 npm 树 → process.argv[1] → 宿主包 → `PI_MANAGED_INSTALL_ROOT`/`~/.pi/agent/install/releases/*`」多路探测，并保证用的是宿主同一个 typebox 实例。
- 修：上游加载失败不再拖垮 pi —— 只注册一个报错的 `/wechat-plus`，并在 `session_start` 提示原因。

## [0.1.0] - 2026-12-03

- 首个版本：把本地维护的 pi-wechat-assistant 增强项做成独立 npm 插件（不 fork 上游，上游可自动更新）。
- 分片 4000（可配）、发送节流 + HTTP 5xx 重试、长轮询看门狗、`-14` 30/60/120s 自愈、上线提示、中文别名与未知命令提示、连接健康台账、`/wechat-plus` 命令。
- 目标上游：`pi-wechat-assistant@^1.0.1`（在其 `BridgeRuntime` / `WeixinClient` 结构上验证）。
