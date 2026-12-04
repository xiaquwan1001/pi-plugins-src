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

- 扩展与服务只通过文件契约通信：`session-<pid>.json`（开关/轮次）、`retired/<slug>.json`（当天收工）、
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
  "today": {
    "date": "2026-12-05",
    "prompt": "今天顺手把 docs-health 清完",
    "hash": "…",
    "deliveredTo": ["pi-plugins"]
  },
  "projects": [
    { "dir": "~/y700-elden", "enabled": true, "prompt": "常驻额外内容（可空）" }
  ]
}
```

- `enabled: true` 的项目才会被拉起；同一目录只认第一条。
- `today.prompt` 只当天有效：daemon 每次 tick 发现 `date` 不是今天 → 清空。
- 今日补充的投递去重：`hash` 变化（人改了文案）→ `deliveredTo` 重置，下一次 tick 再投递一次；
  每个项目投递成功后记入 `deliveredTo`，不会反复刷屏。
- 新项目/新会话：首条指令 = `prompt.md` + `【需求】project.prompt` + `【今日补充】today.prompt`。

CLI：

```bash
pi-auto plan                 # $EDITOR 打开 plan.json
pi-auto plan list            # 开关/目录/需求 + 今日补充
pi-auto plan today "…"       # 设今天的补充（明天自动清空；同时清掉 enabled 项目的 retired）
pi-auto plan today ""        # 提前清空
```

## 定时/延迟条目（2026-12-05 起）

daemon **没有**夜间时段门禁（见下节最后一条），`retired/` 也只按**天**失效 ⇒ 想让某仓「明早才开始」，
不能在 plan.json 里直接 `enabled: true`（一过 00:00 就会被拉起 = 今晚）。已定的做法：

1. plan.json 里照常写条目与 `prompt`（常驻需求），但 `enabled: false`；
2. 装**一次性** systemd user timer（`OnCalendar=<日期> <时刻>` + `Persistent=true`，不要用 `*-*-*` 每天），
   到点跑一个脚本：`enabled=true` → `pi-auto plan today "<当日简报>"` → `pi-auto on -C <目录>`。

现成例子（limbus-auto 真机跑批，2026-12-05 07:40）：

| 文件 | 作用 |
|---|---|
| `scripts/limbus-morning.sh` | 日期守卫（只服务 2026-12-05）→ `limbus-boot.sh --status` 只读体检 → 开 `enabled` → 写 `today.prompt` → `pi-auto on` |
| `scripts/limbus-morning-brief.md` | 当日简报正文（前置/主任务/要收的样本/批尾三件套） |
| `systemd/pi-limbus-morning.{service,timer}` | 模板；实际装到 `~/.config/systemd/user/`（已 enable，`list-timers` 可见 NEXT） |
| 日志 | `~/.local/state/pi-auto/limbus-morning.log` |

判据（明早核）：`systemctl --user list-timers pi-limbus-morning.timer` 的 LAST 非空 + 上述日志尾行
`==== limbus-morning 结束` + `pi-auto list` 出现 `pi-auto-limbus-auto`。

## 服务行为（唯一循环）

```text
systemd --user pi-auto.service
  └─ pi-auto-daemon
       ├─ 启动：apply runtime/proxy + 踢一次模型网关
       └─ 每 60s：pi-auto sync
            ├─ plan 跨天清理 / hash 同步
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

## 会话内：`auto_switch`

- 无人值守会话（`PI_AUTO_SESSION_ID` / 兼容 `PI_BOOT_SESSION_ID` / `PI_RUN_DIR`）默认 **on**；
  用户手开会话默认 **off**（不许静默自己续轮）。
- `on`：本轮结束后在 `agent_before_settle` 追加一条续轮草稿并 `continue: true`，**无轮次上限**。
- `off`：唯一收工信号。写 `retired/<slug>.json` 后停；服务当天不再拉起。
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
systemctl --user status pi-auto.service
```

旧入口 `pi-orch` / `pi-ctl` / `pi-run` / `pi-ops` / `nudge.sh` 都转发到 `pi-auto`，只保留肌肉记忆；
新代码直接用 `pi-auto`。

## 安装 / 测试

```bash
ln -sfn ~/pi-plugins/pi-auto ~/.pi/boot-agents        # 兼容旧路径引用
cp ~/pi-plugins/pi-auto/systemd/pi-auto.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now pi-auto.service

cd ~/pi-plugins/pi-auto
node --test 'test/*.test.mjs'   # 扩展单测（开关/续轮/retired/mailbox 轻推）
bash ~/.pi/boot-agents/test/lib.test.sh   # plan/retired/slug/prompt 的 shell 门禁
```

## 退役清单（2026-12-05）

- `watchdog.sh`、`wrapup.sh`、`nightly.json`、`extensions/nightly.ts`、`scripts/gate-nightly.sh`：
  夜间收尾/10min 续接/wake 登记不再存在。
- `pi-boot-agents.service` / `pi-boot-agents-watchdog.timer` / `pi-nightly-wrapup.timer`：
  已 disable，单元文件仅作回滚；不要再 enable。
- 旧状态目录 `~/.local/state/pi-boot-agents`、`~/.pi/agent/state/nightly` 不再读取；
  新状态在 `~/.local/state/pi-auto` 与 `~/.pi/agent/state/auto`。

## 与其他自研插件的关系（2026-12-05 修正）

- 本仓只覆盖**无人值守持续自动化**：服务/plan.json、会话内续轮（`auto_switch`）、abort/error 轻推、构建与内存槽位。
- 其余自研插件各有独立功能与语义，**不并入本仓**，各自保留独立 GitHub 仓与独立 git 工作区：
  `pi-agent-handoff`、`pi-wechat-gateway`、`pi-context-meter`、`pi-file-write-guard`、`pi-review-chain`、
  `pi-sub-view`、`pi-session-lock`、`pi-mailbox`、`pi-web-search-local`、`pi-firefox-browser-prompt`、`pi-sessions-index`。
- 本仓通过**文件契约**（mailbox inbox）用 `pi-mailbox`，是调用方而不是宿主，不持有其源码。
- 上游 fork（`pi-archimedes`、`pi-subagents`）仍保留原 fork 仓以便跟上游/提 PR。
