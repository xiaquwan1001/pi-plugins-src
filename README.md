# pi-auto：无人值守项目会话（最小集）

2026-12-05 精简：**只保留三件事**，其余（夜间收尾、watchdog 续接、wrapup、pi-nightly、多入口 shim 逻辑）全部退役。

1. **服务** `pi-auto.service` → `pi-auto-daemon`：开机/常驻读 `plan.json` 里用户选中的项目目录，
   缺 agent 就拉起一个；每个 tick 清掉昨天的「今日补充」，并把今天的补充通过 `pi-mailbox` 注入。
2. **插件** `extensions/pi-auto.ts`：只在会话内做轻推保活——`auto_switch` 开着就在
   `agent_before_settle` 续轮；`aborted`/`error`（上游断流等）改走 mailbox 文件轻推，有界退避。
3. **一条 CLI** `pi-auto`：人用入口（run/msg/done/on/plan/list/status/logs）。

不再有第二个守护进程、第二个 timer、夜间硬截断，也没有「脚本扫进程猜谁在忙」。

## 依赖方向（无环）

```
pi-auto-daemon ──> pi-auto (CLI) ──> lib.sh
agent-wrapper.sh ──> lib.sh
extensions/pi-auto.ts ──> state/auto/*.json   （不 import bash/服务代码）
服务/CLI ──写文件──> pi-mailbox inbox ──读/注入──> 会话
```

- 扩展与服务只通过文件契约通信：`session-<pid>.json`（开关/轮次）、`retired/<slug>.json`（本会话当天收工 + 工单指纹）、
  `audit.log`（审计）。
- 进上下文的话**只有一条通道**：`pi-mailbox`。本仓不实现 `send-keys`，也不自己调 `sendUserMessage`。
- 代理探测仍是单向依赖 `~/bin/lib-proxy.sh`；没有反向调用。

## 文件

```
plan.json（默认 ~/.pi/agent/state/auto/plan.json）  用户选中的项目 + 今日补充
projects.conf                                     旧清单，只在 plan.json 缺失时作迁移来源
pi-auto                  唯一公开 CLI（pi-orch / pi-ctl / pi-run / pi-ops / nudge.sh 是兼容 shim）
pi-auto-daemon           systemd 唯一常驻进程：启动先 sync，之后每 60s 一次
lib.sh                   共享判据：slug/会话/状态/retired/plan/tmux/代理/网关
agent-wrapper.sh         会话里的 pi 入口：PATH/node 兜底 + 钉死 --session-id
extensions/pi-auto.ts    会话内续轮 + abort/error 的 mailbox 轻推
prompt.md                首条指令（只声明无人值守 + 指到 AGENTS.md/技能）
systemd/pi-auto.service  单元模板（实际安装在 ~/.config/systemd/user/）
test/                    node 单测 + lib.sh shell 门禁
residual.sh / scripts/    本服务自用的小工具（预算类工具已迁出 pi 生态：~/host-budget，入口 host-load/build-slot/mem-slot）
logs/                    runner.log / alerts.log / <会话>.log
```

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
- 只写 plan.json，**不影响当前会话**（`auto_switch` 管续轮，预约管排班；两者正交）。
- 落地时不需要装 systemd timer：daemon 每 60s 扫一次 `schedules`。

## 交接线：上下文 30–40% 且本轮 idle ⇒ 交给下一轮

「全天候 agent」的前提是**一个 agent 做完本轮把活交给下一轮**，而不是一路干到 80% 再崩。判据在
`agent_before_settle`（本轮真的 idle）：

| 场景 | 行为 |
|---|---|
| 无人值守会话（keepAlive） | 把「续轮草稿」换成「**交接草稿**」：写自包含 brief + `session_handoff`，新会话接着干（上下文回 ~0）；提醒过一次还没交接 ⇒ 升级口径（本会话只做交接） |
| 手开会话 | 只 `ui.notify` 提一句（不注入消息、不触发新一轮），同一条线只提一次 |
| `PI_AUTO_HANDOFF=auto` | 插件按仓内事实拼 mechanical brief，settle 后**直接派 `/handoff-new`**，不需要模型再跑一轮 |

- 阈值：默认 **35%**（`PI_AUTO_HANDOFF_AT=35`），读数用 `ctx.getContextUsage()`（与 footer/`context_usage` 同源）；
  读数未知（刚压缩完）就什么都不做。回落到「阈值 −5」以下自动重新武装（audit `handoff-rearm`）。
- `PI_AUTO_HANDOFF=off` 关掉；`remind`（默认）由模型写 brief，`auto` 由插件写 brief（要求 settings 里已装
  `pi-agent-handoff`，否则自动退回 `remind`）。
- 冷却：10 分钟内不重复发交接（`PI_AUTO_HANDOFF_COOLDOWN_MS=0` 关掉）——防阈值低于新会话基线时的乒乓。
- audit 关键字：`handoff-notify` / `handoff-remind` / `handoff-rearm` / `handoff-cooldown` / `handoff-auto-pending` / `handoff-auto`。
- 边界：交接由 `pi-agent-handoff` 完成会话替换（TUI-only）；opencode 形态的 `--mode json` 会话不会被交接。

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
  `state/auto/timers/<pid>.json`；排着计时器时 `agent_before_settle` **不空转续轮**（audit `timer-wait`），
  到点写一条 pi-mailbox 消息（audit `timer-fired`）。跨天/跨进程开工仍用 `auto_schedule`。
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

1. plan.json 里照常写条目与 `prompt`（常驻需求），但 `enabled: false`；
2. 装**一次性** systemd user timer（`OnCalendar=<日期> <时刻>` + `Persistent=true`，不要用 `*-*-*` 每天），
   到点跑一个脚本：`enabled=true` → `pi-auto plan today -C <目录> "<当日简报>"` → `pi-auto on -C <目录>`。

现成例子（limbus-auto 真机跑批，2026-12-05 07:40）：

| 文件 | 作用 |
|---|---|
| `scripts/limbus-morning.sh` | 日期守卫（只服务 2026-12-05）→ `limbus-boot.sh --status` 只读体检 → 开 `enabled` → 写 `today.prompt`（`-C` 限定 limbus-auto）→ `pi-auto on` |
| `scripts/limbus-morning-brief.md` | 当日简报正文（前置/主任务/要收的样本/批尾三件套） |
| `systemd/pi-limbus-morning.{service,timer}` | 模板；实际装到 `~/.config/systemd/user/` 的副本已于 2026-12-05 跑完后归档到 `~/pi-plugins/archive/systemd/`（一次性 `OnCalendar=2026-12-05 07:40:00`，已 elapsed），仓里只留模板 |
| 日志 | `~/.local/state/pi-auto/limbus-morning.log` |

判据（2026-12-05 已核）：日志尾行 `==== limbus-morning 结束` + `pi-auto list` 出现 `pi-auto-limbus-auto`
（当时 `systemctl --user list-timers pi-limbus-morning.timer` 也已跑完）。

## 服务行为（唯一循环）

```text
systemd --user pi-auto.service
  └─ pi-auto-daemon
       ├─ 启动：apply runtime/proxy + 踢一次模型网关
       └─ 每 60s：pi-auto sync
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
            │    否则            → tmux new-session pi-auto-<slug> + 新 session id
            └─ 清理过期状态
```

- 「没有 agent 实例」的判据是 tmux 会话是否存在且 pane 未死；旧名 `boot-<slug>` 也认。
- 拉起后进程自己退出（崩溃/断流/手动 quit）→ 下一 tick 会再拉起；成功跑到 agent `auto_switch off` →
  扩展写 `retired/<slug>.json`，当天不再拉起，跨天自动恢复。
- 不设夜间时段门禁、不观察桌面登录：服务只服从 `plan.json` 和「用户优先」这一条。

## 会话内：`auto_switch` / `auto_schedule` / `auto_timer` / `auto_bg` / 交接线

- 无人值守会话（`PI_AUTO_SESSION_ID` / 兼容 `PI_BOOT_SESSION_ID` / `PI_RUN_DIR`）默认 **on**；
  用户手开会话默认 **off**（不许静默自己续轮）。
- `on`：本轮结束后在 `agent_before_settle` 追加一条续轮草稿并 `continue: true`，**无轮次上限**。
- `off`：唯一收工信号。写 `retired/<slug>.json` 后停；服务当天不再为同一份需求拉起该目录。
- `aborted`（Escape/断流）或 `error`（上游重试耗尽）：不做硬续轮，而是延迟 15s/30s/1m/2m/5m
  往自己的 mailbox inbox 写一条轻推；`completed` 轮会重置退避计数。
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
PI_AUTO_DRY_LAUNCH=1 pi-auto sync           # 干跑：只记「将会拉起谁」，不起 tmux/不连网关
systemctl --user status pi-auto.service
```

旧入口 `pi-orch` / `pi-ctl` / `pi-run` / `pi-ops` / `nudge.sh` 都转发到 `pi-auto`，只保留肌肉记忆；
新代码直接用 `pi-auto`。

## 安装

npm 包：**`pi-auto-unattended`**（版本 0.4.0 = latest，2026-12-05 过审；命令仍叫 `pi-auto` / `pi-auto-daemon`）。
本机现状：pi 的 `settings.json` 用 `npm:pi-auto-unattended`（实际加载 `~/.pi/agent/npm/node_modules/pi-auto-unattended/`），
服务 `ExecStart` 也指向该包；本仓是**源码 + 发布源**，改完要 `npm-pub publish` 才生效。

```bash
# 1) 插件 + 命令（pi 会自动加载 package.json 里的 pi.extensions）
npm i -g pi-auto-unattended          # 提供 pi-auto / pi-auto-daemon
# 或在 pi 里：pi install npm:pi-auto-unattended

# 2) 服务（用户级 systemd）：把模板的 @EXECSTART@ 换成本机实际路径
pi-auto service install              # = 写 ~/.config/systemd/user/pi-auto.service + enable --now
pi-auto service status | log | uninstall
```

- `pi-mailbox` 是可选依赖：装了才能收 abort/error 轻推与「今日补充」注入（`mailbox-send` 在 `~/.pi/agent/bin/`）。
- npm 安装时日志落 `$XDG_STATE_HOME/pi-auto/logs`（不会写进 `node_modules`）；仓内直跑仍用仓内 `logs/`。
- 从仓路径升级到 npm 包时，`plan.json` / `retired/` / `~/.local/state/pi-auto/` 都不变；
  重跑 `pi-auto service install` 把 `ExecStart` 改到新路径即可。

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
node --test 'test/*.test.mjs'   # 开关/续轮/retired/mailbox 轻推/auto_schedule 与 when 解析/auto_timer/auto_bg/交接线
bash test/lib.test.sh           # plan/retired/slug/prompt/预约判据
bash test/schedule.test.sh      # 预约端到端（dry-launch：once 消费即清理 / recurring 保留 prompt）
```

## 退役清单（2026-12-05）

- `watchdog.sh`、`wrapup.sh`、`nightly.json`、`extensions/nightly.ts`、`scripts/gate-nightly.sh`：
  夜间收尾/10min 续接/wake 登记不再存在。
- `pi-boot-agents.service` / `pi-boot-agents-watchdog.{service,timer}` / `pi-nightly-wrapup.{service,timer}` /
  `pi-limbus-morning.{service,timer}`：已 disable，2026-12-05 已从 `~/.config/systemd/user/` 移出并归档到
  `~/pi-plugins/archive/systemd/`（`daemon-reload` 后 `list-unit-files 'pi-*'` 只剩 pi-auto/pi-hub/pi-web*/pi-wechat-gateway/pi-agents-cron）；
  不要再 enable。
- 旧状态目录 `~/.local/state/pi-boot-agents`、`~/.pi/agent/state/nightly` 不再读取；
  新状态在 `~/.local/state/pi-auto` 与 `~/.pi/agent/state/auto`。

## 与其他自研插件的关系（2026-12-05 修正）

- 本仓只覆盖**无人值守持续自动化**：服务/plan.json、会话内续轮（`auto_switch`）、abort/error 轻推、构建与内存槽位。
- 其余自研插件各有独立功能与语义，**不并入本仓**，各自保留独立 GitHub 仓与独立 git 工作区：
  `pi-agent-handoff`、`pi-wechat-gateway`、`pi-context-meter`、`pi-file-write-guard`、`pi-review-chain`、
  `pi-sub-view`、`pi-session-lock`、`pi-mailbox`、`pi-web-search-local`、`pi-firefox-browser-prompt`、`pi-sessions-index`。
- 本仓通过**文件契约**（mailbox inbox）用 `pi-mailbox`，是调用方而不是宿主，不持有其源码。
- 上游 fork（`pi-archimedes`、`pi-subagents`）仍保留原 fork 仓以便跟上游/提 PR。
