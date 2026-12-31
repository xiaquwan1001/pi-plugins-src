# Changelog

## 0.3.0 — 2026-12-31

- 以显式传输信息校验安全连接，缺少可信依据时拒绝审批。

## 0.2.0 — 2026-12-29

- **兼容性变更**：宿主需明确声明同时支持 `masked` 与 `sensitive` 输入，否则拒绝审批。确认框展示完整命令参数，取密码前再次核查实时能力。

## 0.1.1 — 2026-12-27（传输门去 hub env 专属：显式 url/origin/host 优先）

- `isSecureTransport` 优先接受显式传入的 `url` / `origin` / `host`（扩展从 ctx/options 提取），`PI_HUB_URL` 仅保留为旧 hub 场景兼容回退；两者都无仍 fail-closed `unknown_transport`（或显式 `local:true`/`tls:true`）。
- 更新扩展入口与类型声明，补显式传输门用例；拒绝/取消/超时/非 TLS 非本机 403 与密码卫生语义不变。
- README 更新迁移状态：hub 0.87 已删除 sudo bridge，密码掩码走通用 `ui_request(masked/sensitive)`。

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
