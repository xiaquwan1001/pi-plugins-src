# pi-auto：无人值守项目会话（最小集）

2026-12-05 精简：**只保留三件事**，其余（夜间收尾、watchdog 续接、wrapup、pi-nightly、多入口 shim 逻辑）全部退役。

2026-12-05 二次口径（见 `SCOPE.md`）：**不做 loop**。`auto_switch on` 只表示「允许本会话被 idle 超时轻推」，
settle 时不再 `continue: true`；轻推、交接提醒、计时器到点、夜间收盘提醒**全部只走 pi-mailbox**。

![cli](docs/demo.png)

*实机截图：`pi-auto plan list` + `pi-auto status`（开关/项目/今日补充/预约/夜间提醒/守护进程）。*

1. **服务** `pi-auto.service` → `pi-auto-daemon`：开机/常驻读 `plan.json` 里用户选中的项目目录，
   缺 agent 就拉起一个；每个 tick 清掉昨天的「今日补充」，把今天的补充通过 `pi-mailbox` 注入，
   到点（默认 23:30）给还在跑的无人值守会话发一条**夜间收盘提醒**（只提醒，不落盘/不关会话）。
2. **插件** `extensions/pi-auto.ts`：会话内做有界轻推——`settle` 后不续轮，idle 到点（默认 5m、×3 退避、
   当天最多 3 次）经 mailbox 推一次；上下文到线经 mailbox 提醒交接；`error` 用 mailbox 轻推（默认最多 3 次，有界退避）。
3. **一条 CLI** `pi-auto`：人用入口（run/msg/done/on/plan/list/status/logs/**timer**）。

不再有第二个守护进程、第二个 timer、夜间硬截断，也没有「脚本扫进程猜谁在忙」；**也没有无节制续轮**。

> 功能清单 × 需求口径（5 项目标能力、明确不做的边界、未落地项的改动集）见 **`SCOPE.md`**。

## 依赖方向（无环）

```
pi-auto-daemon ──> pi-auto (CLI) ──> lib.sh
agent-wrapper.sh ──> lib.sh
extensions/pi-auto.ts ──> state/auto/*.json   （不 import bash/服务代码）
服务/CLI ──写文件──> pi-mailbox inbox ──读/注入──> 会话
```

- 扩展与服务只通过文件契约通信：`session-<pid>.json`（开关/轮次）、`retired/<slug>.json`（本会话当天收工 + 工单指纹）、
  `config.json`（首装默认值 `defaultOn` + 守护进程体检/首提醒标记）、`audit.log`（审计）。
- 进上下文的话**只有一条通道**：`pi-mailbox`。本仓不实现 `send-keys`，也不自己调 `sendUserMessage`。
- 代理探测仍是单向依赖 `~/bin/lib-proxy.sh`；没有反向调用。

## 文件

```
plan.json（默认 ~/.pi/agent/state/auto/plan.json）  用户选中的项目 + 今日补充
config.json                                      首装默认值（defaultOn）+ 守护进程体检/首提醒标记
projects.conf                                     旧清单，只在 plan.json 缺失时作迁移来源
SCOPE.md                 功能清单 × 需求口径（现状/差距/明确不做）
pi-auto                  唯一公开 CLI（pi-orch / pi-ctl / pi-run / pi-ops / nudge.sh 是兼容 shim）
pi-auto-daemon           systemd 唯一常驻进程：启动先 sync，之后每 60s 一次
lib.sh                   共享判据：slug/会话/状态/retired/plan/tmux/代理/网关
agent-wrapper.sh         会话里的 pi 入口：PATH/node 兜底 + 钉死 --session-id
extensions/pi-auto.ts    会话内 idle 轻推 + 交接提醒 + auto_timer/auto_bg + error 轻推（不 loop）
prompt.md                首条指令（只声明无人值守 + 指到 AGENTS.md/技能）
systemd/pi-auto.service  单元模板（实际安装在 ~/.config/systemd/user/）
test/                    node 单测 + lib.sh shell 门禁
scripts/                 本服务自用的小工具（residual.sh / trim-logs.sh）（scripts/trim-logs.sh 只是 `pi_trim_logs` 的手动入口）（预算类工具已迁出 pi 生态：~/host-budget，入口 host-load/build-slot/mem-slot）
logs/                    runner.log / alerts.log / <会话>.log；archive/ = 轮转归档
```

### 两个状态根：别把 override 名字串用

| 变量 | 默认 | 管什么 | 谁在用 |
|---|---|---|---|
| `PI_AUTO_AGENT_STATE` | `<agentDir>/state/auto` | **共享状态根**：`session-<pid>.json` / `retired/` / `plan.json` / `timers/` / `bg/` / `audit.log` | bash（`lib.sh`）与扩展（`src/state.ts:autoRoot()`）同名同义 |
| `PI_AUTO_STATE_DIR` | `${XDG_STATE_HOME:-~/.local/state}/pi-auto` | **CLI 运行态/日志根**：`pi_state_file`（`sid.*`）、`.locks/`、`night/`、`logs/` | 只该 bash/daemon 侧用；**不影响** plan/session/timers（否则调扩展写 `$PI_AUTO_STATE_DIR`、daemon 扫 `$PI_AUTO_AGENT_STATE`，两边互相看不到） |
| `PI_AUTO_PLAN_FILE` | `$PI_AUTO_AGENT_STATE/plan.json` | 只换 plan 文件位置 | bash 与扩展同口径 |

信箱根（本仓是写方，读方是 `pi-mailbox`）：`PI_MAILBOX_DIR` > 旧名 `PI_AUTO_MAILBOX_DIR` / `PI_WECHAT_MAILBOX`
（都只作只读别名）> `~/.pi/agent/mailbox`；空串按未设，`~/x` 会展开成 `<home>/x`。
**新配置一律用 `PI_MAILBOX_DIR`** —— 旧名只保证不疼迁移。

`logs/*.log` 是追加型（tmux `pipe-pane >>`），**不轮转就会无限长**（2026-12-05 实测 245 MB）：
`lib.sh:pi_trim_logs` 用「gzip 快照 → 原地截断」（不用 logrotate 的 rename，写者会留在旧 inode），判据 =
>32 MB 或跨天；归档 `logs/archive/` 留 14 天。接线 = **daemon tick 每天跑一次**（`pi_trim_logs_daily`，marker
`state/pi-auto/.trim-<日期>`），不再需要独立的 systemd timer；手动/排障入口 `scripts/trim-logs.sh [--dry-run]`。

## plan.json

```json
{
  "version": 2,
  "today": {
    "date": "2026-12-05",
    "prompt": "今天顺手把 docs-health 清完",
    "hash": "…",
    "deliveredTo": ["pi-plugins"]
  },
  "projects": [
    { "dir": "~/y700-elden", "enabled": true, "prompt": "长期自动化需求（不改就不变）" }
  ],
  "schedules": [
    {
      "id": "sch-20261205-1a2b3c",
      "dir": "/home/xu/repo",
      "mode": "once",
      "at": "2026-12-06T07:40:00+08:00",
      "atEpoch": 1796427600,
      "time": null,
      "prompt": "这单只跑一次：抓 2026-12-06 的样本",
      "enabled": true,
      "createdAt": "2026-12-05T22:10:00+08:00",
      "firedAt": null,
      "lastFiredDay": null,
      "createdBy": "agent"
    }
  ]
}
```

- `enabled: true` 的项目才会被拉起；同一目录只认第一条。
- **前向兼容**：`version > 2` 的 plan.json 只读——`auto_schedule` / `auto_today` 会**拒写**并提示升级插件
  （不会降级重写成 `version: 2` 丢字段）；写回时本版本不认识的**顶层键原样保留**，`version` 不被静默改写。
- `today.prompt` 只当天有效：daemon 每次 tick 发现 `date` 不是今天 → 清空。
- 今日补充的投递去重：`hash` 变化（人改了文案）→ `deliveredTo` 重置，下一次 tick 再投递一次；
  每个项目投递成功后记入 `deliveredTo`，不会反复刷屏。
- 新项目/新会话：首条指令 = `prompt.md` + `【需求】project.prompt` + `【今日补充】today.prompt`。

### 两种 prompt 的生命周期（硬区分）

| 字段 | 类型 | 生命周期 |
|---|---|---|
| `projects[].prompt` | 长期 | 不改就不变；每次拉起都带上 |
| `schedules[].prompt`（`mode: recurring`） | 长期 | 不改就不变；每天到点触发都用它 |
| `schedules[].prompt`（`mode: once`） | 一次性 | **触发即消费**：拉起后条目从 plan.json 删除 |
| `today.prompt` | 一次性 | 当天有效；跨天 tick 自动清空 |

### schedules（到点自动化）

- `mode: once`：`atEpoch` 到点触发一次，随后条目（连同 prompt）从 plan.json 删除 = 消费即清理。
- `mode: recurring`：每天本地 `time`（`HH:MM`）触发一次；`lastFiredDay` 记当天已触发，prompt 长期保留。
- **迟到窗口**（`PI_AUTO_SCHED_SLACK_MIN`，默认 90 分钟）：到点后超过这么久才被一次 tick 看到，
  就**不算这轮的任务**，改标成「错过」——`missedAt` 落盘 + `alerts.log` 记一条，once 同时 `enabled:false`
  但**条目保留**（`pi-auto schedule list` 里显示「错过」），recurring 只记当天已过。
  为什么：原来的判据是「现在 >= 时点」，机器 22:00 才开机也会立刻跑 07:40 的晨间任务；
  once 错过的条目会被几天后的一次开机突然炸出来（实测「莫名其妙被唤起」）。
  重新 `on` 会清掉「错过」并把已过去的一次性条目重新起算（否则一开就又是错过）。
- **投递件带时间语义**：触发时投进去的不是光秃秃的任务文本，而是
  `【pi-auto 预约】2026-12-06 07:41 触发：每天 07:40 的预约（晚到 1 分钟，recurring）。以下是这次预约要干的活：`
  ＋原任务正文。会话因此能分清「这是预约带来的活」「准点还是晚到」，而不是把一句无头无尾的话当成人的新指令。
- 触发时会把目录**临时**放进 `projects`（`until=今天` + `oneoff:true`，跨天由 tick 删除）——
  这样当天崩溃/断流仍由服务续接，而不会把「预约」变成「永久开启」。
  已有长期条目但被 `enabled:false` 关着的，触发当天打开、跨天自动关回（`schedRevive`）。
- 触发**会清掉该目录当天的 `retired`**（预约就是重新授权开工）。
- 并发：daemon/CLI 与扩展都写 plan.json，统一用 `<plan>.lockdir`（mkdir 原子 + pid 判活）互斥，
  写入一律临时文件 + rename。

## 给 agent 的入口（一）：`auto_today`（今日补充，默认只写本项目）

`auto_today` 是 agent 写 `today.prompt` 的唯一通道，**作用域默认 = 调用时的会话 cwd**：

```js
auto_today({ action: "set", text: "今天把这批样本收掉" })         // 只给本项目（默认）
auto_today({ action: "set", text: "…", dir: "/home/x/repo-b" })   // 跨项目：第一次只警告
auto_today({ action: "set", text: "…", all: true })               // 广播：同样要两次
auto_today({ action: "show" })                                    // 看当前补充 + 作用域 + 已投递
auto_today({ action: "clear" })                                   // 清空（覆盖别人的也要两次）
```

写盘闸门（防 agent 搞乱，`checkTodayWrite` 纯函数 + 单测）：

| 情形 | 第一次调用 | 第二次同参数（10 分钟内） |
|---|---|---|
| `dir` 省略 / = cwd | 直接生效 | — |
| `dir` 是别的项目 | `isError` + 说明，**不落盘** | 生效 |
| `all: true`（广播） | `isError` + 说明，不落盘 | 生效 |
| 会覆盖别人当天的补充（即使写本项目） | `isError` + 说明，不落盘 | 生效 |

- 确认按 `作用域 + 全文` 绑定：改一个字就要重新确认；状态在会话内存里，不跨进程。
- hash 与 CLI 同口径：`sha1(prompt + "\n" + dir)`（`todayHash` / `pi_plan_today_hash` 互测）。
- 写成功会按 CLI 语义清掉作用域内 enabled 项目的 `retired/`，并重置 `deliveredTo` 让 daemon 下一 tick 投递。
- 需要「多个项目各自的任务」用 `auto_schedule`（每条带 `dir`），不要用广播的今日补充代替。

## 给 agent 的入口（二）：`auto_schedule`

`extensions/pi-auto.ts` 注册工具 `auto_schedule`（描述/`promptGuidelines` 里写了调用口径，agent 自己会用）：

```js
// 明天 07:40 干一次，干完这条 prompt 自动清理
auto_schedule({ action: "add", mode: "once", when: "明天 07:40", prompt: "抓 12-06 的样本并归档" })

// 每天 07:40 都干，prompt 长期保留（不改就不变）
auto_schedule({ action: "add", mode: "recurring", when: "每天 07:40", prompt: "跑每日回归" })

auto_schedule({ action: "list" })                       // 看现存预约
auto_schedule({ action: "off", id: "sch-…" })          // 暂停
auto_schedule({ action: "cancel", id: "sch-…" })        // 取消（id:"all" 清空）
```

- `when` 由插件自己解析（不依赖 `date`）：`明天 07:40` / `明早七点` / `2026-12-06 07:40` /
  `07:40`（今天已过点 ⇒ 明天）/ `+90m` / `每天 07:40` / `daily 07:40`。
- 只写 plan.json，**不影响当前会话**（`auto_switch` 管 idle 轻推，预约管排班；两者正交）。
- 落地时不需要装 systemd timer：daemon 每 60s 扫一次 `schedules`。

## idle 轻推（不做 loop）

口径：**不要「消息刚结束就把 agent 唤醒」的无节制续轮**。`agent_before_settle` 不再 `continue: true`；
客户端每次 settle 只排一个 **idle watchdog**，到点（真的 idle 了）才经 pi-mailbox 递一条：

| 参数 | 默认 | 含义 |
|---|---|---|
| `PI_AUTO_IDLE_NUDGE` | `5m` | 第一次 idle 等多久（`90s` / `25m` / `0`=`off` 关掉） |
| `PI_AUTO_IDLE_NUDGE_MAX` | `3` | 每个会话**每天**最多推几次（间隔 ×3 退避：5m / 15m / 45m） |

- 有排着的 `auto_timer` / `auto_bg` ⇒ 不排 idle（等到点那次唤醒就行，audit `timer-wait`）。
- 交接提醒优先于 idle 轻推（两个不叠着发）。
- 次数用尽就闭嘴（audit `idle-exhausted`）；计时器到点 / 后台命令结束 / 人重新 `auto_switch on` ⇒ 当天预算归零。
- 投递一律写 `~/.pi/agent/mailbox/inbox/<pid>/`（`PI_MAILBOX_DIR` 可改根；注入由 `pi-mailbox` 完成，本仓不实现）。
- audit 关键字：`idle-armed` / `idle-nudge` / `idle-exhausted` / `idle-off` / `idle-skip` / `idle-reset`。

## 交接线：上下文 30–40% 且本轮 idle ⇒ 交给下一轮

「全天候 agent」的前提是**一个 agent 做完本轮把活交给下一轮**，而不是一路干到 80% 再崩。判据在
`agent_before_settle`（本轮真的 idle）：

| 场景 | 行为 |
|---|---|
| 无人值守会话（keepAlive） | 经 mailbox 发一条**交接提醒**（stage 1）；提醒过一次还没交接 ⇒ stage 2 升级口径（本会话只做交接）。不 `continue`，接不接交接由 agent 决定 |
| 手开会话 | 只 `ui.notify` 提一句（不注入消息、不触发新一轮），同一条线只提一次 |
| `PI_AUTO_HANDOFF=auto`（opt-in） | 插件按仓内事实拼 mechanical brief，settle 后**直接派 `/handoff-new`**，不需要模型再跑一轮 |

- 阈值：默认 **35%**（`PI_AUTO_HANDOFF_AT=35`），读数用 `ctx.getContextUsage()`（与 footer/`context_usage` 同源）；
  读数未知（刚压缩完）就什么都不做。回落到「阈值 −5」以下自动重新武装（audit `handoff-rearm`）。
- `PI_AUTO_HANDOFF=off` 关掉；`remind`（默认）由模型写 brief，`auto` 由插件写 brief（要求 settings 里已装
  `pi-agent-handoff`，否则自动退回 `remind`）。
- 冷却：10 分钟内不重复发交接（`PI_AUTO_HANDOFF_COOLDOWN_MS=0` 关掉）——防阈值低于新会话基线时的乒乓。
- audit 关键字：`handoff-notify` / `handoff-nudge` / `handoff-rearm` / `handoff-cooldown` / `handoff-auto-pending` / `handoff-auto`。
- 边界：交接由 `pi-agent-handoff` 完成会话替换（TUI-only）；opencode 形态的 `--mode json` 会话不会被交接。

## 会话完成 ≠ 项目完成：`auto_switch({action:"handoff"})`（0.11.0 起）

一个会话把**自己这一批**干完了（预算内该调的批次做完了 / 剩下的全要人），按完成语义它该收工；
但 `off` 会把目录 retire 掉、当晚不再拉起，而项目其实还有不依赖人的待办。反过来逼它「再找点活」
就是把一个会话当无限流水线，上下文会烂。于是有第三个出口：

```js
auto_switch({ action: "handoff",
  done: "lane A/B 收口，gate --all 绿；§540-G 复核 APPROVE",
  todo: "docs/TODO.md §一 三条不依赖人（aarch64 base≥50 那两项卡上游，不要再试）",
  human: "12-09 四项 ping 需用户解发信频率政策" })
```

- 效果：keepAlive 保持 on、**不 retire**，本轮 settle 时派 `/handoff-new <brief>`；新会话第一条消息就是那份 brief。
  （口径：换会话时跨会话的账从 `session-<pid>.json` 回灌，但 `keepAlive` 只在状态文件还在时回灌——
  真 `off` 会在 `session_shutdown` 删掉它，那时 `keepAlive` 由 `initialKeepAlive()` 重算（默认 on）。）
- brief 含「已完成（**不要重做**）」+ 当天早先批次累计 +「项目剩余（先核实）」+ 指针 + git log/status，
  并明确要求新会话**第一件事核实剩余是否还在**，已无活就 `off` 且不再交棒。
- 降级：手开会话（换窗口归人决定，提示用 `session_handoff`）、没装 pi-agent-handoff、`PI_AUTO_RENEW_MAX=0`、
  设了正数上限且当天用尽、距上次 <60s ⇒ 一律退化成正常 `off`（audit `renew-degraded`），不会空转交接。
- 次数上限默认**不限制**（`PI_AUTO_RENEW_MAX=-1`；`0` 关掉自动交棒；`N>0` 每天 N 次）。
- **进程先死也有兜底**：宣布交棒后、`/handoff-new` 发出前会话就没了（kill/崩溃/重启）时，daemon 下一个 tick
  拉起同一目录，并把「上一批已完成（不要重做）」+ 指针 + 「先核实剩余」拼成首条 prompt（`lib.sh: pi_renew_pending`）。
- **活着但停滞也有兜底**：pid 还在、状态文件却没有推进（`updatedAt`＝最后一次活动写盘，含工具开始
  `tool_execution_start`，停住 ≥ `PI_AUTO_RENEW_STALL_MIN`，默认 10 分钟、
  `0` 关）⇒ 交棒其实没发生（被拒/被取消，而这一轮的计时器/信箱/idle 都撤了）。daemon 下一个 tick 经 pi-mailbox
  递一条 nudge，要它重试 `auto_switch({action:"handoff"})` 或直接 `off`；同一份状态只递一次（`renewNudgeAt`，
  `lib.sh: pi_renew_stall_nudge`）。pid 已死那支不变。
- 与上下文 35% 那条交接线的区别：那条是**被迫交接**（上下文要满），这条是**批次完成交接**（活干完了）。

## 给 agent 的入口（三）：`auto_timer` / `auto_bg`（等东西，但不空转）

2026-12-05 之前的口径是「等 CI/跑批就在轮内 `bash sleep 1500`」。limbus 那轮的真机批实证了代价：
113 min 的会话里 110 min 是 `sleep`，一次 abort（用户登录后关掉 pane）整轮就白等，什么都没落地。
现在给两个**调完就结束本轮**的入口，等的东西好了再由 pi-mailbox 把会话叫起来：

```js
// 按钟点：25 分钟后叫醒我，去看批进度
auto_timer({ action: "set", after: "25m", note: "看 perf-stats 的 actions/ocr 计数" })
auto_timer({ action: "list" })                 // 本会话排着的计时器
auto_timer({ action: "cancel", id: "tm-…" })   // 取消（id:"all" 清空）

// 按「命令真的结束」：跑一条长命令，结束时带 rc + 日志尾叫醒我
auto_bg({ action: "run", command: "timeout -k 60 9600 bash tools/aacl-run.sh tools/run-aalc-mirror.py --minutes 150" })
auto_bg({ action: "list" })                    // 本会话的后台命令（running / rc=N）
auto_bg({ action: "tail", id: "bg-…" })        // 看日志尾
auto_bg({ action: "cancel", id: "bg-…" })      // 杀整个进程组
```

- `auto_timer`：只吃相对时长（`25m` / `90s` / `2h` / `150分钟`，上限 7 天），落
  `state/auto/timers/<pid>.json`；有计时器/后台命令时 settle 不排 idle 轻推（audit `timer-wait`），
  到点写一条 pi-mailbox 消息（audit `timer-fired`）。跨天/跨进程开工仍用 `auto_schedule`。
- **同 cwd 只留一个待响计时器（0.10.0 起）**：`set` 默认替换本 cwd 之前的计时器（audit `timer-superseded`），
  要并存写 `stack: true`。理由（2026-12-05 实测两例：y700-elden 6 条 / lobcorp 若干条）：
  一轮里每到 checkpoint 就再排一个、旧条目没人撤 ⇒ dueAt 挤在十几分钟内，同一件收口活被叫 4 次。
- **到点消息有保鲜期**：计时器消息 `expiresAt = 到点 + 20 min`（`TIMER_STALE_MS`）。会话忙完一整轮、
  或已 off 时，超过保鲜期的旧指令由 pi-mailbox 扣下（`mailbox/logs/expired.log`），不再醒来重做一遍。
- **`auto_switch off` 是完整收工信号**：撤掉本会话所有待响计时器 + 扣下信箱里未投递的 pi-auto 消息
  （audit `off-cleared`）。只关 keepAlive 不够——已 fired 的消息躺在 `inbox/<pid>/` 里，off 之后照样叫醒。
- `auto_bg`：`/bin/bash -c` 起**脱离会话**的进程（`detached`，pi 退出不影响它），stdout/stderr 进
  `state/auto/bg/<id>/out.log`，包一层子 shell 保证命令自己 `exit N`/`set -e` 也能拿到 rc；
  会话内每 5 s 轮询 rc 文件（`PI_AUTO_BG_POLL_MS` 可调），落盘即叫醒（audit `bg-done`）。
- 边界（诚实写清楚）：两个都依赖**会话进程活着**——会话被 kill/`q` 掉，唤醒就没了（命令照样跑完），
  那种场景用 `auto_schedule` 预约到点回收；子代理进程不加载本插件，也就没有这两个工具。

CLI（人用，等价入口）：

```bash
pi-auto schedule list                          # 现存预约（id/模式/时点/目录/任务）
pi-auto schedule once "明天 07:40" "任务…"      # 一次性：触发后 prompt 自动清理
pi-auto schedule daily "07:40" "任务…"         # 每天：prompt 长期保留
pi-auto schedule rm <id>|--all                 # 取消
pi-auto schedule on|off <id>                   # 暂停/恢复
```

### 计时器的人侧入口（除了 agent 的 `auto_timer`）

```bash
# TUI（会话内直接敲）
/timer 25m 看批进度        # 排一个 25 分钟后的唤醒
/timer list               # 本会话排着的计时器
/timer cancel <id>|all

# CLI（可从任何地方对该目录的活会话排）
pi-auto timer set 25m "看批进度" [-C 目录]
pi-auto timer list [-C 目录]
pi-auto timer cancel <id>|all [-C 目录]
```

- 底栏状态段（`ctx.ui.setStatus`）：`auto on #12 tm2@15:06 bg1` = 开关 on、本会话本轮计数 12、
  2 个计时器中最早 15:06 到点、1 条后台命令在跑；取消/到点/命令结束会立刻刷新（不需要手动看）。
- 协议：`/timer` 与 CLI **不**直接改 `timers/<pid>.json`（那是会话插件独占的权威列表），只往
  `timers/req/<pid>/` 丢请求文件（tmp+rename），插件 ~3s 轮询合并（`PI_AUTO_TIMER_POLL_MS`）——无锁、不抢写。
- CLI 靠 `session-<pid>.json` 找到该目录活着的会话 pid；找不到就报错（会话内计时器跟进程走，跨进程请用 `schedule`）。
- 会话被 kill 就没人收请求（到点的唤醒也没了）；这种场景用 `auto_schedule`。

## plan（项目清单 / 当日补充）

```bash
pi-auto plan                 # $EDITOR 打开 plan.json
pi-auto plan list            # 开关/目录/需求 + 今日补充与作用域
pi-auto plan today -C <目录> "…"  # 设今天的补充，只投给该项目的会话（明天自动清空）
pi-auto plan today --all "…"     # 广播给所有 enabled 项目（慎用）
pi-auto plan today ""        # 提前清空
```

> 2026-12-05 事故：`today.prompt` 原来是全局字段，单个项目的当日简报会被投进所有 enabled 会话
> （limbus 的跑批简报跑到 y700-elden）。所以 `plan today` 现在必须显式给作用域：
> `-C <目录>` 或 `--all`；不给就报用法并退出 2。手工编辑 plan.json 时同义字段是 `today.dir`。

## 定时/延迟条目

> 2026-12-05 起优先用 `schedules`（`auto_schedule` / `pi-auto schedule`）——不用手写 JSON，也不用装 timer。
> 下面是 schedules 出现之前的手工做法，仅作历史与回滚参考。

daemon **没有**夜间时段门禁（见下节最后一条），`retired/` 也只按**天**失效 ⇒ 想让某仓「明早才开始」，
不能在 plan.json 里直接 `enabled: true`（一过 00:00 就会被拉起 = 今晚）。已定的做法：

**第一选择是内置预约，不是 systemd timer**（2026-12-06 起）：

```bash
pi-auto schedule once "明天 07:40" "按当日简报跑批；先 pi-auto plan today -C <目录> '…'"   # 或 agent 用 auto_schedule
```

预约到点会：打开该目录（缺条目就加今天到期的临时条目）→ 清 retired → 用带时间语义的消息拉起会话；
`once` 触发即删，迟到超过 `PI_AUTO_SCHED_SLACK_MIN`（默认 90 min）只记「错过」不乱跑。详见「预约」一节。

历史例子（limbus-auto 2026-12-05 07:40 真机跑批）：当时用一次性 systemd timer + `scripts/limbus-morning.sh`
（日期守卫 → 只读体检 → 开 `enabled` → 写 `today.prompt` → `pi-auto on`）+ `limbus-morning-brief.md`。
该批已跑完，**unit 模板 2026-12-06 已从 `systemd/` 删除**（`pi-auto service install` 会顺手 disable/移走旧副本）；
脚本与简报留在 `scripts/` 只作参考，不要再用这套路线。

## 服务行为（唯一循环）

```text
systemd --user pi-auto.service
  └─ pi-auto-daemon
       ├─ 启动：apply runtime/proxy + 踢一次模型网关 + systemd-notify --ready
       └─ 每 60s：systemd-notify WATCHDOG=1 → pi-auto sync
            ├─ plan 跨天清理 / hash 同步 / 过期临时项目条目清理
            ├─ 预约（schedules）到点的：打开目录 → 清 retired → 用一次性 prompt 拉起 →
            │    once 删条目 / recurring 记 lastFiredDay
            ├─ 对每个 enabled 目录：
            │    live?          → 只补投今日补充（mailbox）
            │    有用户手开 pi?  → 跳过（用户优先）
            │    有托管 pi?      → 跳过
            │    retired 今天?   → 跳过
            │    网关健康?       → 不健康就下一 tick 重试
            │    今天已拉起 6 次? → 跳过并告警（防 fork 风暴）
            │    否则            → 拿目录锁（flock fd 9，双检活会话）→ tmux new-session pi-auto-<slug> + 新 session id
            ├─ 夜间提醒（默认 23:30，PI_AUTO_NIGHT_REMIND；只提醒不落盘/不关会话，每目录每天一次）
            ├─ 日志轮转（每天一次，pi_trim_logs_daily；不用独立 timer）
            └─ 清理过期状态
```

- **拉起互斥**：daemon tick 与人工 `pi-auto sync` 可能同时判「没有活会话」。要拉起时按目录拿 `flock`
  （`state/pi-auto/.locks/launch-<slug>.lock`），拿到后**再查一次**活会话；tmux 起来时用 `9>&-` 不继承锁 fd
  （否则拉起方暴毙会让常驻的 tmux server 占着锁，之后静默不再拉起）。
- **自监控**：`WatchdogSec=300` + 每 tick `WATCHDOG=1`，tick 循环卡死（tmux 挂死等）会被 systemd 杀掉重启；
  `StartLimitBurst=5/300s` 防「缺 jq 之类硬故障每 30s 重启」的循环。

- 「没有 agent 实例」的判据是 tmux 会话是否存在且 pane 未死；旧名 `boot-<slug>` 也认。
- 拉起后进程自己退出（崩溃/断流/手动 quit）→ 下一 tick 会再拉起；成功跑到 agent `auto_switch off` →
  扩展写 `retired/<slug>.json`，当天不再拉起，跨天自动恢复。
- 不设夜间时段门禁、不观察桌面登录：服务只服从 `plan.json` 和「用户优先」这一条。
- **夜间提醒**（`PI_AUTO_NIGHT_REMIND=23:30`，空/`0`/off 关）：到点给 enabled 且今天未 retired、
  且有活会话的目录发一条「该收盘」提醒（mailbox）；已收工/无会话的不发；marker 在
  `$XDG_STATE_HOME/pi-auto/night/<slug>.<date>`，每天每目录一次。不动 `retired/`、不杀会话、不替 agent 落盘。

## 会话内：`auto_switch` / `auto_schedule` / `auto_timer` / `auto_bg` / 交接线

- 无人值守会话（`PI_AUTO_SESSION_ID` / 兼容 `PI_BOOT_SESSION_ID` / `PI_RUN_DIR`）恒 **on**；
  用户手开会话按 **首装默认值**：**首次安装即默认 on**（不再显示 `auto off`），
  状态落在 `~/.pi/agent/state/auto/config.json` 的 `defaultOn`；`PI_AUTO_DEFAULT_ON=0`（或把该键改成 `false`）
  管回 off。
- 首装体检：`config.json` 不存在的那次会话会写配置并查 `pi-auto.service`（`systemctl --user is-enabled/is-active`）；
  未安装/未启用/没在跑就**提醒一次**（`daemonRemindedAt` 落盘后不再提），底栏常驻 `auto on svc!`；
  体检结果也写进 `daemonOk`，`/auto status` 会带一句修复命令。
- `on`：允许被 **idle 超时轻推**（默认 5m、当天有界）；本轮结束**不**追加草稿、**不** `continue`。
- `off`：唯一收工信号。写 `retired/<slug>.json` 后停；服务当天不再为同一份需求拉起该目录。
- `error`（上游重试耗尽）：延迟 15s/30s/1m/2m/5m 往自己的 mailbox inbox 写一条轻推，**默认最多 3 次**
  （`PI_AUTO_NUDGE_MAX`，0=关；用尽 audit `nudge-exhausted`），`completed` 轮重置计数。
- `aborted`（人按 Esc / 宿主主动 abort）：**不轻推**（audit `nudge-skip`），并作废已排着的错误轻推
  （audit `nudge-cancelled`）。理由：`aborted` 只会由某方主动 abort 产生，最常见就是人按下 Esc ——
  那是「停」的信号，旧行为会把用户的每次中断都变成 15s 后一条「继续推进」。`PI_AUTO_NUDGE_ON_ABORT=1` 恢复旧行为。
- 子代理/async runner 进程（`PI_SUBAGENT_*`、`PI_ASYNC_NATIVE_RUNNER`）直接不参与。

## 常用命令

```bash
pi-auto sync [-n] [--force]   # 手动跑一次服务循环（--force 忽略 retired）
pi-auto list                  # 今天的托管会话（会话/状态/目录）
pi-auto status                # 会话 + enabled 项目 + 今日补充 + 服务状态 + 最近告警
pi-auto run -C ~/repo         # 起/接管一个项目会话
pi-auto msg -C ~/repo "…"     # 通过 mailbox 投递（已在跑才有效）
pi-auto done -C ~/repo        # 当天收工（写 retired + mailbox 通知 agent off）
pi-auto on -C ~/repo          # 取消当天 retired；没在跑就拉起
pi-auto logs pi-auto-<slug>   # tail 会话日志
pi-auto schedule list                       # 预约（agent 用 auto_schedule 工具写同一份文件）
pi-auto timer set 25m "看批" -C ~/repo        # 过 25 分钟叫醒该目录的活会话（人侧计时器）
pi-auto timer list -C ~/repo                 # 它排着的计时器
PI_AUTO_DRY_LAUNCH=1 pi-auto sync           # 干跑：只记「将会拉起谁」，不起 tmux/不连网关
systemctl --user status pi-auto.service
```

旧入口 `pi-orch` / `pi-ctl` / `pi-run` / `pi-ops` / `nudge.sh` 都转发到 `pi-auto`，只保留肌肉记忆；
新代码直接用 `pi-auto`。

## 安装

npm 包：**`pi-auto-unattended`**（命令仍叫 `pi-auto` / `pi-auto-daemon`）。
**加载源只有一处**：看 pi 的 `settings.json` 里 packages 指向哪。本机现状 = 指向本仓（`../../pi-plugins/pi-auto`），
service 的 `ExecStart` 也是本仓路径 ⇒ **改完即生效**，不需要 `npm-pub publish`；npm 包只服务其它机器。
（2026-12-06 清掉过一份残留的 `node_modules/pi-auto-unattended@0.9.4`：两处并存时最容易改错文件。）

```bash
# 1) 插件 + 命令（pi 会自动加载 package.json 里的 pi.extensions）
npm i -g pi-auto-unattended          # 提供 pi-auto / pi-auto-daemon
# 或在 pi 里：pi install npm:pi-auto-unattended

# 2) 服务（用户级 systemd）：把模板的 @EXECSTART@ 换成本机实际路径
pi-auto service install              # = 写 ~/.config/systemd/user/pi-auto.service + enable --now
pi-auto service status | log | uninstall
```

- `pi-mailbox` 是可选依赖：装了才能收 error 轻推与「今日补充」注入（`mailbox-send` 在 `~/.pi/agent/bin/`）。
- 装完第一次开会话：auto **默认就是 on**（`state/auto/config.json` 的 `defaultOn=true`）；
  若守护进程还没装/没启/没跑，那一次会弹一条首装提醒并写盘，之后不再提醒（底栏 `auto on svc!` 常驻提醒）。

![first run](docs/first-run.png)

*实机截图：首次安装且守护进程缺位 —— 只提醒一次的警告 + 底栏 `auto on svc!` + `/auto status` 带修复命令。*
- npm 安装时日志落 `$XDG_STATE_HOME/pi-auto/logs`（不会写进 `node_modules`）；仓内直跑仍用仓内 `logs/`。
- 从仓路径切到 npm 包（或反过来）时，`plan.json` / `retired/` / `~/.local/state/pi-auto/` 都不变；
  重跑 `pi-auto service install` 把 `ExecStart` 改到新路径即可（同时会清掉退役的 trim-logs / limbus-morning unit）。
- 网关依赖不是写死的：`PI_AUTO_GATEWAY_UNIT=litellm-proxy.service`（默认）决定 unit 里的 `After/Wants`；
  `PI_AUTO_GATEWAY_UNIT=`（空）/`off` = 不写依赖。守护进程 unit 名可用 `PI_AUTO_DAEMON_UNIT` 覆盖（底栏体检口径）。
- 自监控：unit 带 `WatchdogSec=300`（daemon 每 tick `systemd-notify WATCHDOG=1`）+ `StartLimitBurst=5/300s`
  —— tick 循环卡死会被重启；缺 jq 这类硬故障会进 `failed` 而不是无限重启。

仓内安装（本机现状，仍可用）：

```bash
ln -sfn ~/pi-plugins/pi-auto ~/.pi/boot-agents        # 兼容旧路径引用
pi-auto service install                               # 或手抄 systemd/pi-auto.service
```

## 测试（仓库门禁）

```bash
cd ~/pi-plugins/pi-auto
npm run validate                # = node 单测 + lib.sh/schedule shell 门禁 + import check + pack --dry-run
# 分开跑：
node --test 'test/*.test.mjs'   # 不 loop/idle 轻推与上限/retired/mailbox 轻推/auto_schedule 与 when 解析/auto_timer（含 /timer 与 CLI 请求）/auto_bg/交接线/夜间提醒
bash test/lib.test.sh           # plan/retired/slug/prompt/预约判据
bash test/schedule.test.sh      # 预约端到端（dry-launch：once 消费即清理 / recurring 保留 prompt）
```

## 退役清单（2026-12-05）

- `watchdog.sh`、`wrapup.sh`、`nightly.json`、`extensions/nightly.ts`、`scripts/gate-nightly.sh`：
  夜间收尾/10min 续接/wake 登记不再存在。
- `pi-boot-agents.service` / `pi-boot-agents-watchdog.{service,timer}` / `pi-nightly-wrapup.{service,timer}` /
  `pi-limbus-morning.{service,timer}`（仓内模板 2026-12-06 已删）：已 disable，2026-12-05 已从 `~/.config/systemd/user/` 移出并归档到
  `~/pi-plugins/archive/systemd/`（`daemon-reload` 后 `list-unit-files 'pi-*'` 只剩 pi-auto/pi-hub/pi-web*/pi-wechat-gateway）；
  不要再 enable。
- `pi-agents-cron.{service,timer}`（agents-cron 0.18.2 的定时驱动）：2026-12-05 评估结束、**不采用**，
  已 `disable --now` 并从 `~/.config/systemd/user/` 移出到 `~/pi-plugins/archive/systemd/`；
  任务与 run 记录、评估舱 `~/pi-orch-lab` 一并归档到 `~/archive/agents-cron-eval-20261205/`。
  结论与理由见 `ARCHIVED.md`「评估后不采用」。
- 自动化的定时语义只保留本仓 `schedules`（`once` / 每天固定时刻 `recurring`）；**不引入 interval（每 N 分钟）语义**，
  这类需求由外部 cron 或手动触发解决，本仓不接管。
- 旧状态目录 `~/.local/state/pi-boot-agents`、`~/.pi/agent/state/nightly` 不再读取；
  新状态在 `~/.local/state/pi-auto` 与 `~/.pi/agent/state/auto`。

## 与其他自研插件的关系（2026-12-05 修正）

- 本仓只覆盖**无人值守持续自动化**：服务/plan.json、会话内续轮（`auto_switch`）、error 轻推、构建与内存槽位。
- 其余自研插件各有独立功能与语义，**不并入本仓**，各自保留独立 GitHub 仓与独立 git 工作区：
  `pi-agent-handoff`、`pi-wechat-gateway`、`pi-context-readout`、`pi-file-write-guard`、`pi-review-chain`、
  `pi-sub-view`、`pi-session-lock`、`pi-mailbox`、`pi-web-search-local`、`pi-firefox-browser-prompt`。
- 本仓通过**文件契约**（mailbox inbox）用 `pi-mailbox`，是调用方而不是宿主，不持有其源码。
- 上游 fork（`pi-archimedes`、`pi-subagents`）仍保留原 fork 仓以便跟上游/提 PR。
