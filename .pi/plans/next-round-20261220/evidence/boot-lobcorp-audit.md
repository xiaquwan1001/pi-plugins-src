# boot 全链路只读审计 + lobcorp 规划会话拉起缺口（lane b · evidence）

> lane b（只读，2026-12-20）｜未改任何产品源码/配置/计划文件，未启动/停止服务、未触发 boot（只跑了零写盘的 `--dry-run` 读数）、未写 boot-sessions.json、未碰设备、未 commit。
> 代码锚点 = `/home/xuqianhui/pi-plugins`、`/home/xuqianhui/pi-hub`；运行态 = `~/.config/pi-hub/*`、`~/.config/systemd/user/*`、`~/.pi/agent/state/*`、`/home/xuqianhui/lobcorp-remake-rs/.pi/*`。
> 日期口径：日志 `journalctl` 为 CST（UTC+8），`boot-state.json`/`audit.log` 为 UTC。

## 0. 只读实测命令与读数（可复算）

| # | 命令 | 读数（2026-12-20 约 12:15–12:25 CST） |
|---|---|---|
| C1 | `cat ~/.config/pi-hub/boot-sessions.json` | 7 条 sessions **全部 `"enabled": false`**（行号 10/15/23/28/33/38/43）；`limits.kickoffsPerDay=5`；含 lobcorp 两条：plain 条目（:13-15）+ `every:"*/30 * * * *"` 保活条目（:18-23，name=`lobcorp 自主迭代保活（每 30 分钟无 live 会话则拉起）`，`enabled:false`） |
| C2 | `cat ~/.config/pi-hub/boot-list.txt` | `:2 @at 2026-12-20T09:00`；`:3 plugin pi-hub y700 lob`（4 别名，唯一自动拉起 lobcorp 的现行通道） |
| C3 | `cat ~/.config/pi-hub/boot-aliases.tsv` | `lob /home/xuqianhui/lobcorp-remake-rs`（另 4 条：plugin/pi-hub/y700/cross-gate） |
| C4 | `cat ~/.pi/agent/state/taskboard/boot-state.json` | `runs`: `lobcorp-remake-rs\|schedule = 2026-12-20T01:00:51.378Z`（=09:00 CST），`lobcorp-remake-rs\|boot = 2026-12-17T23:40:05.113Z`；`days.2026-12-20.lobcorp = {kickoffs:1}` |
| C5 | `systemctl --user list-timers --all \| grep -E 'taskboard\|handoff'`；`is-enabled/is-active` | `taskboard-boot-schedule.timer` enabled+active（`OnCalendar=*:0/5`，`:6`）；`taskboard-pump.timer` enabled+active（15s）；`taskboard-boot.timer` **disabled+inactive**；`pi-handoff-watch.path` enabled+active（timer disabled）；`pi-hub.service` enabled+active |
| C6 | `journalctl --user -u taskboard-boot-schedule --since '2026-12-20 08:55' --until '2026-12-20 09:10'` | 09:00:51 `BOOT skip cwd=/home/xuqianhui/lobcorp-remake-rs reason=disabled`（常驻条目）；同时 4 条名单 `BOOT ok ... source=list alias=lob/plugin/pi-hub/y700`；lobcorp 拉起 id=`253749be-e488-4f34-9a53-ab4c52373b06` |
| C7 | `journalctl --user -u taskboard-boot-schedule --since '2026-12-20 11:50'` | 每 5 分钟：lobcorp 常驻条目 `reason=not_due`/`disabled`，名单 `lob` `reason=ran_recently source=list alias=lob`；无 `open` |
| C8 | `journalctl --user -u taskboard-pump --since '2026-12-20 08:00'` | 每 15s 全部 `(nothing to dispatch)` |
| C9 | `python3` 只读 `board.db` + `cat lobcorp-remake-rs/.pi/taskboard-pointer.md` | 板 `lobcorp-remake-rs-b6b4b57b`：`board_config.max_parallel=4`；`active=171 ... ready=0 doing=0 blocked=0`（pointer.md:8）；tasks 中标题含 规划/planner/并行度 = **0 条**；recent events 末条 `notify.failed/expired`（target `session:c2802c80-…`） |
| C10 | `curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:6768/v1/sessions?live=1`（只读） | live 4 个；lobcorp 唯一 live：`d82cd76a-6e03-42ac-861e-39ff86e036d9`，`name:null`，`firstUserText:"规划任务并派发"`，`pid:1272361`，`startedAt 2026-12-20T04:06:05.524Z`（12:06:05 CST） |
| C11 | `journalctl --user -u pi-hub --since '2026-12-20 11:50' \| grep d82cd76a` + `audit.log` | 12:06:05 `POST /v1/sessions 201` 后 12:06:06 `POST /v1/sessions/d82cd76a…/prompt 200`；audit：`boot-brief skip reason=no-boot-flag cwd=~/lobcorp-remake-rs`（= 无 `boot:true`，非 boot 通道，是手动在 hub UI/CLI 建会话并投「规划任务并派发」） |
| C12 | `~/.pi/agent/bin/handoff-watch --list` + `tail audit.log` | allow.json（`defaultEnabled:false`）lobcorp `enabled:true`；审计只有 `skip reason=live-owner` 与 2 条 `handoff`（01:10:35Z 起自 `253749be`），无「规划会话被 stop 后拉起」记录 |
| C13 | `PI_HUB_TOKEN=… node pi-taskboard/bin/taskboard.mjs boot --tick schedule --dry-run --json`（零写盘） | `sessionsTotal=11`，`liveBefore=4`，`willOpen=0`；五条 skip：lobcorp 常驻 `not_due`，四条名单 `ran_recently`；`quota.kickoffsToday` 每项目 1 |
| C14 | `stat` 复核配置 mtime | `boot-sessions.json` 2026-12-19 16:18、`boot-list.txt` 2026-12-19 23:54、`boot-state.json` 2026-12-20 09:00:51（dry-run 未写盘） |

## 1. 现状 boot 通道（全链路，按触发源枚举）

1. **taskboard boot `--tick schedule`（常驻主通道）**
   - 单元：`~/.config/systemd/user/taskboard-boot-schedule.timer:6`（`OnCalendar=*:0/5`，`Persistent=true`）→ `.service:12` `taskboard boot --tick schedule --wait-ready 60s`。
   - 逻辑 owner = `pi-taskboard`：`src/boot/run.mjs:174` 合并 `boot-sessions.json` 常驻项与 `boot-list.txt` 名单（`src/boot/run.mjs:109-174`，解析在 `src/boot-list.mjs`）；判定链 `src/boot/decide.mjs:60 schedule.run` → `:65 covered` → `:69 disabled` → `:73 inactive` → `:77 missing_dir` → `:81 live` → `:86 expired` → 配额 → `too_many_live`（`decide.mjs` 同文件）。
   - 拉起：`run.mjs:387` `POST /v1/sessions` 带 `boot:true`（`:393`），hub `src/server.mjs:3078` 建会话、`:3095` `wantBoot`、`:3114` 回显 `boot`；子进程带 `PI_HUB_BOOT=1` → `pi-auto-boot/src/units/boot/index.ts:79` 闸一 + `:85` `reason==="startup"` 闸二 → 投 `.pi/boot/INBOX.md`（≤24h）与 `.pi/boot/pointers`（`config.mjs:197 bootBriefUsable`）。
   - 状态/去重：`~/.pi/agent/state/taskboard/boot-state.json` v2（`src/boot/ledger.mjs:BOOT_STATE_FILE`）；`maxLive` 读 `~/.config/pi-hub/settings.json:2` 得 30（`src/boot/hub.mjs:resolveMaxLive`）。
2. **taskboard boot `--tick boot`（开机一次性）**
   - 单元：`taskboard-boot.timer:6` `OnBootSec=90s` + `--desktop-grace 5m`。**当前宿主 `disabled+inactive`**（C5）⇒ 该通道实际不生效。
3. **taskboard pump（任务派发，非规划）**
   - `taskboard-pump.timer`（15s）→ `taskboard-pump.service:12` `taskboard pump --once`（flock 单实例）。
   - 逻辑：`pi-taskboard/src/pump.mjs:154-170` `readyTasks` 只取 `state='todo'` 且依赖满足；`pump.mjs:470+` 用 `pi-peer-agent --cwd … --kickoff-file … --source auto` 拉 worker。**它只对板上 ready 任务生效，不建「规划/父会话」**；lobcorp 板 `ready=0` ⇒ 每拍 `(nothing to dispatch)`（C8）。
4. **pi-handoff-watch（会话退出接手，事件驱动）**
   - `~/.config/systemd/user/pi-handoff-watch.path:11` `PathChanged=~/.pi/agent/state/auto/takeover/trigger` → `pi-handoff-watch.service:28` `handoff-watch --once`（`PI_TAKEOVER_ARMED=1` + allow.json 白名单，lobcorp 开）。
   - 明确边界（`~/.pi/agent/bin/handoff-watch` 头部 docstring 第 6–19、42–43 行）：只认 **pi-auto 在 `session_shutdown` 时写的 `state/auto/next/*.json` marker**；「不是 pi-auto 写的 marker 一律不认；子代理/print/json 会话不产生 marker；崩溃且没留 marker 的会话不在 P0 范围」。动作是 `pi-session-spawn --source handoff` 或回退 `POST /v1/handoff`（`src/server.mjs:3135`）。**无 marker 的 stop/kill/reap 不会触发**。
5. **hub 薄接口（不再调度）**
   - boot 判定/CLI/单元已在 hub 0.63.2（B4 瘦身）删除（`/home/xuqianhui/pi-hub/.pi/plans/boot-slim-b4/PLAN.md` §1）；hub 只保留 `POST /v1/sessions {cwd,name,model,boot:true}`（`src/server.mjs:3078-3125`、`boot` 透传 `:3092-3095`）、`GET /v1/sessions?live=1`（`:2882`）、`POST /v1/handoff`（`:3135`）、`GET /v1/health`、idle reap（`src/config.mjs:47 IDLE_MS=10min`）。
   - `boot-sessions.json` 属插件侧配置（hub `src/cli/uninstall.mjs:28` 只保留不管理）；`boot-inbox-converge` 已收敛为单通道：hub 只 spawn + boot 位，首轮正文归 `pi-auto-boot`（`/home/xuqianhui/pi-hub/.pi/plans/boot-inbox-converge/PLAN.md`）。
6. **手动通道（现行实际最常用）**
   - hub Web/CLI `POST /v1/sessions` + `POST /v1/sessions/:id/prompt`，如 12:06 的 `d82cd76a`「规划任务并派发」（C10/C11）。

## 2. lobcorp「规划任务的会话停止后无法拉起新规划会话」根因（配置 / 判据 / 入口 / owner）

**「规划任务会话」的现状指认（证据）**：lobcorp 每轮由一个「规划并派发」父会话驱动（`.pi/prompts/round.md` §一/§二；`.pi/boot/STANDING.md`「所有者硬要求：同一时刻至少 2 个活跃会话」「派发并行」），另有常驻「并行度规划 peer」（`.pi/memory/USER.md:29-30`、`.pi/state/parallelism-peer.json:2 role=parallelism-planner`、`:9 howToWake=「每轮开工先查 session 是否活着；不活则 spawn_peer_session 重拉」」）。当前 live 的规划会话 `d82cd76a` 的首条 user 文本正是「规划任务并派发」（C10）——即「负责规划任务的会话」目前是**靠人/靠上一个活会话手动开**的，不在任何自动调度表里（板 tasks 中 0 条 planner 任务，C9）。

### 2.1 配置现状
- 唯一可能「无 live 会话就每 30 分钟拉起」的常驻保活条目被**显式关闭**：`~/.config/pi-hub/boot-sessions.json:17-24` `enabled:false`（7 条全 false，C1）。`journal` 证：09:00 对该条目打印 `BOOT skip ... reason=disabled`（C6）。
- 名单层（`boot-list.txt:2-3`）只有**每日一次**的 `@at 2026-12-20T09:00`；今日 09:00 已消费（`boot-state runs lobcorp|schedule = 01:00:51Z`，C4），此后所有 tick 均 `ran_recently`（C7/C13），下一轮要到次日 09:00（或人改写 `@at`）。
- `limits.kickoffsPerDay=5`（`boot-sessions.json:3-4`）：即使重开 every 条目，cwd 级每日上限 5 次；`maxAgeHours`=24 也受 hub `lastUsedAt` 影响。
- `~/.config/pi-hub/settings.json:2` `maxLive=30`（非瓶颈）；`.pi/boot/` 只有 `pointers`（指向 STATUS/PLAN/STANDING/round.md/parallelism-peer.json）**无 INBOX.md**；即使用 boot 拉起，首轮简报是通用「开工三步」，不是「规划任务并派发」的角色指令（`pi-auto-boot/README.md` 边界）。

### 2.2 判据现状（为什么其它通道也补不上）
- `boot/decide.mjs:81` `if (liveKeys.has(realCwd)) skip("live")`：判据是 **cwd 粒度**，只要 lobcorp 还有任一 worker 活，就不会再拉规划会话；反过来规划会话停止而 worker 仍活时也永远 `skip live`。判据里**没有 role/name/firstUserText 维度**。
- `boot/decide.mjs:69 disabled` + `scheduleDecision`（`schedule.mjs`）：disabled 直接 skip；`at` 条目 `last>=at` 后 `ran_recently`；every 条目同理。→ 现状 09:00 后 lobcorp 恒为 skip（not_due/disabled/ran_recently）。
- `pump.mjs:154` `readyTasks` 只认 `state='todo'`；板 `ready=0`（C9）且板里没有任何「规划」任务类型 → pump 结构上不会拉起规划会话。
- `handoff-watch` 判据：需 pi-auto marker（`state/auto/next/*.json`）+ 24h TTL + pid 已死 + 同 cwd 无 live + claim + 冷却 + stale-done 闸；「规划会话被 stop/被杀/被 reap」不产生 marker ⇒ 不触发（docstring 第 42–43 行明示不在 P0）。审计里也没有 stop 后的记录（C12）。
- `pi-auto` 的 `auto_switch off` / `session_handoff` 都要求**会话还活着**才能写 marker/交接；会话已停止则无主体执行。
- mailbox notify 对已停会话只会失败/过期（C9 `notify.failed`/`notify.expired`，target `session:c2802c80-…`），不能唤醒（另一条 lane m 处理边界）。
- hub `reap` 每 60s、idle 600s 回收（`src/config.mjs:47`、`src/server.mjs:2322-2329`）；回收不会产生任何「拉起继任」动作。

### 2.3 入口现状
- 自动入口实际只剩两条对 lobcorp 生效：`taskboard-boot-schedule.timer`（5 min，但 lobcorp 条目 disabled/ran_recently）与 `pi-handoff-watch.path`（只在有 marker 时）；`taskboard-boot.timer`（开机）在宿主 **disabled**；`taskboard-pump.timer` 15s 空转（ready=0）。所以「规划会话停止」后**没有**任何入口会再看它一眼。
- 所有入口最终都只能调 `POST /v1/sessions`（`server.mjs:3078`）或 `/v1/handoff`（`:3135`）；hub 侧无调度状态、无「缺角色会话」判定。

### 2.4 owner 现状（职责边界实测）
- 调度/判定/状态 owner = **pi-taskboard**（`docs/ownership.md:97`「boot 调度判定/状态归 pi-taskboard…hub 只留薄接口」）；配置 `~/.config/pi-hub/boot-sessions.json`、`boot-list.txt`、`boot-aliases.tsv` 由**插件侧/用户维护**（hub uninstall 保留，`uninstall.mjs:28`；`boot-minimal-20261218/DESIGN.md` 三层真源）。
- 会话创建/存活 owner = **pi-hub**（`POST /v1/sessions`、`boot` 透传、live 视图、reap、idempotency `clientRequestId` `server.mjs:2212/3117`）。
- 首轮正文 owner = **pi-auto-boot**（`.pi/boot/{INBOX.md,pointers}` 单通道）。
- **「规划会话」这个角色本身无 owner**：它既不在 `boot-sessions.json` 的语义里（条目只有 cwd/name/model/at/every），也不在 taskboard 板上（0 条 planner 任务），也不在 hub（hub 不认角色）；只有 lobcorp 项目内约定（USER.md/parallelism-peer.json/round.md）。⇒ 这是「缺口」的根：**角色没有可机检的存在性判据，因此没有任何调度器能判「需要拉起一个新的规划会话」**。

### 2.5 缺口清单（v1）
- G1 配置关闭：lobcorp `every:"*/30"` 保活 `enabled:false`；名单只每日 09:00 一次。
- G2 判据粒度：boot 只看 cwd 是否有 live（`decide.mjs:81`），不看「规划角色是否 live」，worker 活时会挡住规划会话重拉（反之规划死而 worker 活则无人补位）。
- G3 无角色语义：boot 条目/拉起 API 虽支持 `name`（`run.mjs:389`、`server.mjs:3107`），但规划角色无稳定 `name`/标记，live 行虽有 `name`/`firstUserText` 但无人用来判「规划会话存在」。
- G4 停止无事件：stop/kill/reap 不留 marker（handoff-watch docstring 边界），`session_shutdown` 的 trigger 只在 pi-auto 正常退出路径写；hub 无 session-stopped 事件给外部。
- G5 首轮非角色化：`.pi/boot` 无规划角色简报（无 INBOX；pointers 是通用开工三步），boot 拉起只会得到通用轮次会话。
- G6 pump 不能补位：板无规划任务类型、`readyTasks` 只认 todo（`pump.mjs:154`），板空转 `nothing to dispatch`。
- G7 配额/时间窗：全局 `kickoffsPerDay:5`（`boot-sessions.json:4`）与 every 30min 语义冲突（一天最多 5 次拉起）；`at` 条目 23h 补跑窗与 `ran_recently` 让每日名单只能命中一次（这本身是有意设计，见 `schedule.mjs` `AT_CATCH_UP_MS`）。
- G8 宿主 `taskboard-boot.timer` disabled（C5），无 at/every 的常驻 boot 条目实际不会跑。

## 3. 局限 / 未验证
- 未读取任何会话正文全文（只读首条 user 文本/审计行），未对 lobcorp 仓做写操作；未触发真实 boot（仅 `--dry-run` 只读判定，C14 证明配置 mtime 未变）。
- hub 运行二进制路径 `/home/xuqianhui/.local/share/fnm/.../pi-hub-server`（C5 ExecStart），版本号未从包 JSON 核实（`~/.pi/agent/npm/node_modules/pi-hub-server/package.json` 不存在；源码/计划证据按 `~/pi-hub` 仓库 + 0.63.2 发版记录 boot-slim-b4/RELEASE.md）。
- 未查平板 elden 侧（本 lane 只审宿主；`docs/night-ops.md` §2.2 列出平板有独立 timer/配置面）。
- 「规划任务会话」二义（每轮父会话 vs 常驻 `parallelism-planner` peer）需 owner 在商议稿 Q1 拍板；本审计对两者都成立（两者都不在自动拉起表里）。
