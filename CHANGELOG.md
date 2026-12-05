# CHANGELOG

## 0.5.0 (2026-12-05)

- 新增工具 **`auto_today`**：agent 写今日补充（`today.prompt`）的唯一通道，作用域**默认 = 会话 cwd**
  （每个会话天然隔离）。跨项目写 / 广播 / 覆盖别人当天的补充 **第一次只拦截并警告**（不落盘），
  用同样参数第二次调用才生效（10 分钟内，按 `作用域+全文` 绑定）。
- `checkTodayWrite` 纯函数 + `todayHash`（与 lib.sh `pi_plan_today_hash` 同口径，互测）；
  写成功后按 CLI 语义清作用域内 enabled 的 `retired/`、重置 `deliveredTo`。
- 回归：`项目内直写 / 跨项目两次 / 广播两次 / 改字重新确认 / 覆盖拦截 / clear 两次`；
  阴性对照（把守卫短路成放行）⇒ 2 条测试红。

## 0.4.1 (2026-12-05)

- 修 bug：`plan.json` 的 `today.prompt` 原先是全局字段，**单个项目的一次性简报会被当成全员补充
  投进所有 enabled 会话**（2026-12-05 07:40 limbus-auto 的跑批简报投到了 y700-elden / pi-plugins /
  lobcorp-remake-rs）。新增 `today.dir` 作用域：空 = 广播，非空 = 只投给该目录；
  `hash` 覆盖 prompt+dir，改作用域同样触发重投。
- CLI 硬线：`pi-auto plan today` 必须显式给 `-C <目录>` 或 `--all`，缺了打印用法并退出 2
  （不再默认广播）；`plan list` / `status` / `sync -n` 都会显示作用域。
- `scripts/limbus-morning.sh` 改为 `plan today -C "$REPO"`；回归测试覆盖
  「作用域外拿不到 / 改作用域重投 / 广播可用」。
- 服务单元 `KillMode=mixed → process`：tmux server 是 daemon 的子进程（同一 cgroup），mixed 在
  `systemctl --user restart` 时会把整个 cgroup KILL，连正在跑批的会话一起杀掉（2026-12-05 09:33 实证）。
  改成 process 只杀主进程；实测重启后 pane/pi pid 不变、批进程照跑。

## 0.4.0 (2026-12-05)

- 新增 agent 入口 **`auto_schedule`**（工具）：`mode:"once"` 触发一次后 prompt 自动清理，
  `mode:"recurring"` 每天到点触发且 prompt 不改就不变；`when` 自带宽松解析
  （`明天 07:40` / `明早七点` / `2026-12-06 07:40` / `07:40` / `+90m` / `每天 07:40`）。
- `plan.json` v2：新增 `schedules[]`（`at`/`atEpoch`/`time`/`firedAt`/`lastFiredDay`）、
  `projects[].until|oneoff|schedRevive`；一次性/长期 prompt 生命周期硬区分。
- 并发：CLI 与扩展共用 `<plan>.lockdir`（mkdir 原子 + pid 判活），写入临时文件 + rename。
- CLI：`pi-auto schedule list|once|daily|rm|on|off`、`pi-auto service status|install|uninstall|log`；
  `sync` 先处理到点预约；`PI_AUTO_DRY_LAUNCH=1` 干跑。
- 打包：npm 包 `pi-auto-unattended`（bin `pi-auto` / `pi-auto-daemon`，systemd 模板 `systemd/pi-auto.service`）；
  npm 安装时日志落 `$XDG_STATE_HOME/pi-auto/logs`，不再写进 node_modules。

## 0.3.0 (2026-12-04)

- 收敛为三件事：`pi-auto.service`（`pi-auto-daemon`）、会话内插件 `extensions/pi-auto.ts`、唯一 CLI `pi-auto`。
- 夜间收尾/watchdog/wrapup/nightly 全部退役；`retired/<slug>.json` 当天有效。

## 0.2.0

- `plan.json` 项目清单 + 当日补充（`today.prompt` 跨天清空、`hash` 变更重投）。
- 中断/上游错误改走 pi-mailbox 轻推（15s→30s→1m→2m→5m，有界退避）。
