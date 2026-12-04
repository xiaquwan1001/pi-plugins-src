# boot-agents：pi agent 自动化（全天可用 + 项目专项 + 夜间收尾）

2026-11-11 精简重构；旧版（每项目一个 tmux 会话 + `boot-agents.conf`）归档在 `.bak/2026-11-11-simplify/`。
**2026-11-21 改为「清单驱动的多项目会话」**：开机不再拉起一个统一总管，而是读 `projects.conf`（一行一个项目：
`enabled|目录|额外需求`），把 `enabled=true` 的项目**逐个**拉起成项目专项会话 `boot-<slug>`
（cwd=项目根，自然吃该仓 `AGENTS.md`/`.pi`）。跨项目的 `boot-home` 只保留**手动** `pi-ctl` 入口。
自动拉起只发生在「开机了但没人登录桌面」时（登录时 user manager 先起、桌面 session 晚十几秒注册，
2026-11-19 的教训）；其余一律手动 `pi-ctl`（旧名 pi-run）。夜间 23:00 只往桌面弹一条通知 + 给**正在工作**的会话（含你手开的交互会话，插件信箱直投）
发一句收尾指令，按断电时刻截断；夜间**不新起、不续接任何会话**（不做「专门跑收尾的 agent」）。
**首条指令只有一份且很短**：`prompt.md`（~10 行，只声明无人值守 + 指到 AGENTS.md/README/技能，正文不复写流程）；
环境结论落 `logs/env.last`，每个会话的具体需求写在 `projects.conf` 第三段，不再拼【环境】【上下文】【今日必做】等块。

## 结构

```
projects.conf  **唯一清单**：enabled|目录|额外需求（一行一个会话，true/false 决定下次开机拉不拉）
pi-orch        **唯一公开入口**（2026-12-04 合并 pi-ctl + nudge.sh 的全部逻辑）：
               run/go/attach/msg/list/done/status/plan/loop/logs/sync/sudo +
               batch（= run.sh --all，开机语义）/ all（--now，手动）/ supervise / night
               实体在本目录（`~/.local/bin/pi-orch` 是指过来的符号链接）
run.sh         内部实现：拉起会话（`pi-orch batch|run|all` 调用）。门禁（lib.boot_gate_auto）→ 网络探测 →
               网关保活 → 逐个 tmux 起 agent；--all（批量）· -C <目录>（单会话）· --now/--force/--request
load.sh        全局 CPU/内存负载探针（共享判据）：状态 OK/BUSY/SATURATED + 建议 -j + 热点进程；
build-slot     构建槽位预约板：跨仓库公示谁在编几个核，预算 = nproc-2，take/drop/run/list；
               `--brief`/`--jobs`/`--json`/`--wait`；`pi-load` 是它的 shim
mem-slot       内存预算预约板：跨仓库公示谁要占几 GB，预算 = MemTotal-20%保留，take/drop/run/list；
               `avail`/`pressure`/`watch`+`timeline`；`pi-load` 是它的 shim
wrapup.sh      夜间收尾的**机器层**（timer 每 5 分钟触发）：落一份机器态快照 + 桌面通知；
               收尾消息在会话内由扩展 pi-nightly 投递，本脚本只对「没装扩展的会话」兜底（逐 pid/逐 cwd 判心跳）
watchdog.sh    每 10 分钟：看管今天拉起过的**所有**会话（死→有界续接；输出停滞→告警；阈值见 lib「自动化条件」）
nudge.sh       3 行 shim → `pi-orch nudge`（2026-12-04；逻辑已并入 pi-orch，留名给 wrapup.sh 与脚本）
pi-ctl         3 行 shim → `pi-orch`（2026-12-04 入口收敛；逻辑不再在本文件）
               pi-run / pi-ops 仍是指向 pi-ctl 的 shim，链路 pi-run → pi-ctl → pi-orch 照旧能用
residual.sh    找「被打断、没写待办」的会话（home 级 + 项目级），防漏活
agent-wrapper.sh  会话里 pi 的入口：PATH/TMPDIR/node 兜底 + 会话钉死（--session-id）（11-27 起不再包 pi-guard）
lib.sh         公共探测（PATH、代理、桌面会话、网关健康）+ 会话解析 + projects.conf 解析
               （boot_projects_list/enabled）+ **会话生命周期唯一实现**：
               boot_tmux_up（新建/续接唯一的 tmux 引导）、boot_resume_prompt、boot_revive_blocked
               + **自动化条件与 prompt 唯一实现**：BOOT_* 阈值组、boot_gate_auto、
               boot_night_phase / boot_night_msg / boot_night_targets（仅**兜底**：扩展不在线时才用）、
               boot_prompt_build、boot_go_prompt
prompt.md       **唯一一份首条指令**（~12 行）：只声明「本次是无人值守自动化会话」+ 单一出处链
               + 3 条本机自动化特有约定（父代理并行 / 一轮做完工单 / summary 台账与夜间收尾）；
               预算、派发细则、自续、收尾纪律一律按 AGENTS.md 规则与 `rules/*.md` 引用，不在提示词里复写。
               注入时只追加 projects.conf 里的【需求】（有才加；cwd 即项目根，不再附【项目】行）。
               续接口令与夜间三段在 `lib.sh`（`boot_resume_prompt` / `boot_go_prompt` / `boot_night_msg`），
               同样是「只写现在做什么 + 纪律指回 AGENTS.md」。
ansi-strip      洗掉 TUI 转义序列，供 tmux pipe-pane 落盘
logs/           runner.log、alerts.log、<会话>.log、env.last、load.last、slots.last、mem-slots.last、mem-timeline.log、summary-<日期>.md、nightly-<日期>.md、archive/
reports/        专项报告（prompt-slim、automation-audit、sudo 方案等）
scripts/        pi-root（免密特权入口源）/ install-sudo.sh / dispatch-gate.sh（派发波次门）/
               migrate-state.sh（一次性：旧标记文件 → state/<会话>.json）
```

### 宿主分工：哪一层拥有什么（2026-12-04 定）

三条判据决定一个能力住在哪，**同一能力只许一个宿主**；跨宿主只走三条通道：文件、CLI 调用、bash。

| 判据 | 宿主 | 本仓实例 |
|---|---|---|
| 必须在**没有模型在场**时发生（时间到、进程崩、断电、开机） | systemd 单元 | `pi-orch batch`（开机）/ `pi-orch supervise`（10min）/ `pi-orch night`（23:00） |
| 必须**跟随每一轮**（上下文数字、每轮结束、工具面、收到消息） | pi extension | context-meter / **pi-auto**（本仓 `extensions/pi-auto.ts`：续轮开关 + 夜间阶段）/ pi-agent-handoff / pi-mailbox / write-guard / sudo-ttl |
| 需要**模型判断**「做不做、何时做」 | CLI（agent 调） | `pi-orch` / `residual.sh` / `load.sh` / `build-slot` / `mem-slot` / `automation` |
| 只是共享阈值/路径/阶段推导/状态结构 | 库文件（无生命周期） | `lib.sh` |

跨层通信的样板（照这个抄，别互相 import）：

- `pi-auto` 写 `~/.pi/agent/state/auto/session-<pid>.json`（含 `keepAlive`）；`wrapup.sh` 用 `jq` 把 `keepAlive` 改 `false` 刹车 ⇒ **extension 写，systemd 读/刹车**，两边不越权。
- `mailbox-send`（CLI）写文件 → `pi-mailbox`（extension）读到并注入会话 ⇒ **CLI 写、extension 读**。
- 门禁/阈值/阶段文案只在 `lib.sh`；任何脚本/单元都不得另写一份。

入口收敛（2026-12-04）：`pi-ctl` 与 `nudge.sh` 的逻辑并入 `pi-orch`，两者变 3 行 shim；
三个 systemd 单元的 `ExecStart` 统一指向 `pi-orch`。`run.sh`/`watchdog.sh`/`wrapup.sh` 保留为
**内部实现**（被 pi-orch 调用，不再由人/单元直接指向）。合并前后入口输出逐字比对见
`reports/orch-baseline-<日期>.md` 与 `reports/orch-after-<日期>.md`。

### 自动化全景：`automation`（2026-11-21，唯一清单入口）

**不再手写「有哪些定时任务/守护脚本」的表**——手写必漂移。机器状态用生成式清单看：

```bash
~/.pi/agent/bin/automation          # 全景：timer/service → 实体脚本 → 域 → 状态/下次
~/.pi/agent/bin/automation pcache   # 按单元/路径/域过滤
~/.pi/agent/bin/automation --check  # 体检：死指针 / 真重复实体 / 孤儿脚本 / 遗留 .bak
~/.pi/agent/bin/automation --json   # 脚本消费
```

- 域按目录切（定义在脚本顶部 `DOMAINS`，新增自动化目录只改那一处）：pi 编排 / pi 扩展工具 /
  硬件稳定性 / 网关 litellm / 代理 / 杂项 / 其他。
- **同一脚本多个 unit 且参数不同 = 模式分派，不算重复**（如 `pcache-guard` 的 `--max 80` 与
  `--storm-only`；`--check` 只报同命令行被多个 service 抢）。
- 改任何守护脚本/单元后跑一次 `--check`（当前基线：**0 问题**）。它只读，不改系统。
- 归档而非删除：`~/.archive/automation-cleanup-20261121/`（历史 `.bak`/一次性审计工具/已并入口令的
  litellm-logrotate 单元），boot-agents 与 hw-stability 本身有 git，可回滚。
- 单元退出码约定：巡检类脚本用 `SuccessExitStatus=5 6`（检出损坏/风暴=正常结论），避免单元长期
  `failed` 掩盖真故障——`pcache-guard{,-storm}.service` 已按此修。

### 2026-11-19 收敛（已落地，评估见 `reports/simplify-20261119.md`）

- ✅ **B1 CLI**：`pi-run` / `pi-ops` / `pi-add` → `pi-ctl`（唯一实体），旧名是 5 行 shim，命令照旧能用。
- ✅ **B2 脚本收敛**：
  - tmux 引导：run.sh 新建、watchdog 续接 → 唯一 `lib.boot_tmux_up`（原来 3 份拷贝，各修过同一个 `pipe-pane` 坑）。
  - 续接策略：`lib.boot_revive_blocked`（今日 done / loop off）+ `lib.boot_resume_prompt`（watchdog 用；
    2026-11-27 起 pi-guard 已退役。
  - 删掉：`nudge.sh --revive`（无调用者）、watchdog 的定时/停滞兜底 nudge（NUDGE_EVERY_MIN/NUDGE_FALLBACK_MIN 已删，
    续轮归 pi-auto 的 auto_switch，停滞只留 ALERT）、`revive-failed-capped`/`dead-capped`（并入 `capped.<日期>.<会话>`）。
- ✅ **B3 状态收敛（2026-11-21 完成）**：12 种标记文件 → 每会话一个 `state/<会话>.json`
  （字段 `session dir tag sid sidPrev launched done day reviveOk reviveFail capped skip userpiSkip size sizeTs staleTs`），
  夜间阶段 → `state/_nightly.json`；旧文件由 `scripts/migrate-state.sh` 合并后归档（`.migrated-<日期>/`）。
  读取端统一 `lib.boot_state_get/set/init`（flock + 原子写）；旧 `done.<日期>.<tag>` 迁移期仍回退。

### 启动条件与 prompt（唯一口径，2026-11-21 统一）

**能不能自动动起来**只有一处判据：`lib.sh` 的「自动化条件」段（常量 `BOOT_*` + `boot_gate_auto` /
`boot_night_phase`），脚本不再各写时刻与阈值：

| 场景 | 判据 | 拒绝时 |
|---|---|---|
| 开机/批量拉起（`run.sh --all`，systemd） | **在上电窗口**（`boot_just_booted`：开机 ≤ `BOOT_UPTIME_MAX_MIN`(120) 分钟，且当前在 `BOOT_MORNING_FROM–TO` 04:00–12:00）；不在夜间窗口；无用户桌面会话；观察 `BOOT_USER_GRACE`(100s) 内也没登录 | 写 NOTE 告警，本轮不拉 |
| 看门狗续接（10 min） | `lib.boot_revive_deny`：夜间窗口 / **不在上电窗口（`booted`）** / 今日已 `--done` / `/loop` 关闭 / 当日次数 ≥ `BOOT_REVIVE_MAX`(3) / 同目录有用户手开的 pi | 记 skip/capped/userpiSkip，不复活 |
| ~~崩溃续接（pi-guard，进程内）~~ | **2026-11-27 退役**：pane 里 pi 退出即止，是否重起只看上面的上电窗口 | — |
| 夜间收尾 | 阶段 = `nightly.json` 的绝对时刻（通知 23:00 / 催办 23:10 / 硬截断 23:20；周末 23:45 / 23:55），`boot_night_phase` 与 pi-nightly 扩展同一判据 | 每阶段每天一次（扩展 `state/nightly/sessions/*.json`；脚本兜底 `state/_nightly.json`） |
| 手动（`pi-ctl` / `--now` / `--force`） | 跳过全部门禁（用户显式操作） | — |

断电由**外部电源 + BIOS** 执行（本地不关机、不设 RTC 唤醒），所以硬截断必须早于断电：
平日 23:30 断电 ⇒ 23:20 硬停；周末 24:00 断电 ⇒ 23:55 硬停。
时刻表**只有一份**：`~/.pi/boot-agents/nightly.json`（bash 的 `boot_night_*` 与 pi-nightly 扩展共读），
改时刻只改它，`run.sh`/`watchdog.sh`/`wrapup.sh`/扩展都不用动。

**发给 agent 的文字**同样只有一处来源：

| 用途 | 生成器 | 内容 |
|---|---|---|
| 首条指令 | `lib.boot_prompt_build <目录> [需求] [请求]` | `prompt.md` 正文 + 可选【需求】 |
| 看门狗续接 | `lib.boot_resume_prompt` | 「续接后续做」一段 |
| 夜间三段 | `lib.boot_night_msg notify|finalize|hardstop` | 收尾/复核/硬截断（含当日断电时刻） |
| 手动继续 | `lib.boot_go_prompt` | `pi-ctl go` 的标准口令 |

改 prompt 正文改 `prompt.md`；改「什么时候说哪句」改 lib 对应生成器。不要再在脚本里内联文案。

### 清单：明天拉哪些会话、每个会话做什么（30 秒版）

唯一入口是 `~/.pi/boot-agents/projects.conf`，开机（systemd `run.sh --all`）读一次：

```
# enabled|目录|额外需求（可选，一行写完）
true|~/y700-elden|内核 A/B 测量收尾，先跑 make -j$(pi-load --jobs)
false|~/limbus-auto|
true|~/lobcorp-remake-rs|把战斗数值表迁到新格式，跑完 cargo test
```

```bash
pi-ctl plan            # 编辑器打开清单（= $EDITOR，默认 zed --wait）
pi-ctl plan list       # 看当前开关/目录/需求（on/off 一目了然）
pi-ctl all             # 立刻按清单拉起（跳过门禁；等同于手动启动整批）
```

- `enabled` 认 `true/false`（也认 1/0、on/off、yes/no）；**缺省 false**——宁可少拉，不可误拉。
- 第三段是「用户的额外需求」，原样作为首条指令的【需求】块注入；不写就只给统一 prompt。
- 需求只写「目标 + 判据 + 入口指针」，不必先把项目查清（查证是 agent 的活）。
- 改清单只影响**下一次开机**；想马上生效用 `pi-ctl all`（或对单个项目 `pi-ctl -C <目录>`）。
- 同一目录重复出现只认第一条；`~` 会展开；`#` 开头与空行忽略。
- 旧 `must-do/` 与 `pi-ctl add` 已于 2026-11-21 **删除**（已不注入；唯一清单是 projects.conf，归档在
  `~/.archive/automation-cleanup-20261121/`）。

### 会话模型：项目专项（2026-11-21）

| 目录 | 会话名 | 谁拉起 | 做什么 |
|---|---|---|---|
| 清单里 enabled=true 的项目根 | `boot-<slug>` | `run.sh --all`（开机/登录） | 只做本仓的活，口径读该仓 `AGENTS.md` + `.pi/memory|plans` + 【需求】 |
| 任意项目目录 | `boot-<slug>` | `pi-ctl`（手动） | 同上，随时接管/发消息 |
| `$HOME` | `boot-home` | **只手动** `pi-ctl`（2026-11-19 起的自动总管已取消） | 跨项目临时任务；需要并行时用 `subagent`（pi-subagents）派子代理 |

- 解析规则在 `lib.sh` 的 `boot_session_resolve`（`$HOME` = boot-home；其它目录 slug 化，超长加哈希）。
  会话↔目录记录在 `~/.local/state/pi-boot-agents/<会话>.json`（`state/` 已并入该目录）。
- 在项目目录里直接 `pi-ctl` = 起/接管该项目专项会话；不在项目里用 `pi-ctl -C <目录>`。
- 每个被拉起的会话都在 JSON 里写 `launched=<今天>` ⇒ watchdog 与夜间收尾都覆盖到。
- **pi session id 每次新起一份就换**（2026-11-20）：`run.sh` 调 `lib.boot_sid_new` 生成
  `<会话>-<YYYYMMDD>-<HHMMSS>`，落盘 JSON 的 `sid`（旧 id 留在 `sidPrev`），
  所以不会「同一天都续当天最早那份」导致上下文越滚越大。**看门狗续接**不换 id。
  首条指令不再带【上下文】块；需要旧结论用 `sessfind <关键词>` 翻原文。
- **不要让两个 agent 改同一批文件**：同一目录只会有一个托管会话（已在跑就 attach/发消息）。

### CPU 预算：`load.sh`（2026-11-21）

多个项目会话同时跑构建会互相踩（硬规则 17：28 线程保留 2 个 P 核给交互）。所有会话共用同一个判据：

```bash
~/.pi/boot-agents/load.sh            # 报告：核数/load/CPU%/内存/托管会话/热点进程/建议 -j
~/.pi/boot-agents/load.sh --brief    # 一行结论（agent 用；同时写 logs/load.last）
~/.pi/boot-agents/load.sh --jobs     # 只打印建议并行度：make -j$(pi-load --jobs)
~/.pi/boot-agents/load.sh --json     # 给脚本/子代理解析
~/.pi/boot-agents/load.sh --wait --timeout 900   # 负载 ≤ 26 才返回 0；超时返回 1
```

- 状态：`OK`（<50% 核负载，可直接开跑）/ `BUSY`（50–85%，只用建议 -j 且先 `--wait`）/ `SATURATED`（>85%，别开构建）。
- 建议 -j = `核数 - 2(交互保留) - 占用`，上限 26；`--jobs` 直接可用。占用 = `max(ceil(load1), 已预约)`，
  但**预约比实测多出 `SLOT_SLACK`(6) 以上只按 `load1+6` 扣**——2026-12-01 两条 `pid=0` 僵尸槽位占满 26/26
  而实测 `load1=1.8`，旧逻辑报「建议 -j1」，agent 据此误判「没 CPU，不能派子代理」。
- **建议 -j 有下限**：`OK` 至少 `NPROC/2`(14)、`BUSY` 至少 `NPROC/4`(7)、`SATURATED` 才降到 1。它回答的是
  「这轮还能干多少」而不是「还剩几核」。
- **预算/预约余量 = 0 不等于不能干活**：只代表别再开满载构建；单线程编辑、读文档、**派子代理**都不受限
  （子代理几乎不吃 CPU，2026-12-01 起 `advice()` 也直说这句）。
- `--brief` 会写 `logs/load.last`；人类报告含本秒实测前 5 个 CPU 进程（谁在吃核一目了然）。
- `prompt.md` 已要求：重型构建/批量测试前先 `--brief`，BUSY/SATURATED 先 `--wait`。
- 外部调用一律套 `timeout -k`（硬规则 14）。

### 构建槽位预约：`build-slot`（2026-11-24）

`load.sh` 只看「此刻负载」，不知道别人**即将**开编。`build-slot` 补预约语义：谁在编、编几个核、何时到期，全落文件；
后来的人拿到的是「共享预算 26 线程 − 已预约」。`load.sh --jobs` 已自动取「负载」与「已预约」的较大者扣减。

```bash
build-slot list                                   # 公示板：在跑槽位 + 剩余预算
build-slot brief                                  # 一行（agent 用；写 logs/slots.last）
build-slot free                                   # 只剩整数：make -j$(build-slot free)
build-slot take y700-elden:kbuild-wifi --jobs 16   # 申请；余量不足只批余量，占满则退 3 并打印占用者
build-slot drop <id>                              # 收工必须释放（不写就用 --owner 批量：drop --owner y700-elden:kbuild-wifi）
build-slot run ncm:release -- cargo build --release   # 申请+注入并行度环境变量+退出即释放
build-slot renew <id> --ttl 7200                  # 长构建续租（默认 TTL 2h）
```

- 预算 = `nproc - 2`（28 线程 ⇒ 26，硬规则 17）；`--force` 只在确认别的槽位是僵尸时用。
- **未验证槽位（`take` 不传 `--pid`）的 TTL 强制 ≤ 1800s**（2026-12-01）：没有 pid 就只能等 TTL，默认 2h
  会让一条忘 drop 的槽位在别人完全空闲时占满预算。`run` 自动用自身 pid，不带这个限制。
- **预约满了但机器很闲时不硬拒**：`take` 会现读 `load1`，若 `BUDGET − load1 ≥ 8` 就按实测放行（打印提示），
  而不是退 3 让人干等；真要清干净还是 `drop --force` 僵尸槽位。
- 状态目录 `${XDG_RUNTIME_DIR}/build-slots/`（重启自清），每条槽位带 TTL + pid 探活，所有子命令先 reap；
  `list` 会标「快到期」/「pid 已不在」/「未验证」——看到僵尸槽位别硬等，直接 `drop --force`。
- `run` 注入：`MAKEFLAGS`、`CARGO_BUILD_JOBS`、`CMAKE_BUILD_PARALLEL_LEVEL`、`NUM_JOBS`、`SLOT_JOBS`/`SLOT_ID`（手写 `-j` 用 `$SLOT_JOBS`）。
- 约定：**开编前 take、收工后 drop**；拿不到槽位说明真有人在编，先做单线程活或 `take --wait 600`。

### 内存预算预约：`mem-slot`（2026-11-26）

起因：一次 `cargo test --tests` 同时起 14 个 `rust-lld`，单个 1.8–4.4GB，峰值 ~24GB，把 30G 内存 + 16G swap
一起打满，PSI `full avg10` 到 12%，整机停等 1.5 小时。CPU 有 `build-slot` 管「几个核」，但没人管「几 GB」。
`mem-slot` 补的是同一件事的内存版：**谁要占多少内存先登记，后来的人拿到「总预算 − 已预约」**。

```bash
mem-slot list                                       # 公示板：槽位 + 实时可用/swap/PSI + 结论
mem-slot brief                                      # 一行（agent 用；写 logs/mem-slots.last）
mem-slot avail                                      # 现在还能安全申请多少 MB（整数）
mem-slot avail --mb 8G                              # 够就 "OK <余量>"，不够 "NO <余量>" + 退 3
mem-slot take lobcorp:ui-tests --mb 12G --ttl 1800  # 申请；余量不足只批余量，占满退 3 并打印占用者
mem-slot drop <id>                                  # 收工必须释放
mem-slot run lobcorp:ui-tests --mb 12G -- cargo test --tests   # 申请+注入 MEM_SLOT_MB+退出即释放
mem-slot run lobcorp:ui-tests --mb 6G --enforce -- cargo test --tests
                                                    # 关进 cgroup：超额只杀它自己，不拖整机
mem-slot pressure                                   # 诊断：PSI + 按进程名聚合 RSS 前 10 + VmSwap 前 8
mem-slot watch --interval 10                        # 前台采样（10s 粒度，sar 只有 10min 会漏尖峰）
mem-slot timeline --since 15:00 --spikes            # 回溯：只看压力上升段
```

- 预算 = `MemTotal − 保留量`，保留量默认按总内存 **20% 现算**（下限 3G；2026-12-01 由 25%/4G 放宽），
  所以换机器不用改脚本；
  要固定就用 `MEM_SLOT_RESERVE_MB=<保留MB>` 或 `MEM_SLOT_BUDGET=<总额MB>` 覆盖。具体数字永远现取（`mem-slot brief`）。
  **swap 不计入额度**：zram 是「内存换内存」（压缩后仍占真内存），盘 swap 慢一个量级——都只是冲击垫。
- 双闸：除了预算余量，`take` 还实时要求 `MemAvailable − 申请量 ≥ 1536MB`（2026-12-01 由 2048 放宽），
  所以别人没登记的常驻大户也会被计入。
- 预算满时不代表「不能干活」：单线程编辑/读文档照旧，只是别起链接/模拟器/大测试。
- 状态目录 `${XDG_RUNTIME_DIR}/mem-slots/`（重启自清），TTL 默认 2h + pid 探活；**未验证槽位（不传 `--pid`）
  TTL 强制 ≤ 3600s**（2026-12-01）；`list` 会把「实测 RSS 超申请值」「存续 >30m」「pid 已不在」「未验证」标出来
  ——看到僵尸直接 `drop --force`。
- `--enforce` 用 `systemd-run --user --scope -p MemoryMax=<N>M -p MemorySwapMax=0`：cgroup 内 OOM 杀掉命令本身，
  实测申请 200M 却要 1.2G 的进程被 rc=137 干掉、整机内存纹丝不动。适合编译/链接这类内存不可预测的批处理。
- `pi-load --brief/--json` 已并进「内存可申请 / 已预约 / PSI_full10」字段，起活前一条命令就能看全。

### 为什么要 `residual.sh`（2026-11-14 加的）

仓库里的 `.pi/memory|plans` 只记「已想清楚要做」的待办；**真正被断电/断网掐断的活往往什么都没写**，
只在会话 jsonl 的最后几轮里（还包括 `$HOME` 级的临时任务）。`prompt.md`「一轮怎么做」第 1 步就是它：

```bash
~/.pi/boot-agents/residual.sh --brief    # 判据：末条 assistant 不是正常结束/无收尾文字/文件含 NUL
```

收尾只报告未完成项（2026-11-15 用户定），不自动写明天的任务清单；明天拉什么会话由 `projects.conf` 决定。

### 自续轮：`pi-auto` 的 `auto_switch`（2026-12-05，取代 pi-loop-core 的 grow_loop）

agent 每轮收尾时自己判断「还剩什么」→ 还有 `local-actionable` 的活就保持续轮开关开着
（`auto_switch({action:"on"})`；无人值守会话默认已开）→ 只剩人工/审批/环境门就 `auto_switch({action:"off"})` 收工。

- **没有轮次上限、也不识别"收工"文本**：插件只在 `agent_before_settle` 追加一条续轮草稿并 `continue:true`，
  开关关掉才停；夜间 hardstop 是唯一的外部强制关闭。
- 等外部异步件（CI / 排队作业 / 几分钟）不再"排轮"，**直接在轮内 `sleep`**；等子代理不必 sleep，完成会原生唤醒。
- 跨会话/首次拉起由**服务**负责：`run.sh` 拉起、`watchdog.sh` 续接前读 `state/auto/session-*.json` 的 `keepAlive`。
- 旧的 `pi-loop-core`（`grow_loop` / `loop_switch` / `/loop` / `state/loop-core/`）已于 2026-12-05 退役删除。
- 想停：`nudge.sh --done`（按会话或 `--all`）或在会话里说一句话。

### 会话内续轮开关 `auto_switch`（2026-12-05，配合 `pi-auto`）

真值在 `~/.pi/agent/state/auto/session-<pid>.json` 的 `keepAlive`（按 `cwd` 找最新一份）。
会话里 agent 用 `auto_switch`、人用 `/auto on|off|status`；自动化三处接线：

| 时机 | 动作 |
|---|---|
| 新会话启动（`run.sh`） | 不写开关：无人值守会话（`PI_BOOT_SESSION_ID` 等）默认 `true`，手开会话默认 `false` |
| `pi-ctl go` / `pi-ctl "消息"`（用户显式指令） | 写 `true` —— 显式授权才续轮 |
| 夜间收尾 23:00 / 复核 / 硬截断（`wrapup.sh`） | 写 `false` —— 服务刹车，关续轮 |
| `watchdog.sh` 发现会话死了 | `keepAlive=false` 时**不复活**（避免反复复活已明确收工的循环），记一条 NOTE |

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

需要人回答/授权时，目前只写进 stop proof 与 summary。后续计划走 **pi-wechat-gateway**（2026-12-04 已切流的唯一微信通道；
旧 `wechat-assistant*` 插件与凭据副本已于 2026-12-05 退役删除）：`notify_user(priority="urgent", requiresReply)`
把「问题 + 选项」发到微信，回复经网关路由回会话（轮内 sleep 等，超时按 no-op 停）。
**本期不实现**；实现前先解决凭据最小权限与消息去重（硬规则 2）。

## 一轮完整流程

1. **门禁**（`run.sh --all`，整批一次）：夜间窗口 `23:00–04:00` 不新起；**用户已在桌面就不自动拉起**
   （启动时已有 wayland/x11 会话 → 直接跳过；否则观察 `USER_GRACE_SEC=100s`，期间用户登录也跳过。判据
   `lib.sh:boot_user_desktop_session`：本用户 + Class=user + active/online + wayland/x11/mir）。
   `--now`（`pi-ctl`）与 `--force` 不受此限。单元 `WantedBy=default.target` + `Linger=yes` ⇒ user manager 一起来跑一次。
   每个会话另外各自查：今天已 `--done` → 跳过；已在跑 → 只接管；同目录已有托管 pi → 不开第二份。
   只打印：`run.sh --all --dry-run` / `pi-ctl plan list`。
2. **网络探测**（整批一次）：7890（mihomo/Bettbox）端口在听且过一次真数据探针才设代理；
   没有代理则看默认路由是否走 `enx*`（手机 USB 共享 ⇒ 直连外网可用）；都没有按「只有校园网」处理。
   结论写成一行到 `logs/env.last`（**不再进首条指令**）。
3. **网关保活**（整批一次）：踢一脚 `~/litellm/watchdog.sh`，再等 `127.0.0.1:4000/health/liveliness`（≤240s）。
   等不到 → 告警，整批不拉起。
4. **逐个拉起**：对 `projects.conf` 里每个 enabled 项目：`tmux new-session -d -s boot-<slug> -c <项目根>`
   跑 `agent-wrapper.sh --approve`；**首条指令 = `prompt.md`（唯一一份，~10 行）+ 清单里的【需求】（有才加）**。
   日志 `logs/boot-<slug>.log`。全部起完统一等 15s 检查 pane 是否已退出。
5. **agent 自己决定跑什么**（`prompt.md`）：先 `residual.sh` + `git status` + 本仓 memory/plans + `subagent({action:"list"})`；
   把工单拆成互斥 lane **并行派子代理**（`custom.ustc-pool/*`，同仓多 writer 用 worktree，设备/物理操作留父代理），
   父代理编排 + 独立复核测试；做完自测/提交/推送；构建前按 `load.sh` 的建议并行度；收尾写 `logs/summary-<日期>.md`，
   有活就保持 `auto_switch` 开着，只剩人工/审批/环境门就 `auto_switch off` + 写 stop proof 停。
   **重试门（2026-11-20）**：派发前后用 `scripts/dispatch-gate.sh begin/end <项目>:<任务>` 记账。
   429（`all_deployments_in_cooldown`）记 `end … 429` 后冷却 180s 再试；同 key 45 min 内已有 RUNNING
   只能 `subagent({action:"resume"})`/steer；6h 内满 4 波直接停并写阻塞原因（旧编排时代的教训：
   一条任务因重试堆出 7–8 个同名会话；工具已换 pi-subagents，门保留）。
6. **watchdog**：看管今天拉起过的所有会话（`state/<tag>.<日期>`，`--done` 标记后跳过）。
   死 → 告警 + 有界续接（成功/失败任一达上限 3 次/天即记 `capped.<日期>.<会话>` 不再拉；
   同目录有用户手开的 pi 就让路）；
   活 → 只在日志 90 分钟不增长时告警（无兜底提示，2026-11-19 删）；夜间窗口不续接。

## 常用操作

```bash
pi-ctl                                   # 起/接管；当前目录是项目 ⇒ 项目专项会话（旧名 pi-run 等价）
pi-ctl -C ~/y700-elden                   # 指定项目
pi-ctl "帮我看下 A 项目"                    # 已在跑=发消息；没在跑=用它当【本次请求】起一个
pi-ctl go                                # 标准口令「继续」：授权按 prompt.md 自判续轮或停
pi-ctl -l                                # 今天拉起过的会话（名/状态/目录）
pi-ctl status                            # 同上 + 最近告警 + timer 概览
pi-ctl plan list                         # 明天/本次开机拉哪些项目（enabled 清单）
pi-ctl plan                              # 编辑 projects.conf
pi-ctl all                               # 立刻按清单拉起所有 enabled 项目
pi-ctl logs boot-y700-elden              # tail 某个会话日志
~/.pi/boot-agents/load.sh --brief        # 全局 CPU 负载 + 建议 -j（pi-load 同）
pi-sudo probe                            # 免密特权入口自检（审计 journalctl -t pi-root）
tmux attach -t boot-home                 # 直接接管会话
~/.pi/boot-agents/nudge.sh --done        # 今天收工（当前目录对应会话）
~/.pi/boot-agents/nudge.sh --all --done  # 全部收工
~/.pi/boot-agents/run.sh --dry-run -C ~/y700-elden   # 只打印会做什么
~/.pi/boot-agents/wrapup.sh --inventory  # 手动落盘一次机器态（不碰会话）
~/.pi/boot-agents/wrapup.sh --dry-run    # 看夜间收尾会做什么
tail -f ~/.pi/boot-agents/logs/boot-home.log
```

## 进程模型：**一个守护进程**（2026-12-05）

```
systemd --user: pi-auto.service   ← 唯一常驻进程（pi-auto-daemon）
  ├─ 启动即      pi-orch batch       按 plan.json 拉起项目会话（门禁照旧）
  ├─ 每 10 分钟  pi-orch supervise   pane 死了续接 / 停滞告警（原 watchdog.timer）
  ├─ 夜间窗口     pi-orch night --auto  机器态落盘 + 兜底投递（原 nightly-wrapup.timer）
  └─ 每次 tick   plan.json 里过期的「当日提示词」→ 清空
```

- 原三个单元（`pi-boot-agents.service` / `pi-boot-agents-watchdog.timer` / `pi-nightly-wrapup.timer`）
  已 `disable`，单元文件保留作回滚；**排期只在守护进程里**，不再有第二个 timer。
- 会话内的一切（续轮、夜间注入）由插件 `extensions/pi-auto.ts` + `extensions/nightly.ts` 负责；
  服务只做「进程层」的事，给会话说话一律走 mailbox。

### 唯一计划文件 `plan.json`（当日提示词次日自动清空）

```bash
pi-orch plan               # $EDITOR 打开 ~/.pi/agent/state/auto/plan.json
pi-orch plan list          # 开关/目录/需求 + 当日提示词
pi-orch plan today "…"     # 设今天的额外要求（只当天注入，明天 tick 自动清空）
pi-orch plan today ""      # 提前清掉
```

```json
{ "today": { "date": "2026-12-05", "prompt": "今天顺手把 docs-health 清完" },
  "projects": [ { "dir": "~/y700-elden", "enabled": true, "prompt": "常驻需求（可选）" } ] }
```

`projects.conf` 仍可读（回退），但新装/迁移都用 `plan.json`：`pi-orch plan migrate` 幂等生成。

## 夜间收尾（2026-12-04 改形态：会话内投递为主，脚本只落盘 + 兜底）

**为什么不再是脚本扫进程**：收尾提醒是「伴随会话」的能力——会话自己知道自己在不在工作。
所以它住在扩展里。**2026-12-05 起这个扩展就在本仓**（`extensions/nightly.ts`，settings 里
`../../pi-plugins/boot-agents`）——原来独立成仓/打算发 npm 的 `pi-nightly` 已并进来：

- 它只在无人值守的夜里有效，时刻表读本仓 `nightly.json`，心跳/唤醒写本仓 `state/nightly/`，
  `wrapup.sh` 又拿它的心跳当「已覆盖」判据 ⇒ 三者是一套东西，分仓只会让契约漂移；
- 因此它**不再单独发布**，随 boot-agents 一起演进（`npm test` 在仓根跑那 12 条扩展用例）。

扩展本身：

- 每个活着的 **TUI/RPC** 会话都自动加载 ⇒ 「谁在工作」不用猜，也不需要 `capture-pane`/日志空闲分钟；
- **子代理**（foreground child）不加载 ambient 扩展；即便加载，扩展也按 `PI_SUBAGENT_*` 主动退出 ⇒ 收尾永远只找父会话；
- 投递用 `pi.sendUserMessage(..., {deliverAs:"followUp"})`，**真正进入上下文**、会起一轮（忙时排在本轮之后）。

| 时刻（平日 / 周末） | 阶段 | 会话内发生什么 |
|---|---|---|
| 23:00 / 23:00 | notify | 注入收尾指令；写 `state/auto/wake/<slug>.json`（`status=unknown`，只证明「今晚还活着」）；续轮开关**不动**（收工由 agent 自己 off） |
| 23:10 / 23:45 | finalize | 再注入一条「最后一轮，落盘后停」；仍不强行关开关 |
| 23:20 / 23:55 | hardstop | 注入「立即落盘后停」；**强制**把 `keepAlive` 置 false；之后断电由外部电源执行（硬切，没有优雅关机窗口） |
| 23:30 / 24:00 | （断电） | 本地不做任何事；`pi-auto.service` 的夜间窗口只负责机器态快照与兜底投递 |

**时刻表与文案的唯一来源**是 `~/.pi/boot-agents/nightly.json`
（`notify` / `finalize` / `hardstop` / `break.{weekday,weekend}` / `weekend.{finalize,hardstop}` / `messages.*`）。
bash 侧 `lib.sh` 的 `boot_notify_clock` / `boot_finalize_clock` / `boot_hard_stop_clock` / `boot_night_phase`
与扩展读同一份文件、同一套判据；临时覆盖用 `BOOT_NOTIFY_AT` / `BOOT_FINALIZE_AT` / `BOOT_HARD_STOP_AT` / `BOOT_BREAK_AT`。

**明天要不要拉起本仓**：会话在收尾时调工具 `night_wake({tomorrow:"…"})` 写
`state/nightly/wake/<slug>.json`（`status=need-followup`），或 `night_wake({done:true})` 表示已收工。
不调用 = `unknown`，早间只按 `projects.conf` 决定。这是「被点名」的机器可读形态，早间 runner 只读这个文件，不猜日志。

**脚本与扩展谁说话**（避免同一句话投两遍）：

- 扩展在会话里写 `state/nightly/heartbeat/<pid>.json`（30s 一次，退出即删），内容含 `pid` 与 `cwd`；
- 脚本**逐会话**判覆盖：`nightly_covers_cwd` 用于托管会话（`nudge.sh` 路径）、`nightly_covers_pid` 用于手开交互会话（`mailbox-send --pid` 路径）；
  被覆盖的跳过，没覆盖的按老路兜底 —— 这样「同一晚既有装了扩展的新会话、也有没装的旧会话」时不会整批让路；
- 显式 `--notify` / `--finalize` / `--hard-stop` 是人工操作，**永远照旧执行**（覆盖判据仍生效，避免与在场扩展双发）。

夜间阶段由 `pi-auto.service` 在窗口内每 5 分钟触发一次（脚本按 `nightly.json` 判阶段、每阶段每天一次），职责只剩「机器态落盘 + 兜底」
（timer/单元名沿用历史名字，代码已在本仓 `wrapup.sh`）；
`state/_nightly.json` 现在也去重 `inventory`（同一晚只落一份快照）。
`hard-stop` 只对「未被扩展覆盖」的会话发硬截断/`--done`；扩展覆盖的会话由硬截断消息自己停，
**不再无差别 kill**（硬切前少一次写坏风险）。

**消息通道（2026-12-04 P1 起）**：`pi-orch msg` / `nudge.sh <消息>` 不再 `tmux send-keys`，统一走
`mailbox-send`（会话内 `sendUserMessage`，忙时排本轮之后）。打键只是往输入框敲字，会跟用户/扩展抢输入，
也不保证进上下文；tmux 从此只剩 pty 职责：新建/respawn/attach/日志。
`capture-pane` 仅剩 `run.sh` 启动后回显一次（人看的，不是判据）。投递出没出，看
`~/.pi/agent/mailbox/logs/delivered.log` 或 `pi-orch msg -n "…"` 干跑。

自查：

```bash
~/.pi/agent/bin/mailbox-send --list        # 谁在线（mailbox 名册）
ls ~/.pi/agent/state/nightly/heartbeat/    # 扩展心跳（正在跑的会话；wrapup 用它判「已覆盖」）
cat ~/.pi/agent/state/nightly/wake/*.json  # 明早拉起清单
~/.pi/boot-agents/wrapup.sh --inventory    # 只落盘，不碰会话
~/.pi/boot-agents/wrapup.sh --dry-run      # 看夜间会做什么
~/.pi/boot-agents/scripts/gate-nightly.sh  # 门禁：形态/双语时刻/覆盖判据/扩展单测（--full 加 RPC 冒烟）
journalctl --user -u pi-nightly-wrapup -n 50 --no-pager
```

彻底停用收尾：`systemctl --user stop pi-auto.service`（或在 `nightly.json` 把时刻推到 23:59 之外；扩展仍会在会话内注入；
要连扩展一起停就把它从 settings 的 packages 里去掉，或设 `PI_NIGHTLY_OFF=1`）。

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
- **跨仓依赖已清零（2026-11-27）**：pi-guard（实体在 `~/hw-stability`）退役删除，agent-wrapper 直接 exec pi；
  `boot_notify` 也改回自带 notify-send（不再转调 hw-notify）。本仓与 hw-stability 现在只有人的层面引用，无代码依赖。
- **会话名只许 `[A-Za-z0-9_-]`**：slug 化在 `boot_session_resolve`；`.`/`:`/空格会让 `tmux -t` 目标解析出错。
- **日志会无限长**：`run.sh` 拉起前若某会话日志 > 64MB 就压缩归档到 `logs/archive/`，保留最近 7 份。
- **预约板自己会变成瓶颈（2026-12-01）**：两条 `pid=0` 的槽位（手动 take 没给 `--pid`）靠 2h TTL 兜底，
  实测 `load1=1.8` 却报「剩余 0 / 建议 -j1」，项目 agent 据此判「没 CPU，不能派子代理」。
  修法三层：未验证槽位 TTL≤30m、`take` 在实测很闲时按实测放行、`load.sh` 把预约钳到 `load1+6` 并给建议度下限。
  **改预算类脚本后先 `build-slot list`/`pi-load --brief` 自检数字是否与实测自洽**，别只看阈值。
