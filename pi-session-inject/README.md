# pi-session-inject

**向会话注入消息的唯一服务面（零依赖库）**：把宿主 `sendUserMessage` 与插件唤醒的调用收口成一个纯函数库——
选项校验与裁剪、单/双参数调用形状、命令通道模板展开、同步抛错包装、stale ctx 判据。

本包只有库面：无 `extensions/`、无 `pi.extensions`、不注册 tool / command / 事件、不写盘、无状态、无定时器。
零 runtime 依赖、无 `@earendil-works/*` 导入，纯 `.mjs` + 手写 `.d.mts`。

## 边界提醒

在 turn_end / agent_before_settle 处理器返回 `continuationDraft(event.entries, "my-extension", text)`，保留已有草稿、追加可见 custom_message 并请求下一轮。调用方负责限制次数和检查取消状态。它不是用户输入，不启动另一个 run；不要把 sendUserMessage 的角色计数当真人发言证明。

## 用法

```js
import {
  injectUserMessage,
  tryInjectUserMessage,
  injectCommand,
  isStaleContextError,
  normalizeInjectOptions,
} from "pi-session-inject";

// 普通消息：规范化选项为空时用单参数调 target.sendUserMessage(content)
const ret = injectUserMessage(pi, "hello");

// 带选项：deliverAs 只认 "steer" | "followUp"，expandPromptTemplates 必须是 boolean
injectUserMessage(pi, "hello", { deliverAs: "steer" });

// 同步 try/catch 包装（只接同步抛错；thenable 原样放进 result）
const r = tryInjectUserMessage(pi, "hello", { deliverAs: "followUp" });
if (!r.ok && isStaleContextError(r.error)) {
  // 调用方决定怎么处理过期 ctx
}

// 命令通道：命令名必须以 "/" 开头，expandPromptTemplates 强制 true
await injectCommand(pi, "/handoff-new", { deliverAs: "followUp" });
```

## 导出面（`INJECT_API_VERSION = 1`）

- 常量：`INJECT_API_VERSION = 1`、`DELIVER_MODES = Object.freeze(["steer", "followUp"])`、`COMMAND_PREFIX = "/"`。
- `normalizeInjectOptions(options)`：校验并裁剪注入选项，只认 `{ deliverAs?, expandPromptTemplates? }`。
  - `options` 为 `undefined` / `null` ⇒ 返回 `undefined`；
  - `deliverAs` 给了就必须 ∈ `DELIVER_MODES`，否则抛 `TypeError`（不静默丢）；
  - `expandPromptTemplates` 给了就必须是 boolean，否则抛 `TypeError`；
  - 其余未知键忽略；结果没有任何键 ⇒ 返回 `undefined`，否则返回**新对象**（不持有调用方引用）。
- `injectPluginWake(target, customType, content, deliverAs = "steer")`：调用 `sendMessage`，可见且 `triggerTurn:true`。空闲主动起一轮，忙时默认进入下一次模型请求；不冒充用户，不回退到 `sendUserMessage`，原样返回宿主结果。
- `injectUserMessage(target, content, options?)`：
  - `target` 必须有函数 `sendUserMessage`，否则抛 `TypeError`（fail-fast，不静默 no-op）；
  - `content` 原样透传（不改写/拼接/加标签——标签与合批归 `pi-plugin-kit`/调用方编排）；
  - 规范化选项为 `undefined` 时用**单参数**调 `target.sendUserMessage(content)`，否则双参数；
  - 返回宿主原返回值（`undefined` 或 thenable；本库不 await、不吞错）。
- `tryInjectUserMessage(target, content, options?)`：同步 try/catch 包装，返回
  `{ ok: true, result }` 或 `{ ok: false, error }`。**只接同步抛错**：宿主返回 thenable 时原样放进
  `result`（不 await、不探测 `.then`），是否接 reject 由调用方决定。
- `injectCommand(target, command, options?)`：
  - `command` 必须匹配 `/^\/[\w-]+/`，否则抛 `TypeError`（防止普通文本走命令通道）；
  - `expandPromptTemplates` 缺省强制 `true`，显式传 `false` 也抛 `TypeError`（命令通道必须展开模板）；
  - 其余同 `injectUserMessage`，返回宿主原返回值。
- `isStaleContextError(error)`：`/stale after session replacement or reload/i.test(String(error))`。

## 边界（有意不做的事）

- 不做「何时注入」的决策：排程、合批、仲裁、去重、重试归调用方或 `pi-plugin-kit`。
- 不做会话选择：对谁注入由调用方 / `pi-session-registry` 编排。
- 不写盘、无状态、无定时器；不注册任何注册面。
- 不 await 宿主返回值，也不把异步 reject 转成同步错误（`tryInjectUserMessage` 只覆盖同步 throw）。

## 安装

作为本仓 workspace 的库依赖使用（不进 `settings.packages`，不单独安装）：

```bash
npm install -w <consumer-package>
```

## 配置（环境变量）

本库不读任何环境变量，也没有独立配置文件；调用行为只由函数入参 `options`
（`deliverAs` / `expandPromptTemplates`）决定。宿主侧注入通道由调用方的 `target` 提供。

## 排障 / 已知限制

- `TypeError: normalizeInjectOptions: deliverAs must be one of steer|followUp`：`deliverAs` 只认 `steer` / `followUp`。
- `TypeError: ... target must provide a sendUserMessage() function`：目标不是 pi 扩展上下文。
- `TypeError: injectCommand: ...`：命令名不以 `/` 开头，或在命令通道显式传了 `expandPromptTemplates:false`。
- `tryInjectUserMessage` 只捕获同步 throw；宿主返回的 thenable reject 不在本库处理（原样放进 `result`）。

## 测试

```bash
npm test -w pi-session-inject
```

覆盖：常量与冻结、选项规范化（空/单键/未知键/新对象）、阴性样本（非法 `deliverAs` / 非法
`expandPromptTemplates` / 非对象 options 必抛）、`injectUserMessage` 单/双参数调用形状与返回值透传、
缺 `sendUserMessage` 必抛、`tryInjectUserMessage` 同步抛错捕获且不吞 thenable、`injectCommand` 强制展开模板 +
非法命令名必抛、`isStaleContextError` 正/负样本。
