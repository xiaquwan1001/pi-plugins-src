# boot-agents：总管 agent（早晨自动轮 / 日常手动 / 夜间收尾）

2026-11-11 精简重构。旧版（每项目一个 tmux 会话 + `boot-agents.conf` 配置中心 + 兼容变量映射）
已归档到 `.bak/2026-11-11-simplify/`。**2026-11-19 扩到日常使用**：新增 `--now` 日常模式（`pi-run`）
与 `wrapup.sh` + `pi-nightly-wrapup.timer`（23:00 落盘/通知收尾、23:40 催办、23:59 硬截断）。

## 结构

```
run.sh          开机（用户 manager 起来）跑一次：门禁 → 用户优先 → 网络探测 → 网关保活 → 拉起 boot-home
                日常模式：run.sh --now 跳过时间窗/开机时长/首次判断与「用户优先」观察，随时手动拉起
wrapup.sh       夜间收尾（systemd timer）：23:00 落盘机器态 + 通知各项目收尾，23:40 催办，23:59 截断
watchdog.sh     每 10 分钟：只看 boot-home（死了/会话没了重建续接；**停滞才兜底提示**，定时自检已取消）
nudge.sh        手工给 boot-home 发消息 / --revive 续接 / --done 标记今天收工（定时「该自检了」推送已取消）
must-do.sh      维护「今日必做」清单（run.sh 会把它注入首条指令）
pi-add          must-do.sh 的稳定命令名（~/.local/bin 里的真实脚本；非交互 shell 没有 alias）
pi-run          日常唤起/联系总管的稳定命令名（~/.local/bin；无参=起或接管，带参=发消息/带请求起；
                go=标准口令「继续」，授权续轮）
pi-ops          自动化统一入口（~/.local/bin）：status/go/run/add/sudo/wrapup/sync/logs 转发 + 统一 help
must-do/        按日期放的必做清单：YYYY-MM-DD.md，原样注入，不解析
residual.sh     找「昨晚被打断、没写待办」的会话（home 级 + 项目级），防漏活
agent-wrapper.sh  boot-home 里 pi 的入口：PATH/TMPDIR/node 兜底 + 会话钉死 + pi-guard 包裹
lib.sh          公共探测（PATH、代理、桌面会话、网关健康）
prompt.md       总管 agent 的首条指令（发现活跃项目 → fabric 子代理 → 每轮 grow_loop 自续 → 只剩人工项才收尾）
                §零之二 = 周边资源/设备归属表（模拟器=netease、MDX5T2=P40pro、HA2EXB0E=y700、limbus 不用外设）+ 本机 CPU 缺陷纪律；
                §3.1 = 编排侧运维口径（推送必须 ls-remote 复核、报告丢失去 events.jsonl 捞、resume 优先、3h 上限、切片提交）
                §4.1 = 夜间收尾口径（收到 23:00 消息后怎么通知项目/核验/落盘/停止）
ansi-strip      洗掉 TUI 转义序列，供 tmux pipe-pane 落盘
logs/           runner.log、alerts.log、boot-home.log、home-summary-<日期>.md、nightly-<日期>.md、archive/（轮转后的 gz）
reports/        各轮总管的专项报告（如 prompt-slim-2026-11-15.md）
.bak/           旧版本归档（2026-11-11 重构前的脚本、旧 must-do 备份）
```

### 怎么改「今天/明天要 agent 做什么」（30 秒版）

```bash
pi-add "y700：先把文档入口收敛成一条"   # 追加一条（= ~/.local/bin/pi-add → must-do.sh）
pi-add edit                              # 编辑器里改全文
pi-add                                   # 看「本轮会注入什么」
pi-add date 2026-11-15 edit              # 指定某天
```

- `pi-add` 是**真实可执行**（不是 alias）：早期只有 `~/.bash_aliases` 的 alias，tmux pane / 子代理里的
  非交互 shell 不加载 alias 就用不了，所以 2026-11-15 加了这个 shim（alias 继续保留，等价）。
- 目标日期：12:00 前 = 今天，12:00 后 = 明天（自动）；要覆盖就 `pi-add date <YYYY-MM-DD> ...`。
- 注入规则（run.sh）：**今天 → 前 1/2/3 天，取第一个存在的** `must-do/<日期>.md`，原样拼在
  `prompt.md` + 网络说明之后，并打一行 `must-do：注入 …` 到 runner.log。
  所以「写了任务但当天那轮已跑过/断电」不会丢，下一次早间轮会顺延带上。
- 写任务时**不需要**先把项目查清：只写「目标 + 判据 + 入口指针」，查证是当天 agent 的活
  （2026-11-13 深夜的教训：为了核实每个项目细节，把写 prompt 本身拖没了）。
- `prompt.md` 的 §零 已写明：有【今日必做】块时它优先于「自行挑选项目」，每条都要有结论。

### 为什么要 `residual.sh`（2026-11-14 加的）

仓库里的 `.pi/memory|plans` 只记「已想清楚要做」的待办；**真正被断电/断网掐断的活往往什么都没写**，
只在会话 jsonl 的最后几轮里（还会包括 `$HOME` 级的临时任务，如「给明早 prompt 加必做」）。
今早的总管只按「仓库有没有填待办」筛选，就漏掉了这类活。现 `prompt.md` §一 1.0 把它列为**第一步**：

```bash
~/.pi/boot-agents/residual.sh            # 列出来未收尾会话：判据 = 末条 assistant 不是正常结束/无收尾文字/文件含 NUL
tail -c 20000 <该会话.jsonl>             # 人/agent 看最后几轮，提炼「用户要求 / 做到哪 / 下一条命令」
```

当时的纪律是「当天没做完必须写进明天的 `must-do/`」；**2026-11-15 改为「收尾只报告未完成项」**（用户起来后会逐项目接着做，写进隔天清单反而落后进度、还会重复派已完成的活），
`prompt.md` §四 现在要求把「没做完什么 + 下一条命令/判据」写进汇报与 `home-summary-<日期>.md`；`must-do/<日期>.md` 只由用户手写。

### 自续轮：grow_loop 取代看门狗定时自检（2026-11-17）

旧链路：watchdog 每 10 分钟巡检 → 每 45 分钟往 boot-home 灌一条「该自检了」→ agent 被外部敲醒才继续。
新链路：agent 每轮收尾时自己判断「还剩什么」→ 还有 `local-actionable` 的活就 `grow_loop({after_seconds})` 排下一次唤醒
（等子代理 900–1800s、等外部异步件 ≤3600s、正常 300s）→ 只剩人工/审批/环境门就写 stop proof 停下。

- 依赖包：`pi install npm:@llblab/pi-grow-loop`（`run.sh` 拉起前会检查，缺了写一条 ALERT 但不阻断）。
- 口径与硬停条件：技能 `pi-autonomous-loop`、全局 `AGENTS.md` 规则 15。
- 看门狗角色降级为**兜底**：`RESUME_PROMPT`（pane 死后续接）、90 分钟停滞时的一条提示 + ALERT。
- 想停：`nudge.sh --done`（硬停）或直接在会话里说一句话（input 钩子会清掉待续轮）。

### 今天那轮已经跑过、想让它立刻生效

```bash
~/.pi/boot-agents/nudge.sh --revive "$(cat ~/.pi/boot-agents/must-do/$(date +%F).md)"
```

（watchdog 会自己复活 boot-home；已复活则去掉 `--revive` 直接发。）

没有配置文件。要改行为就改脚本顶部的常量块（`run.sh` / `watchdog.sh` 各一小段）。
彻底停用：`systemctl --user disable --now pi-boot-agents.service pi-boot-agents-watchdog.timer`。

## 一轮完整流程

1. **门禁**（`run.sh`）：时间在 `04:00-12:00`、开机 ≤ 1800s、今天没跑过
   （`~/.local/state/pi-boot-agents/last-run-date`）。放行即落盘，一天一轮；
   要补跑：`run.sh --force`，只打印：`run.sh --dry-run`。单元是 `WantedBy=default.target` + 本用户
   `Linger=yes` ⇒ **开机就起，不等登录**（真正的门禁是「开机 ≤ 30 分钟」）。
2. **用户优先**：已有本用户 wayland/x11 桌面会话 → 本轮不拉起；否则先观察 180s，
   期间你登录桌面就放弃（避免后台 agent 和你抢机器、抢 token）。
3. **网络探测**：探 7890（mihomo/Bettbox）与留作兼容的 7897，端口在听且过一次真数据探针（`generate_204`）
   才设 `HTTP(S)_PROXY`；没有代理则看默认路由是否走 `enx*`
   （= 手机 USB 共享口，由 `hw-usb-tether.timer` 全天候保活 ⇒ 直连外网仍可用）；
   两者都没有才按「只有校园网」处理（清空代理变量，只留 `no_proxy`）。
   结论作为「本轮环境」写进 agent 的首条指令。
4. **网关保活**：踢一脚 `~/litellm/watchdog.sh`，再等 `127.0.0.1:4000/health/liveliness` 健康
   （≤240s）。等不到 → 告警 + 回滚今日标记（晚点还能补跑）。
5. **拉起**：`tmux new-session -d -s boot-home -c ~` 跑 `agent-wrapper.sh --approve`，
   首条指令 = `prompt.md` + 本轮网络说明。日志 `logs/boot-home.log`，
   接管 `tmux attach -t boot-home`。
6. **总管 agent 自己决定跑什么**（`prompt.md`）：按「昨晚活跃 + 还有明确待办」挑 3–4 个仓库
   （排除名单在 `prompt.md` §1.1：`hw-stability`、`bettbox-main`、`PiliPlus`、`coolapk-desktop-dev` 不进自动巡检，仅用户点名时做），
   用 fabric `agents.spawn`（`cwd` 指向各仓库）并行派出去；`maxDepth=2` = 总管下面还有两层（项目代理 depth1、孙代理 depth2），
   派单带 `recursive: true` + `tools` 显式含 `fabric_exec` 才能让项目代理再派孙代理（2026-11-18 订正）。
   一个都不符合就汇报后停下，不凑数。
7. **watchdog**：只认「今天真的拉起过」（`state/home.<日期>`）且未被 `--done` 标记的那一轮。
   会话/pane 死 → 告警 + 续接（有会话就 `respawn-pane`，会话整个没了就 `new-session` 重建；
   成功与失败都计数，各上限 3 次 ⇒ 不再整夜每 10 分钟刷告警；`$HOME` 已有你手开的 pi 就让路）；
   活着 → **只在日志 90 分钟不增长时**告警 + 推一条停滞兜底提示（`NUDGE_FALLBACK_MIN=120` 内不重复）。
   **2026-11-17：定时 45 分钟自检已取消**（`NUDGE_EVERY_MIN=0`），自续轮改由 agent 的 `grow_loop` 负责；
   要回旧行为就把该常量改回 45。

## 常用操作

```bash
pi-run                                   # 日常唤起：起总管；已在跑就接管（= run.sh --now）
pi-run "帮我看下 A 项目"                    # 已在跑=发消息；没在跑=用它当【本次请求】起一个
pi-run go                                # 标准口令「继续」：授权 agent 按 §三/§四 自判续轮或停
pi-sudo probe                            # 免密特权入口（apt/systemctl/run-script…，审计 journalctl -t pi-root）
pi-run --attach                          # 只接管
tmux attach -t boot-home                 # 同上（原命令）
~/.pi/boot-agents/nudge.sh "帮我看看 A 项目"   # 给它补一条消息
~/.pi/boot-agents/nudge.sh --list        # 状态
~/.pi/boot-agents/nudge.sh --done        # 今天收工：kill 会话 + 标记，watchdog 不再复活
~/.pi/boot-agents/run.sh --dry-run       # 只打印会做什么（早晨那一轮的门禁）
~/.pi/boot-agents/wrapup.sh --inventory  # 手动落盘一次机器态（不碰会话）
~/.pi/boot-agents/wrapup.sh --dry-run    # 看夜间收尾会做什么
tail -f ~/.pi/boot-agents/logs/boot-home.log
```

## 日常使用 + 夜间收尾（2026-11-19 新增）

### 日常（不限早晨开机）

原架构只在「04:00–12:00 且开机 ≤30 分钟」那一轮拉起。现在 `run.sh --now`（命令名 `pi-run`）跳过
时间窗/开机时长/首次判断与「用户优先」观察，网络与网关检查照旧；会话名仍是唯一的 `boot-home`，
首条指令多一块【运行模式】日常手动唤起（提醒别重复已完成的话）。

- **不写** `last-run-date`（那是「早晨那一轮已跑过」的标记，日常启动不该吃掉早间轮），
  但照样写 `state/home.<日期>` ⇒ watchdog 也看管日常会话；
- 已在跑就不重复拉起：`pi-run` 无参 = attach，带参数 = `nudge.sh` 发过去（或 `--request` 起会话）。

### 夜间（23:00 / 23:40 / 23:59）

单元：`pi-nightly-wrapup.timer` + `pi-nightly-wrapup.service`（`wrapup.sh --auto`，三段共用一条 ExecStart，
脚本按当前时刻选阶段；关机错过不补跑，`Persistent=false`）。

| 时刻 | 阶段 | 做什么 |
|---|---|---|
| 23:00 | notify | ① 机器态落盘 `logs/nightly-<日期>.md`（uptime/磁盘/网关/活动 pi/tmux/各仓 HEAD+dirty+ahead-behind/未收尾会话/今日必做）② 给 boot-home 发收尾指令（让它 steer 每个项目代理：提交+推送、写 memory/plans、写 home-summary、**不排 grow_loop**）③ 桌面通知 + alerts.log |
| 23:40 | finalize | 还活着就再喊一次「最后一轮，写完 summary 就停」并记 NOTE（已停则只记一笔） |
| 23:59 | hard-stop | 仍未停 → `nudge.sh --done`（kill + `done.<日期>`），并把 `boot-home.log` 尾部落进 nightly（日志仍在增长会额外记 ALERT，说明「还在干活就被截断」） |

要点：

- **只有 boot-home 能通知项目**：项目不是 tmux 会话，而是它下面的 fabric 子代理（`agents.steer/resume`）。
- 没有总管会话时只落盘 + 桌面提醒，**不碰你自己手开的交互 pi 会话**（那是你在用的）。
- 白天手动跑 `wrapup.sh` 是 `preview` 阶段：只落盘，不催不杀。
- 若 23:59 被截断，未写进 memory/summary 的活靠次日早间 `residual.sh` 兜底——成本比当场写高。
- 彻底停用：`systemctl --user disable --now pi-nightly-wrapup.timer`；改时刻表要同时改
  `wrapup.sh` 顶部三个常量与 timer 的三个 `OnCalendar`。

## 已踩的坑（改脚本前先看）

- **会话必须钉死**：`--continue` 取「当前目录最近会话」，会把你手开的交互会话续上并写乱历史
  （2026-11-09 两次事故）。`agent-wrapper.sh` 强制 `--session-id boot-home-<YYYYMMDD>`。
- **systemd 用户单元没有 node/代理**：PATH 由 `lib.sh` 的 `boot_apply_runtime` 补，
  代理由 `boot_apply_proxy` 探测；tmux `respawn-pane` 起的进程继承的是 **tmux server** 的环境，
  所以这些兜底必须写在 wrapper 里。
- **`respawn-pane -k` 之后旧 `pipe-pane` 会变僵尸**（ansi-strip 挂着死 socket，新输出进不去），
  必须重设 pipe-pane。
- **别用相对路径起 wrapper**：`tmux new-session -c <dir>` 先切目录，`./agent-wrapper.sh` 会 127 退出。
- **空转 = 失败**：续接/自检消息都必须带内容，`pi -c` 只恢复上下文、TUI 停在输入框等你。
- **用户杀掉会话未必是崩溃**：`nudge.sh --done` 就是在说「这轮做完了，别复活了」。
- **tmux 会话整个没了 ≠ pane 死了**：`respawn-pane` 对不存在的会话必然非 0（2026-11-14 整夜 8 次
  「续接失败」就是这么来的）。`watchdog.sh` / `nudge.sh --revive` 现在都先 `has-session`，没有就 `new-session`。
- **pi-guard 是跨仓依赖**：`~/.local/bin/pi-guard` → `~/hw-stability/scripts/guard/pi-guard.sh`，
  而 hw-stability 已不在早间巡检范围。该链断了 wrapper 会退回直接跑 pi（无崩溃续接）**并写一条 ALERT**。
- **日志会无限长**：`boot-home.log` 无上限（2026-11-15 时 26MB/天量级）。`run.sh` 拉起前若 > 64MB 就
  压缩归档到 `logs/archive/`，保留最近 7 份。旧架构遗留的 14 份 `boot-<项目>.log`（懃 520MB）已于 2026-11-15 清掉。
