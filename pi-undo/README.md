# pi-undo

栈式撤销：`/undo`（`alt+u`）每按一次撤回**当前分支上最后一条 user 消息**，可以连按逐级往回退——顺序就是栈序，等价于在原生 `/tree` 里连续点「上一条」，但不用自己找节点。

被撤掉的轮次仍留在会话树里（兄弟分支），需要找回时用 `/tree`；本插件**不做 redo**，也**不回滚文件副作用**（edit/write/bash 落盘的内容保持原样）。

## 安装

本仓是 `~/pi-plugins` monorepo 的一个 workspace（目录名 `pi-undo`，包名 `pi-undo-stack`，npm 上的 `pi-undo` 属第三方、我们没有发布权限）。本机加载面是 `~/.pi/agent/settings.json` 的 `packages` 里那一行：

```json
"../../pi-plugins/pi-undo"
```

重启或 `/reload` 生效。不在 `packages` 里就不会加载（2026-12-06 曾按「原生 /tree 够用」退役，同日晚复活）。

## 行为

- 撤回 = 把 leaf 移到该 user 消息的 parent，并把它的文本回填进编辑器（一系列守卫都在导航之前）
- **可连按**：第一次回填的文本算「插件自己的产物」，允许被下一次撤销覆盖；用户自己敲的草稿一律拦截（`Editor has draft, clear it first`）
- 执行中：先 `abort()` 再 `await waitForIdle()`，然后撤刚发的那条
- 队列里有待发文本（steer/followUp）：提示按官方 `alt+up` 取回，不动会话树
- 每次成功撤销追加一条 `pi-undo-pin` 哨兵（`customType`，不进 LLM 上下文、不渲染），把分支终点钉进磁盘，否则 resume 会按文件末条重建 leaf 导致被撤消息复活
- 首条消息本身是 leaf 且没有 parent：`resetLeaf()` 回到空分支，此时只保证磁盘正确，进程内视图需重启/`/new` 才刷新（这条是 **best-effort / 契约外**，见下节）

## 硬撤销是 best-effort（`resetLeaf()` 在扩展契约之外）

只有「栈底那条 user 消息」那一级撤销需要把 leaf 清空，走的是 `ctx.sessionManager.resetLeaf()`。
这条路**不是扩展契约的一部分**：`ctx.sessionManager` 在扩展里的类型是 `ReadonlySessionManager`
（`dist/core/extensions/types.d.ts` 的 Pick 里**没有** `resetLeaf`，它只存在于完整的 `SessionManager` 上），
所以这是**契约外能力，只按 best-effort 维护**：

| 宿主动作 | 本插件行为 |
|---|---|
| `resetLeaf` 存在（当前 1.x 实测） | 清空 leaf + 落哨兵，磁盘口径正确；进程内视图需重启/`/new` 才刷新 |
| `resetLeaf` 不存在 / 被收紧 | 守卫 `typeof === "function"` 生效，`notify("Hard undo unavailable here")` 后**直接返回**，不改会话树 |

影响面：只有「撤到空分支」这一级会降级；其余撤销（`navigateTree` + 哨兵 + 草稿守卫）都在
扩展契约内，不受影响。降级时给的是可诊断提示而不是静默无操作 —— 你看到 `Hard undo unavailable here`
就是宿主收紧了这条能力，那时用 `/tree` 或 `/new` 手动回到空分支即可。

## 与 `/tree`、`/undo`(上游) 的关系

机制与上游 `@inobit/pi-undo` 0.1.3 一脉相承（`navigateTree` + 哨兵 + 草稿守卫），本仓是极简自建：去掉「每轮只能撤一次」的开关、去掉用反射抓宿主 `CustomEditor.actionHandlers` 做 dequeue 的脆弱路径（改为提示用官方快捷键），核心约 200 行。

## 开发

```bash
npm test        # node --test，纯函数 + 假 SessionManager 驱动命令 handler（含「连按两次」门禁）
npm run check   # 入口可 import
```

离线测试用假 `SessionManager` 模拟 leaf 移动，真机行为用隔离会话验证：

```bash
pi -ne -e ~/pi-plugins/pi-undo    # 屏蔽已安装扩展，只加载本插件
```

## License

MIT
