# boot-agents：pi agent 自动化（全天可用 + 项目专项 + 夜间收尾）

2026-11-11 精简重构；旧版（每项目一个 tmux 会话 + `boot-agents.conf`）归档在 `.bak/2026-11-11-simplify/`。
**2026-11-19 起改为全天可用**：不再有「只在 04:00–12:00 开机那一轮」与「用户优先观察」——
**但 14:30 恢复了「用户已在桌面就不自动拉起」**（登录时 user manager 先起、桌面 session 晚十几秒注册，
误拉 `boot-home` 的根因）；现在自动拉起只发生在「开机了但没人登录桌面」时，其余一律手动 `pi-ctl`（旧名 pi-run）。
会话按目录分：`$HOME` = 总管 `boot-home`（跨项目、派 fabric 子代理）；**项目目录 = 项目专项 `boot-<slug>`**
（cwd=项目根，自然吃该仓 `AGENTS.md`/`.pi`）。夜间 23:00 通知所有会话收尾，按断电时刻截断。

## 结构

```
run.sh         拉起/接管一个会话：门禁 → 网络探测 → 网关保活 → tmux 起 agent
               --auto（systemd/开机）· --now（= pi-ctl 无子命令，随时）· -C <目录>（项目专项）· --request "…"
wrapup.sh      夜间收尾（timer 每 5 分钟触发，脚本按星期+时刻选阶段，每阶段每天一次）：
               23:00 落盘机器态 + 通知所有在跑会话收尾；随后按本周断电时刻催办/硬截断
watchdog.sh    每 10 分钟：看管今天拉起过的**所有**会话（死→有界续接；输出停滞→告警），夜间窗口不续接
nudge.sh       给一个/全部会话发消息 + `--done` + `--list`（夜间收尾/手工发言/pi-ctl 都走它；续接已不在这里）
must-do.sh     维护「今日必做」清单（只注入总管会话的首条指令）
pi-ctl         **唯一 CLI**（2026-11-19 合并了旧 pi-run / pi-ops / pi-add）：
               run/go/attach/list/status/add/sudo/wrapup/loop/sync/logs；无子命令 = run
               旧名保留为 5 行 shim：`pi-run`（→ run）、`pi-ops`（→ 本文件）、`pi-add`（→ add）
must-do/       按日期放的必做清单：YYYY-MM-DD.md，原样注入
residual.sh    找「被打断、没写待办」的会话（home 级 + 项目级），防漏活
agent-wrapper.sh  会话里 pi 的入口：PATH/TMPDIR/node 兜底 + 会话钉死（--session-id）+ pi-guard 包裹
lib.sh         公共探测（PATH、代理、桌面会话、网关健康）+ 会话解析 + **会话生命周期唯一实现**：
               boot_tmux_up（新建/续接唯一的 tmux 引导）、boot_resume_prompt、boot_revive_blocked
prompt.md       首条指令（~40 行，两形态共用，2026-11-19 精简）：只声明「本次是无人值守自动化会话」+
               先摸现状 3 条命令 + 派活/收尾的最小流程；硬规则、机制、派发、自续一律给指针
               （~/.pi/agent/AGENTS.md、本 README、技能 pi-autonomous-loop / fabric-dispatch-checklist、
               mem/rg 记忆），不在提示词里复写正文
ansi-strip      洗掉 TUI 转义序列，供 tmux pipe-pane 落盘
logs/           runner.log、alerts.log、<会话>.log、home-summary-<日期>.md、nightly-<日期>.md、archive/
reports/        专项报告（prompt-slim、automation-audit、sudo 方案等）
scripts/        pi-root（免密特权入口源）与 install-sudo.sh、审计工具
```

### 2026-11-19 收敛（已落地，评估见 `reports/simplify-20261119.md`）

- ✅ **B1 CLI**：`pi-run` / `pi-ops` / `pi-add` → `pi-ctl`（唯一实体），旧名是 5 行 shim，命令照旧能用。
- ✅ **B2 脚本收敛**：
  - tmux 引导：run.sh 新建、watchdog 续接 → 唯一 `lib.boot_tmux_up`（原来 3 份拷贝，各修过同一个 `pipe-pane` 坑）。
  - 续接策略：`lib.boot_revive_blocked`（今日 done / loop off）+ `lib.boot_resume_prompt` 同时给 watchdog 和
    `pi-guard` 用；guard 以前只看信号，会在你 `--done` 之后照样重启。
  - 删掉：`nudge.sh --revive`（无调用者）、watchdog 的定时/停滞兜底 nudge（NUDGE_EVERY_MIN/NUDGE_FALLBACK_MIN 已删，
    续轮归 grow_loop，停滞只留 ALERT）、`revive-failed-capped`/`dead-capped`（并入 `capped.<日期>.<会话>`）。
- ⬜ **未做（仅剩此项）**：12 种状态文件收敛成 `state/<会话>.json`（要迁移在跑会话，双读一周再删旧文件）。

### 怎么改「今天/明天要 agent 做什么」（30 秒版）

```bash
pi-ctl add "y700：先把文档入口收敛成一条"   # 追加一条（旧名 pi-add 仍可用 → must-do.sh）
pi-ctl add edit                             # 编辑器里改全文
pi-ctl add                                  # 看「本轮会注入什么」
pi-ctl add date 2026-11-15 edit             # 指定某天
```

- `pi-ctl add`（旧名 `pi-add`）是**真实可执行**（不是 alias）：tmux pane / 子代理里的非交互 shell 不加载 alias。
- 目标日期：12:00 前 = 今天，12:00 后 = 明天（自动）；要覆盖就 `pi-ctl add date <YYYY-MM-DD> ...`。
- 注入规则（`run.sh`）：**只注入总管会话**，今天 → 前 1/2/3 天取第一个存在的 `must-do/<日期>.md`，
  原样拼在 `prompt.md` 之后，并打一行 `must-do：注入 …` 到 runner.log；夜间之后（23:00–04:00）一律指明天。
  项目专项会话不注入（避免多个会话抢同一份全局任务）。
- 写任务时**不需要**先把项目查清：只写「目标 + 判据 + 入口指针」，查证是 agent 的活
  （2026-11-13 深夜的教训：为了核实每个项目细节，把写 prompt 本身拖没了）。

### 会话模型：总管 vs 项目专项（2026-11-19）

| 目录 | 会话名 | 做什么 |
|---|---|---|
| `$HOME` | `boot-home` | 总管：`residual.sh` → 挑 3–4 个项目 → fabric `agents.spawn` 并行派 → 汇总 |
| 任意项目目录 | `boot-<slug>` | 项目专项：只做本仓的活，口径读该仓 `AGENTS.md` + `.pi/memory|plans` |

- 解析规则在 `lib.sh` 的 `boot_session_resolve`（`$HOME` = 总管；其它目录 slug 化，超长加哈希）。
  会话↔目记录在 `~/.local/state/pi-boot-agents/session.<会话>.dir`。
- 在项目目录里直接 `pi-ctl`（旧名 `pi-run`）= 起/接管该项目专项会话；不在项目里用 `pi-ctl -C <目录>`。
- 两种会话都写了今天的 `state/<tag>.<日期>` 标记 ⇒ watchdog 与夜间收尾都覆盖到。
- **pi session id 每次新起一份就换**（2026-11-20）：`run.sh` 调 `lib.boot_sid_new` 生成
  `<会话>-<YYYYMMDD>-<HHMMSS>`，落盘 `~/.local/state/pi-boot-agents/sid.<会话>`（旧 id 留在 `sid-prev.<会话>`）。
  这样主会话不会像以前那样「同一天都续当天最早那份」导致上下文越滚越大、期间用户在别处的改动它不知道。
  新会话的首条指令带一段【上下文】：声明自己是新起的一份、旧结论不自动成立、先用 `residual.sh`/`git status`
  现查，需要旧结论时用 `sessfind` 翻原文。**崩溃续接**（watchdog / pi-guard）不换 id，
  `agent-wrapper.sh` 读同一个 `sid.<会话>` 续当前这份（tmux 名与状态标记不变）。
- **不要让两个 agent 改同一批文件**：同一目录只会有一个托管会话（已在跑就 attach/发消息）。

### 为什么要 `residual.sh`（2026-11-14 加的）

仓库里的 `.pi/memory|plans` 只记「已想清楚要做」的待办；**真正被断电/断网掐断的活往往什么都没写**，
只在会话 jsonl 的最后几轮里（还包括 `$HOME` 级的临时任务）。`prompt.md`「一轮怎么做」第 1 步就是它：

```bash
~/.pi/boot-agents/residual.sh --brief    # 判据：末条 assistant 不是正常结束/无收尾文字/文件含 NUL
```

收尾只报告未完成项（2026-11-15 用户定），不自动写明天的 `must-do/`；`must-do/<日期>.md` 只由用户手写。

### 自续轮：grow_loop 取代看门狗定时自检（2026-11-17）

agent 每轮收尾时自己判断「还剩什么」→ 还有 `local-actionable` 的活就 `grow_loop({after_seconds})` 排下一次唤醒
（等子代理 900–1800s、等外部异步件 ≤3600s、常规 300s）→ 只剩人工/审批/环境门就写 stop proof 停下。

- 依赖包：`pi install npm:@llblab/pi-grow-loop`（`run.sh` 拉起前检查，缺了写 ALERT 不阻断）。
- 口径与硬停条件：技能 `pi-autonomous-loop`、全局 `AGENTS.md` 规则 15。
- watchdog 只剩兜底：`RESUME_PROMPT`（pane 死后续接）；90 分钟停滞只告警（ALERT），不再发提示（2026-11-19 删）。
- 想停：`nudge.sh --done`（按会话或 `--all`）或在会话里说一句话。

### 会话内续轮开关 `/loop`（2026-11-19，配合 grow-loop）

`@llblab/pi-grow-loop` 自身没有 slash 命令；`~/.pi/agent/extensions/pi-loop-switch.ts` 补了 `/loop`
（`status`/`on`/`off`/`toggle`/`kick`），真实状态在 `~/.pi/agent/state/loop-switch/<cwd>.json`，
任何脚本写 `{"enabled": false}` 即刻生效（文件不存在 = 开启）。自动化三处接线：

| 时机 | 动作 |
|---|---|
| 新会话启动（`run.sh`，且 tmux 里还没有该会话） | 写 `true` —— 新会话允许续轮 |
| `pi-ctl go` / `pi-ctl "消息"`（旧 `pi-run go` 等价，用户显式指令） | 写 `true` —— 显式授权才续轮 |
| 夜间收尾 23:00 / 复核 / 硬截断（`wrapup.sh`） | 写 `false` —— 不再排 grow_loop |
| `watchdog.sh` 发现会话死了 | 开关为 `false` 时**不复活**（避免反复复活已明确收工的循环），记一条 NOTE |

手动：`pi-ctl loop status|on|off [目录]`。注意：同一会话里 `/loop` 与后装的第三方 loop 包
（如 `@realvendex/pi-loop`、`pi-loop-mode`）都靠 `sendUserMessage` 推消息，会互踢停止 —— 只用一套。

### sudo 通道（2026-11-19 已装）

- 入口 `/usr/local/sbin/pi-root`（root:root 0755，root 副本不是软链），sudoers 只授这一个文件；
  子命令白名单与参数校验在文件内（apt-*、systemctl、sysctl、ip-addr/route（仅 192.168.0.0/16、禁 eno1）、
  install-file、chmod-dev、file-copy/remove、run-script、sync-scripts…）。
- `run-script` 只认 `/usr/local/lib/pi-root/scripts` 下的 root 副本，清单 `.../manifest` 需 sudo 改。
- 快捷：`pi-sudo <子命令>`（`pi-sudo probe` 自检）；审计 `journalctl -t pi-root`。
- 改完 `scripts/pi-root` 后：`sudo bash scripts/install-sudo.sh` 或 `pi-ctl sync`。
- 「明确不做」：任意 shell、写 sudoers、改分区/引导参数、读写凭据 —— 这些走人工。

### 待办：用户干预走微信（未实现）

需要人回答/授权时，目前只写进 stop proof 与 summary。后续计划复用 `~/.pi/agent/wechat-assistant/`
的凭据：把「问题 + 选项」发到微信、把回复写回会话（同 `grow_loop` 的等待语义，超时按 no-op 停）。
**本期不实现**；实现前先解决凭据最小权限与消息去重（硬规则 2）。

## 一轮完整流程

1. **门禁**（`run.sh --auto`）：挡三件事——夜间窗口 `23:00–04:00` 不新起会话；今天已 `--done` 的会话不复活；
   **用户已在桌面就不自动拉起**（启动时已有 wayland/x11 会话 → 直接跳过；否则观察 `USER_GRACE_SEC=600s`（10 分钟），
   期间用户登录桌面也跳过。判据在 `lib.sh` 的 `boot_user_desktop_session`：本用户 + Class=user + active/online + wayland/x11/mir）。
   这段「用户优先」2026-11-19 12:00 的「全天化」曾删掉，导致每次登录都拉起 `boot-home`（登录时 user manager 先起、
   wayland session 晚十几秒注册），2026-11-19 14:30 恢复。`--now`（= `pi-ctl`，旧 pi-run）与 `--force` 不受此限。
   单元 `WantedBy=default.target` + `Linger=yes` ⇒ user manager 一起来就跑一次；登录后 `pi-ctl` 随时可用。
   只打印：`run.sh --dry-run`。
2. **网络探测**：7890（mihomo/Bettbox）端口在听且过一次真数据探针（`generate_204`）才设代理；
   没有代理则看默认路由是否走 `enx*`（手机 USB 共享，`hw-usb-tether.timer` 保活 ⇒ 直连外网可用）；
   都没有按「只有校园网」处理。结论作为「【环境】」写进首条指令。
3. **网关保活**：踢一脚 `~/litellm/watchdog.sh`，再等 `127.0.0.1:4000/health/liveliness`（≤240s）。
   等不到 → 告警 + 回滚今日标记。
4. **拉起**：`tmux new-session -d -s <会话> -c <目录>` 跑 `agent-wrapper.sh --approve`，
   首条指令 = `prompt.md` + 环境/模式/must-do/请求块。日志 `logs/<会话>.log`。
5. **agent 自己决定跑什么**（`prompt.md`）：先 `residual.sh`；总管按「有动静 + 有明确待办」挑项目，
   `agents.spawn`（`recursive:true` + `tools` 含 `fabric_exec`）并行派；项目专项只做本仓。
   都不符合就汇报后停，不凑数。
   **重试门（2026-11-20）**：派发前后用 `scripts/dispatch-gate.sh begin/end <项目>:<任务>` 记账。
   429（`all_deployments_in_cooldown`）记 `end … 429` 后冷却 180s 再试；同 key 45 min 内已有 RUNNING
   只能 `agents.resume`/steer；6h 内满 4 波直接停并写阻塞原因。目标：一条任务不再因为重试在会话库里
   堆出 7–8 个同名 `fabricagent-*`（当天早间实况，父/子代理与 3 波重试全是同名）。
6. **watchdog**：看管今天拉起过的所有会话（`state/<tag>.<日期>`，`--done` 标记后跳过）。
   死 → 告警 + 有界续接（成功/失败任一达上限 3 次/天即记 `capped.<日期>.<会话>` 不再拉；
   同目录有用户手开的 pi 就让路）；
   活 → 只在日志 90 分钟不增长时告警（无兜底提示，2026-11-19 删）；夜间窗口不续接。

## 常用操作

```bash
pi-ctl                                   # 起/接管；当前目录是项目 ⇒ 项目专项会话（旧名 pi-run 等价）
pi-ctl -C ~/y700-elden                   # 指定项目
pi-ctl "帮我看下 A 项目"                    # 已在跑=发消息；没在跑=用它当【本次请求】起一个
pi-ctl go                                # 标准口令「继续」：授权按 prompt.md「一轮怎么做」自判续轮或停
pi-ctl -l                                # 今天拉起过的会话（名/状态/目录）
pi-ctl status                            # 同上 + 最近告警 + timer 概览
pi-ctl logs boot-y700-elden              # tail 某个会话日志
pi-sudo probe                            # 免密特权入口自检（审计 journalctl -t pi-root）
tmux attach -t boot-home                 # 直接接管会话
~/.pi/boot-agents/nudge.sh --done        # 今天收工（当前目录对应会话）
~/.pi/boot-agents/nudge.sh --all --done  # 全部收工
~/.pi/boot-agents/run.sh --dry-run -C ~/y700-elden   # 只打印会做什么
~/.pi/boot-agents/wrapup.sh --inventory  # 手动落盘一次机器态（不碰会话）
~/.pi/boot-agents/wrapup.sh --dry-run    # 看夜间收尾会做什么
tail -f ~/.pi/boot-agents/logs/boot-home.log
```

## 夜间收尾（按断电时刻）

单元：`pi-nightly-wrapup.timer`（`OnCalendar=*-*-* 23:00/5`，每 5 分钟触到 23:55）+ `.service`
（`wrapup.sh --auto`）。脚本按**星期 + 当前时刻**选阶段，**每阶段每天只做一次**（`state/nightly.<日期>.<阶段>` 去重），
重复触发/手动重跑都安全；关机错过不补跑（`Persistent=false`）。

| 星期 | 断电 | 23:00 | 催办 | 硬截断 |
|---|---|---|---|---|
| 周日至周四 | 23:30 | notify | 23:15 | 23:25（留 90s 收尾） |
| 周五、周六 | 24:00 | notify | 23:40 | 23:55 |

| 阶段 | 做什么 |
|---|---|
| notify | ① 机器态落盘 `logs/nightly-<日期>.md`（uptime/磁盘/网关/活动 pi/tmux/各仓 HEAD+dirty+ahead-behind/未收尾会话/今日必做）② `nudge.sh --all` 给**所有在跑的托管会话**发收尾指令（项目会话：提交+推送、写本仓 memory/plans、停；总管：再 steer 它的子代理）③ 桌面通知 + alerts.log |
| finalize | 还有会话活着就 `nudge.sh --all` 再喊一次「最后一轮，写完 summary 就停」并记 NOTE |
| hard-stop | 先发硬截断消息并给 `HARD_STOP_GRACE_SEC`（90s），再 `nudge.sh --all --done`（kill + done 标记）；各会话日志尾部落进 nightly；仍在增长会额外记 ALERT |

要点：

- 只动**托管会话**（`state/<tag>.<日期>` 标记过的）；**不碰你自己手开的交互 pi 会话**，只发桌面提醒。
- 项目专项会话能自己收尾；总管还负责 steer 它派出的 fabric 子代理（脚本够不到那层）。
- 白天手动跑 `wrapup.sh` 是 `preview` 阶段：只落盘，不催不杀。
- 时刻表只改 `wrapup.sh` 顶部常量（timer 的 `23:00/5` 覆盖到 23:55 即可）。
- 彻底停用：`systemctl --user disable --now pi-nightly-wrapup.timer`。

## 已踩的坑（改脚本前先看）

- **会话必须钉死**：`--continue` 取「当前目录最近会话」，会把你手开的交互会话续上并写乱历史
  （2026-11-09 两次事故）。`agent-wrapper.sh` 强制 `--session-id boot-<slug>-<YYYYMMDD>`。
- **systemd 用户单元没有 node/代理**：PATH 由 `lib.sh` 的 `boot_apply_runtime` 补，
  代理由 `boot_apply_proxy` 探测；tmux `respawn-pane` 起的进程继承 **tmux server** 的环境，
  所以兜底必须写在 wrapper 里。
- **`respawn-pane -k` 之后旧 `pipe-pane` 会变僵尸**（ansi-strip 挂着死 socket），必须重设 pipe-pane。
- **别用相对路径起 wrapper**：`tmux new-session -c <dir>` 先切目录，`./agent-wrapper.sh` 会 127 退出。
- **空转 = 失败**：续接/兜底消息都必须带内容，`pi -c` 只恢复上下文、TUI 停在输入框等你。
- **用户杀掉会话未必是崩溃**：`nudge.sh --done` 就是在说「这轮做完了，别复活了」。
- **tmux 会话整个没了 ≠ pane 死了**：`respawn-pane` 对不存在的会话必然非 0（2026-11-14 整夜 8 次
  「续接失败」就是这么来的）。唯一实现在 `lib.boot_tmux_up`（run.sh 新建 / watchdog 续接都走它，
  先 `has-session` 再决定 respawn 还是 new-session；旧的 `nudge.sh --revive` 已删）。
- **pi-guard 是跨仓依赖**：`~/.local/bin/pi-guard` → `~/hw-stability/scripts/guard/pi-guard.sh`。
  该链断了 wrapper 会退回直接跑 pi（无崩溃续接）**并写一条 ALERT**。
- **会话名只许 `[A-Za-z0-9_-]`**：slug 化在 `boot_session_resolve`；`.`/`:`/空格会让 `tmux -t` 目标解析出错。
- **日志会无限长**：`run.sh` 拉起前若某会话日志 > 64MB 就压缩归档到 `logs/archive/`，保留最近 7 份。
