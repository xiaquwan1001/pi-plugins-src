# Changelog

## 0.1.0 — 2026-12-26（T9：sudo bridge 迁回插件侧）

- 首发 `pi-sudo-gate`：替代 hub 侧 Unix socket sudo bridge，改用 pi 通用扩展 UI
  （`ctx.ui.confirm` 两步审批准入 + `ctx.ui.input` 取密码）；不建 socket、不新增 hub bridge 端点。
- 纯 Node 核心 `src/gate.mjs`（零宿主依赖）：`approveSudo` / `runSudo` / `defaultExecSudo` /
  `isSecureTransport` / `assertSecureTransport` / `scrubSecret` / `createSudoGate`，常量
  `SUDO_GATE_API_VERSION=1`。
- 安全口径：拒绝/取消/超时/UI 不可用/空密码一律 fail-closed 不执行；传输门 TLS 或本机直连否则
  `insecure_transport`（403）；密码只走 UI 内存与 `sudo -S` stdin，argv 不含、输出擦除、不写日志/
  审计/事件/盘；超时 kill。additive 传 `{masked:true,sensitive:true}`，待 hub `ui_request` 支持。
- 扩展薄入口 `./extension` 注册 deferred `sudo_exec` 工具。
- 测试 `test/sudo-gate.test.mjs` 9 例覆盖全部安全口径。
