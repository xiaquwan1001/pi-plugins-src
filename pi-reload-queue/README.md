# pi-reload-queue：忙时也能排上的热更新

在**活跃会话**里敲内置 `/reload`，pi 只会弹一句
`Wait for the current response to finish before reloading.`，
然后**把这条命令吃掉**（编辑器已清空、命令没进队列）—— 用户只能等本轮结束见缝插针重打，
或者先 abort。本包兜住这个意图：**忙时排队，本轮结束后自动热更新**，执行的是 pi 原生 reload。

一句话：**内置 `/reload` 忙时会丢掉命令文本（只 warn、不排队），本包就是它的排队壳** ——
不接管同名命令，只保证「这条意图」活到会话空闲。

| 入口 | 行为 |
|---|---|
| `/reload-later`、`/rl` | 空闲 ⇒ 立刻 reload；忙 ⇒ 排队一次（底栏 `reload queued` + 一条提示） |
| `ctrl+shift+r` | 同上，经命令管道委托给 `/reload-later`（快捷键 ctx 没有 reload 能力） |
| 工具 `reload_runtime` | 模型也能请求热更新：只登记 + `terminate: true` 结束本轮，settled 后再 reload |

**reload 之后谁接着干**（2026-12-08 起写进工具 description）：`reload_runtime` 是 `terminate: true` ——
本轮回合到此结束，**不会再有 settle**。所以「重载完还得有人叫醒」这件事已经交给 `pi-auto`：
只要 `auto_switch` 是 **on**，它就在 `session_start`（`reason=reload`）**重排 idle**：默认 **5 分钟**后
轻推一次、当天有界（3 次、×3 退避）——**不是立刻续一轮**。要立刻接上，让 agent 调 `auto_switch on`
（空闲会话里它就是立即唤醒）。**不需要人再敲一句**；`off` 的会话照旧不会自己动。

```
extensions/
  pi-reload-queue.ts   唯一入口：命令/快捷键/工具注册、settled 兑现、reload 调用
src/
  queue.ts             排队状态机（纯函数，不 import pi SDK）
docs/
  verification.md      怎么验（单测 + 真 pi RPC）
  rpc-commands-check.mjs  端到端脚本：真 pi 进程里 get_commands 看注册面
```

审计（`<agent dir>/state/reload-queue/audit.log`）走 `pi-plugin-kit` 的 `agentDir()` + `rotateLog()`：
与 pi-auto 的 `audit.log` 同一套目录解析与单代轮转（超 2 MiB 转 `.1`），本包只负责追加。

## 为什么不能直接接管内置 `/reload`

已核对本机 pi 1.8.0（`~/.pi/agent/install/releases/1.8.0/node_modules/@earendil-works/pi-coding-agent`，
与仓内 `node_modules` 同版本）：

1. **内置 `/reload` 抢在扩展检查之前，而且硬编码**：
   `dist/modes/interactive/interactive-mode.js:2836` 的 `if (text === "/reload") { this.editor.setText(""); await this.handleReloadCommand(); return; }`
   位于 `setupEditorSubmitHandler` 内；扩展命令识别 `this.isExtensionCommand(text)` 在 **2885 行**才出现。
   ⇒ 扩展的 `input` 事件看不到 `/reload`，注册同名命令也拿不到。
2. **忙时它只警告不排队**：`handleReloadCommand`（5614 行）在 `session.isStreaming`（5615）/
   `session.isCompacting`（5619）时仅 `showWarning(...)` 后 return；命令已经被 `setText("")` 清掉，
   所以这条意图彻底丢失。
3. **原生热更新 API 是 `ctx.reload()`**（`ExtensionCommandContext`，`dist/core/extensions/types.d.ts:347`），
   等价 `/reload`；实现 `dist/core/agent-session.js:3138 async reload()`，同样在 streaming/compacting 时抛
   `Wait for the current response...`（3139-3144），之后 `settingsManager.reload()` / `_buildRuntime()` 重建扩展。
4. **官方范式**：`examples/extensions/reload-runtime.ts` —— 命令 handler `await ctx.reload(); return;`；
   工具只记请求 + `terminate: true`；`agent_settled` 里
   `pi.sendUserMessage("/<cmd>", { expandPromptTemplates: true })`。本包就是它的排队加强版。

于是本包不碰内置命令，用自己的命令名，只在 pi 保证的空档里执行 reload。

## 排队语义

| 时机 | 判定 | 动作 |
|---|---|---|
| 用户敲 `/reload-later`（或 `/rl`、`ctrl+shift+r`） | `ctx.isIdle()` 为真 | `await ctx.reload()` 后**立即 return**（reload 会重建实例，之后不再碰旧状态） |
| 同上 | `ctx.isIdle()` 为假 | 登记待办（去重，只留一次）+ `ctx.ui.setStatus("reload-queue", "reload queued")` + `notify("已排队：本轮结束后自动 reload")`，handler 正常返回 |
| 同上 | 空闲但 `ctx.reload()` 抛错（刚 settle 又被唤醒 / 正在压缩） | 降级为排队，不把异常抛给 pi 报错 |
| `agent_settled` | 有待办 | **先清待办和底栏状态**，再 `sendUserMessage("/reload-later", { expandPromptTemplates: true })` |
| `agent_settled` | 无待办 | 什么都不做 |
| `session_start` / `session_shutdown` | 总是 | 待办与底栏状态归零（reload 会换扩展实例） |

为什么 `agent_settled` 里发命令能跑：`prompt()` 在所有 settled handler 结束后才执行这些动作
（`agent-session.js:1719-1723` 的 `_deferredSettledActions`），此时会话已 idle；`expandPromptTemplates: true`
才会把 `/reload-later` 当扩展命令派发而不是当模型输入。空闲时敲它则走 `prompt()` 的命令优先分支
（`agent-session.js:1728`，命令即使 streaming 也立即执行 —— 正是本包能在流式期间收到请求的原因）。

**只 fire 一次**：`takeOnSettle` 先清 `pending` 再返回 `fire`（`src/queue.ts`），所以同一次请求只会派发一条命令；
测试里连发两次 `agent_settled` 断言只派发 1 条。

### `aborted`（用户按 Esc）的口径：**照旧执行**

`agent_settled` 带 `aborted: true`（`types.d.ts:830-832`）时本包仍然 reload。理由：

- 用户排队的意图是「换掉磁盘上的扩展/主题/提示词/上下文文件」，与「这轮回答要不要」正交；
  abort 只是放弃回答，磁盘状态没变，reload 依旧有意义。
- 若 abort 就丢弃，用户按 Esc 会**静默丢掉**刚排上的请求 —— 正是本包要消灭的那类丢失。
- reload 不触发模型调用、不改会话内容，abort 后再 reload 没有副作用。

想要相反口径的，改 `extensions/pi-reload-queue.ts` 的 `agent_settled` handler 一处即可（先判断 `event.aborted`）。

## 与 pi-auto 的 `agent_settled` 注入共存

本机同时装着 `pi-auto`（会在 settle 后注入唤醒消息）。两者都在 `agent_settled` 里发消息，**不依赖执行顺序**：

- 由于 settled 期间发出的 prompt 一律被推迟到所有 handler 结束后执行（同一 `_deferredSettledActions` 队列），
  谁先谁后都跑得完。
- 极端情况：某个 settled handler 又开了一轮（例如 pi-auto 的唤醒），我们的命令派发时 `isIdle()` 为假
  ⇒ reload 抛错 ⇒ 自动降级为排队，等下一次 settle 再兑现。**不会丢，也不会崩**。

### reload 结束之后：pi-auto 在 `session_start` 重新排程

`reload_runtime` 是 `terminate: true`（`AgentToolResult.terminate`，见 `types.d.ts`）——**这一轮回合到此结束**，
之后不会再有 `agent_settled`，也就没有 settle 去排下一轮。旧版 pi-auto 的 `armIdle` 只在 settle 里调，
所以「`auto_switch on` + `reload_runtime`」曾经等于「许可了但没人叫」（y700，2026-12-08：resumed 之后零事件）。

现在由 pi-auto 的 `rearmAfterStart` 在 `session_start` 收尾：开关还开着且没有等待件就重新排 idle，
到点（默认 5 分钟）才轻推一次、当天有界；**要立刻接上得显式 `auto_switch on`**（它在空闲会话里
本身就是立即唤醒）。
所以本包的工具文案与返回文本都写明「本轮到此结束；重载后 pi-auto 重排 idle（默认 5 分钟后轻推、
当天有界；要立刻接上就 `auto_switch on`），不需要人再敲一句」——
读者不该再以为 reload 之后必须人肉叫醒。

## 已知限制

- **派发 `/reload-later` 的失败只能事后查**：宿主 `sendUserMessage` 返回 `void`，命令进 settle 之后的
  延迟队列由 pi 自己执行，**异步失败本包接不到**（宿主自己记日志）；只有同步抛错会往
  `<agent dir>/state/reload-queue/audit.log` 落一行 `kind:"dispatch-failed"`。要确认 reload 真的发生了，
  看会话里的 `session_start(reason=reload)`。
- **命令注册表没有别名机制**：`RegisteredCommand` 没有 `aliases` 字段（`types.d.ts:1221-1227`，`aliases` 只存在于
  `ToolNamespace`），所以 `/rl` 是**第二个注册命令指向同一 handler**，`get_commands` 里会出现两条。
- **排队状态只在进程内**：不落盘、不跨 pi 进程。reload/换会话会换扩展实例，`session_start`/`session_shutdown`
  一律归零（这是刻意的：排队请求的生命周期就是「这一轮」）。
- **只能 reload、不能撤销**：`ctx.reload()` 不可取消；已排队的请求在 settle 时必兑现，没有 `/reload-cancel`。
- **快捷键 `ctrl+shift+r` 是尽力而为**：某些终端把 `ctrl+shift+r` 吞掉/重映射；注册失败时会在 `session_start`
  用 `notify` 说一次（不写 stderr），`/reload-later` 仍可用。
- **RPC / `-p` 模式下语义相同但不弹 TUI**：`setStatus`/`notify` 走扩展 UI 记录，`/reload` 在非交互模式
  本来就没有「被吃掉」的问题。
- **不保证 reload 后还能看到本次提示**：`ctx.reload()` 会 `resetExtensionUI()`，底栏状态在 reload 前已清。

## 如何验证

```bash
cd pi-reload-queue
npm run typecheck     # tsc --noEmit（需要仓根 node_modules 里的 typescript）
npm run test          # node --test，18 条：纯状态机 5 + 装配 13
npm run check         # 直接 import 扩展入口做 smoke（无 node_modules 也能过：只 type-import SDK）
npm run validate      # test + check
```

端到端（真 pi 进程，验证注册面可见）：

```bash
node docs/rpc-commands-check.mjs "$PWD/extensions/pi-reload-queue.ts"
# commands visible: 79
# reload-later/rl: both visible
# exit 0
```

脚本起的是 `pi --mode rpc --no-session --no-extensions --no-mcp --offline -e <本包入口>`，
发一条 `{"type":"get_commands"}`，断言 `reload-later` 与 `rl` 都在命令表里。细节见 `docs/verification.md`。

手动复核「忙时排队」最直接：在活跃会话里发一条会跑一阵的请求，期间敲 `/reload-later` ——
底栏出现 `reload queued` 且提示「已排队：本轮结束后自动 reload」，本轮结束后会话自动进入
原生 `Reloading keybindings, extensions, ...` 屏。

## 安装

`~/.pi/agent/settings.json` 的 `packages` 指向本目录即可（`pi.extensions` 会自动加载唯一入口，本仓其他包同款）：

```json
"packages": [
  "../../pi-plugins/pi-reload-queue"
]
```

装好后重启会话（或 `/reload`）生效；本包自己也会在 `session_start` 清一次状态，不需要额外的初始化步骤。

## LICENSE

MIT © Qianhui Xu
