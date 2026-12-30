# CHANGELOG

## 0.3.0

- 新增 `injectPluginWake`：可见插件消息，空闲唤醒，忙时默认 steer，原样传回宿主结果。

## 0.2.0

- 添加 continuationDraft，生成可见的边界提醒，不模拟用户输入。

## 0.1.1 — 2026-12-19（README 补 env/排障主题）

- README 补环境变量与排障主题（plugin-review 分层体检）；无代码/行为变化；用例 18 未变。

## 0.1.0 — 2026-12-18

- 首发：把「向会话注入消息」收口成零依赖纯库 `pi-session-inject`（无扩展、无 `pi.extensions`、不进 `settings.packages`）。
- 导出面（`INJECT_API_VERSION = 1`）：
  - 常量 `INJECT_API_VERSION`、`DELIVER_MODES`（`steer` / `followUp`，已冻结）、`COMMAND_PREFIX`（`/`）；
  - `normalizeInjectOptions(options)`：校验/裁剪选项，非法 `deliverAs` 或 `expandPromptTemplates` 抛 `TypeError`，
    未知键忽略，无有效键返回 `undefined`，否则返回新对象；
  - `injectUserMessage(target, content, options?)`：缺 `sendUserMessage` 抛 `TypeError`；`content` 原样透传；
    无有效选项走单参数调用，有则双参数；返回宿主原返回值（不 await、不吞错）；
  - `tryInjectUserMessage(target, content, options?)`：同步 try/catch 包装返回 `{ ok, result | error }`，
    只接同步抛错，thenable 原样放进 `result`；
  - `injectCommand(target, command, options?)`：命令名必须匹配 `/^\/[\w-]+/`，`expandPromptTemplates` 强制 `true`
    （显式 `false` 抛 `TypeError`）；
  - `isStaleContextError(error)`：`/stale after session replacement or reload/i` 判据。
- 不做排程/合批/仲裁/去重/重试、不做会话选择、不写盘、无状态、无定时器、不注册任何注册面。
- 用例：常量、选项规范化与阴性样本、调用形状、返回值透传、命令通道、stale 判据（含非法 `deliverAs` /
  非法 `expandPromptTemplates` / 空或坏 target / 非法命令名必抛）。
