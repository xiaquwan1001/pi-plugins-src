# pi-sub-view —— 子代理会话的只读实时渲染窗

给 pi-subagents 的子代理补一个 fabric 式的「实时看内容」窗口：**不起第二个 pi 进程、不写会话文件、不占 lease**，
只 tail 子代理自己的 `session.jsonl` 并按 pi 的对话结构渲染（user / assistant / thinking / toolCall / toolResult），
存活期间也能看。

## 为什么不能直接 `pi --session <child>`

- 运行中的子会话文件正被 runner 进程 append 写（pi 用 `appendFileSync`，一次一条 entry）；
- 再开一个 pi 打开同一会话 = 两个写者，撞 canonical-session/runner 的 lease 语义（pi-subagents 的
  `process-terminal`/lease 证明就是防这个），而且子代理的会话树会被污染。

只读 tail 没有这个问题：文件是 **append-only**，读方按字节偏移增量读；写方 compaction/fork 时整文件重写，
读方检测 inode 变化 / size 回退后从头重放（已实现）。

## 安装

```bash
npm i -g pi-sub-view        # 或：npx pi-sub-view --help（未发布时用本地路径）
# 本机（开发态）：~/.pi/agent/bin/pi-sub-view -> ~/pi-plugins/pi-sub-view/view.mjs
```

纯 CLI、零依赖（node ≥ 20），不起 pi 进程、不占 pi-subagents 的 lease；`files` 白名单只打
`view.mjs + lib/ + README/LICENSE`（`npm pack --dry-run` 7 个文件 ~16 KB）。

## 用法

```bash
# 看（S1/S3/S4）
pi-sub-view                     # 最近一个子代理会话，实时跟随
pi-sub-view 2f538878            # runId 前缀（子代理 run id）
pi-sub-view --list 10           # 列最近 10 个（age / run / agent / state / model / 大小 / 路径）
pi-sub-view --finished 20       # 只看已结束（run 已终态或文件静默 > 60s）
pi-sub-view --roster            # 当前父会话下的子代理 roster（▶ 标当前，键 n/p 切换用）
pi-sub-view --file <session.jsonl> [--once] [--full] [--lines N] [--system]

# 说（S2；复用 pi-subagents 的 steer 文件通道，source=pi-sub-view）
pi-sub-view --send "改做 B 方案" --run 2f538878 [--mode steer|follow_up|auto] [--index N]
pi-sub-view --send "..." --file <child session.jsonl>     # 自动对上 async run
pi-sub-view --send "..." --dir <asyncDir> --receipts 60   # 等回执（status.json 账本）

# 从 pi-sub-session 走（按 runId/子串解析路径）：
pi-sub-session --live 2f538878        # 当前终端前台跟随
pi-sub-session --live-window 2f538878 # tmux 分屏 / ptyxis 新标签
```

通用选项：`--once`（渲染完就退）、`--full`（不截断工具输出/思考）、`--lines N`（每条工具输出行数，默认 12）、
`--system`、`--no-color`、`--no-title`、`--json`（list/roster 出 JSON）、`--keys/--no-keys`。

S5 渲染件（2026-12-04）：

```bash
pi-sub-view --search 'toolResult|verdict' [-i]   # 命中行整行高亮（--no-color 用 '>> ' 前缀），末尾报 matches: N lines
pi-sub-view --header                             # 头栏：runId8 · agent · model · 轮/工具 · tok · $cost · state
                                                 #   --once 在末尾打（数字准）；跟随模式开头打（计数从 0 起，live 看标题栏）
pi-sub-view --no-diff                            # 关掉 edit 的 diff 渲染，回纯摘要（输出与 0.3.0 逐字节一致）
```

空正则/非法正则报明确错误并 exit 1；`--search` 只影响显示，不改会话文件。

## 交互

纯输出流（不进 alternate screen），所以滚动 = 终端自己的 scrollback / 鼠标滚轮。

| 键 | 作用 |
|---|---|
| `n` / `]` / Tab | 切到同一父会话的下一个子代理（reset + 重放该会话） |
| `p` / `[` | 上一个 |
| `s` | 给当前子代理发 steer（Enter 发送 / 空行取消，回执实时打印） |
| `r` | 重载 roster |
| `q` / `Ctrl-C` | 退出（打印统计：轮数 / 工具次数 / token / 跟随时长） |

终端标题实时显示 `sub:<runId8> · 运行中|静默 Ns · Nt · N▸ · tok`。

## 发言通道（S2）

- 只走 pi-subagents 既有文件路由：`<asyncDir>/control/steer-requests/<ts>-<base64url(id)>.json`；
  `steer-inbox-closed.json` 存在即拒绝（与上游同一判据），写完复查、中途关闭则撤回。
- **来源可区分**：请求带 `source: "pi-sub-view"`，落在 `status.json` 的 `steering.recent[].source`
  与逐 target 状态（`scheduled/routed/queued/delivered/failed/late`）里；父进程的工具 steer 不带该字段。
- 回执照 `status.json` 账本轮询打印：`[viewer] receipt #0=delivered` → `[viewer] 已送达`。
- 限额与上游一致：消息 ≤ 128 KiB、`mode ∈ {steer,follow_up,auto}`、`targetIndex` 非负整数。

## 渲染口径

| entry | 显示 |
|---|---|
| `user` | `▌ user` + 全文 |
| `assistant` | `● assistant · 模型/用量/费用`，text 全文、`✳ thinking` 默认 4 行、`▸ toolName 参数摘要` |
| `toolResult` | `⎿ toolName · 耗时 · +N lines` + 首 N 行（`isError` 红色 `⎿ !`） |
| `model_change` / `session_info` / `label` / `compaction` | 单行 dim |
| `toolCall` = `edit` / `multi_edit`（或参数含 oldText+newText） | 先打 `▸ edit` 摘要，再逐对渲染行级 diff：`-` 红 / `+` 绿 / 上下文 ±2 行，跳过段折成 `⋯ N lines`（`--no-diff` 关） |

## 已知边界

- 渲染面只读；**唯一写入口**是 `lib/steer.mjs` 写 `control/steer-requests/`（不碰会话/事件文件，gate A2 机检）；
- roster 只覆盖「同一父会话下的子代理」（跨项目的全局仍用 `--list`）；
- 文件重写（compaction）会整段重放，滚动区里会出现重复内容（流式输出的固有限制，不清屏）；
- 已结束的 run 若 `asyncDir` 已被回收 ⇒ 只剩会话文件，`--send` 会明确报错（不能 steer 终态 run）。

## 验收

```bash
bash ~/pi-plugins/.pi/plans/pi-sub-view/gate.sh     # 0 过 / 1 挂 / 77 诚实 SKIP
```
A1–A7 覆盖渲染/性能/跟随/重写/无写入；A8–A11 覆盖 `--search`（含反向 0 命中、非法正则 exit 1）、edit diff（含 old==new 反向控制）、
`--header`（含默认无头栏反向控制）、`--no-diff` 字节兼容；C1 覆盖打包面（package.json 字段 + `npm pack --dry-run` 清单）；B1–B6 覆盖 roster、steer 协议（用**上游自己的消费者**读回）、
closed-inbox 拒绝、回执、pty 键控切换、已结束浏览。

## 相关

- `~/.pi/agent/bin/pi-sub-session`（`--live` / `--live-window` 入口，兼有 `--open` 用完整 pi TUI 看**已结束**的会话）
- `~/.pi/agent/npm/node_modules/pi-subagents/docs/observability.md`（FleetView / fleet inspector / Inspect plugin）
