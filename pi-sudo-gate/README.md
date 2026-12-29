# pi-sudo-gate

**sudo 审批门（插件侧，替代 hub 侧 Unix socket sudo bridge）**：用 pi 通用扩展 UI
（`ctx.ui.confirm` + `ctx.ui.input`，即 hub 已支持的 `extension_ui_request` 的 confirm/input 对话框）
完成「两步审批准入 → 取密码 → 执行 sudo」，**不建 Unix socket、不新增 hub bridge 端点**。

## 用法

扩展入口 `pi-sudo-gate/extension`（`pi.extensions` 已登记）注册 `sudo_exec` 工具：

```js
// 工具参数：{ command: string, args?: string[], reason?: string }
```

纯 Node 核心也可直接使用（测试/其它插件）：

```js
import { createSudoGate, runSudo, approveSudo } from "pi-sudo-gate";

const gate = createSudoGate({ transport: { env: process.env } });
const out = await gate.run({ ui: ctx.ui, command: "whoami", args: [] });
```

## 安全口径

- **两步审批**：先 `ctx.ui.confirm(title, message)` 确认命令与理由，再 `ctx.ui.input(...)` 取密码；
  任何一步拒绝/取消/超时/UI 不可用/密码为空 ⇒ **fail-closed，不执行命令**。
- **传输门**：仅 TLS（`https:` / 显式 `tls:true`）或本机直连（回环 URL / 显式 `local:true`）放行；
  传输来源优先取显式传入的 `url` / `origin` / `host`（扩展可从 ctx/options 给出），`PI_HUB_URL`
  仅作旧 hub 场景兼容回退；两边都没有则 fail-closed `unknown_transport`（`status=403`，在任何 UI 弹出前拒绝）。
  逃生阀 `PI_SUDO_GATE_ALLOW_PLAINTEXT=1` 仅为迁移/测试保留，默认关闭。
- **密码卫生**：密码只经 UI 内存回执 → 执行器内存 → `sudo -S` 的 **stdin**；argv 永不含密码；
  stdout/stderr 按密码字面量擦除为 `[redacted]`；**不写日志/审计/事件 payload/磁盘**（核心源码零 console/零文件写）。
- **超时**：confirm/input 默认各 300000ms（5min）；超时 `confirm_timeout`/`input_timeout`（408）且不执行；
  命令执行超时 kill 并报 `exec_timeout`。
- **敏感输入能力**：宿主必须在 `ctx.ui.capabilities.input` 同时声明 `masked: true` 和 `sensitive: true`；只支持普通输入框不够。
  确认前和取密码前各检查一次，声明缺失或撤销后返回 `sensitive_input_unsupported`（403），不会降级到明文。
  纯 Node 调用没有 UI 能力接口时可通过 `uiCapabilities` 传入同形的宿主声明。

## 迁移状态（T9 已收口）

- 插件侧实现已落盘（`pi-sudo-gate@0.1.0`，纯 Node + 扩展薄入口，安全自测覆盖允许/拒绝/取消/超时/
  密码不落日志/传输门/socket 阴性控制）。
- hub 0.87 已删除 `bridge-server` / `/v1/sessions/:id/bridge/:reqId` 与桥 env；密码/确认统一走通用
  `ui_request(masked/sensitive)`（掩码答案仍受 TLS/本机传输门约束），无需 hub 专门插件逻辑。

## 开发

```bash
npm test && npm run typecheck
```
