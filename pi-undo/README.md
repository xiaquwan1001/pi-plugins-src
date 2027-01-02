# pi-undo-stack

**只想改上一问？不必安装。** 在 Pi 1.12 中先保存草稿、取回待发消息，等空闲后清空编辑器。打开[原生 `/tree`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sessions.md)，可用 `Ctrl+U` 切换到仅显示用户消息。选中当前分支上要改的那条，回车；如有提示选不生成摘要。修改后提交即另起分支。想独立试写用 `/fork`。不要把选择器的末行当作当前分支。

需要 `Alt+U` 连退、草稿和队列保护，或只退不发也要在重开后保留落点，才选装本包。原生无摘要导航只移动内存指针，退出前没追加条目，重开可能回到旧末尾。`/undo` 复用 `ctx.navigateTree`，成功移动后追加哨兵，不保存编辑器草稿。

被撤掉的轮次仍留在会话树里（兄弟分支），需要找回时用 `/tree`；本插件**不做 redo**，也**不回滚文件副作用**（edit/write/bash 落盘的内容保持原样）。

## 安装

本包是 `pi-plugins` monorepo 的一个 workspace（包名 `pi-undo-stack`，**目录名仍为 `pi-undo`**；npm 上的 `pi-undo` 属第三方、我们没有发布权限）。装载二选一：

```bash
pi install npm:pi-undo-stack                 # 从 npm 装
# 或让 ~/.pi/agent/settings.json 的 packages 指向本目录（绝对路径）
```

重启或 `/reload` 生效。改回原生前核对个人、项目两层的包来源与版本（未信任的项目可能不在 `pi list` 中显示），按原作用域执行 `pi remove <原来源>`（项目加 `--local`）并重载。若实际需要连退或重开落点，按原版本和作用域装回。

## 行为

- 撤回 = 把 **该 user 条目自己的 id** 交给 `ctx.navigateTree(id, {summarize:false})`；宿主把它翻译成「leaf 移到它的 parent」，并把它的文本回填进编辑器（一系列守卫都在导航之前）
- **可连按**：第一次回填的文本算「插件自己的产物」，允许被下一次撤销覆盖；用户自己敲的草稿一律拦截（`Editor has draft, clear it first`）
- 执行中：先检查待发队列、编辑器和撤销目标，不能撤时不调用 `abort()`。通过后才中止并等待空闲，再检查会话、队列、草稿和分支，目标变化则不导航。导航期间新输入的草稿也不会被插件覆盖。
- 队列里有待发文本（steer/followUp）：提示按官方 `alt+up` 取回，不动会话树
- 每次真正移动后追加一条 `pi-undo-pin` 哨兵（`customType`，不进 LLM 上下文、不渲染），把分支终点钉进磁盘，否则 resume 会按文件末条重建 leaf 导致被撤消息复活；没有移动（导航被取消/无 user 消息）时**不写**哨兵

### 首条消息（会话栈底）

撤到会话第一条 user 消息时也是同一条路径：目标仍是那条 user 条目，宿主发现它的 `parentId` 是 `null`，
于是自己 `resetLeaf()` + `_refreshFinalizedContext()` + `_restoreToolsFromTranscript()` 并发 `session_tree`。
所以**磁盘和进程内视图一致**：上下文清空、编辑器拿回第一句，不需要重启、也不需要 `/new`。之后哨兵挂在
`null` 分支端点上，再按 `/undo` 只会提示 `No message to undo`（不会把第一句「撤活」）。

## 为什么不需要特判「目标恰是 leaf」

宿主的 no-op 早退条件是 `targetId === oldLeafId && newLeafId === targetId`
（`dist/core/agent-session.js` 的 `navigateTree`）。对 user 条目，`newLeafId === entry.parentId`，
而 `parentId` 永远不会等于条目自己的 id ⇒ 该条件对 user 目标**永不成立**。
因此「文件末条正是这条 user 消息」（上一轮 prompt 提交后崩溃、resume 回来 leaf 就是它）也不需要
改以 `parentId` 为目标：直接交条目 id，宿主的 `branch(parentId)` 一样会把 leaf 移走。

## 与 `/tree`、`/undo`(上游) 的关系

对照两份 npm 发布源码：[社区版 0.1.3](https://www.npmjs.com/package/@inobit/pi-undo/v/0.1.3) 也会钉住落点，但每轮只撤一次；[同名包 0.1.0](https://www.npmjs.com/package/pi-undo/v/0.1.0) 支持指定步数，未见同等哨兵和草稿复核。两者不是本包的升级路径，不要叠装同名命令。

## 开发

```bash
npm test        # node --test，纯函数 + 假 SessionManager（导航语义按宿主实现）驱动命令 handler
npm run check   # 入口可 import
```

离线测试用假 `SessionManager` 模拟 leaf 移动（user 目标 → `parentId`，`null` → 回根），真机行为用隔离会话验证：

```bash
pi -ne -e .                       # 在本包目录里跑：屏蔽已安装扩展，只加载本插件
```

## 环境变量

本包**无环境变量**：源码里不读 `process.env`（`src/undo.ts` / `extensions/undo.ts` 都没有 env 分支），也没有开关项。
相关配置只有一个来源：**装载面** —— `~/.pi/agent/settings.json` 的 `packages` 指向本目录，或用
`pi install npm:pi-undo-stack` 安装；不装载就不生效（见上文「安装」）。运行期行为固定，无阈值可调；
行为边界（不做 redo、不回滚文件副作用）见文首，不属于配置。

## 排障（失败看哪里）

**无状态文件**：本包不写任何独立的日志/状态文件/目录。唯一持久化的痕迹是 `pi-undo-pin` 哨兵，
它是**会话 JSONL 里的一条 custom entry**（`customType: "pi-undo-pin"`，不进 LLM 上下文、不渲染），
落在该会话的 transcript 里：`<agentDir>/sessions/<按 cwd 派生的目录>/<session>.jsonl`
（`<agentDir>` = pi 的 agent 目录，默认 `~/.pi/agent`）。
没有任何东西落在包目录或工作目录下。

| 现象 | 看这里 |
|---|---|
| 按了没反应 | 编辑器里的草稿拦截提示 `Editor has draft, clear it first`（先清草稿再按）；队列有待发文本时提示按官方 `alt+up` 取回 |
| 撤过头 / 想找回被撤的轮次 | `/tree`：被撤的轮次仍在会话树里，作为兄弟分支存在（本包不做 redo） |
| 只剩提示 `No message to undo` | 已经撤到栈底（首条 user 消息之后）：哨兵挂在 `null` 分支端点上，属预期 |
| 想知道哨兵写没写 | `rg 'pi-undo-pin' <agentDir>/sessions/<按 cwd 派生的目录>/<session>.jsonl`：**只有真正移动过**才有，导航被取消/没有 user 消息时不写 |
| resume 后被撤的消息「复活」 | 说明哨兵没落盘（见上一行）：确认那次导航是否真发生了，再用 `/tree` 手动切回目标分支 |

## License

MIT
