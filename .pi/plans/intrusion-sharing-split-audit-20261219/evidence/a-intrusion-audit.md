# Research: 最小化侵入与干扰（续）—— 全包运行时侵入面只读审计（lane A）

**审计时间**：2026-12-19｜**BASE**：`68977aa58a4933d795f7218eb15eec1ca6ee0bcd`（HEAD）｜**口径**：一律 `git show BASE:<path>` / `git grep BASE`，工作树未提交改动不作判据。
**上一轮**：`05dcdf7`（`.pi/plans/minimal-intrusion-audit-20261219/evidence/`：A 预注入提示词、B 消息注入开关、C 索引懒加载）。本报告承接 B 的「继续」：运行时侵入面（状态根/写盘、钩子、定时器/轮询、子进程、网络、env、全局槽、默认阈值、审计增长、systemd/CLI 外部副作用），不重复提示词字符预算与消息注入正文细节。

---

## 0 摘要

**实测数字（`measure-intrusion.mjs` 全仓源码口径，BASE 快照）**：`sourceFiles=207`、`intervals=6`、`timeouts=23`、`spawns=31`、`fetches=8`、`writeCalls=169`、`envReads=53`、`handlers=71`；`hookNames` 共 **20** 个：`agent_before_settle, agent_end, agent_settled, agent_start, before_agent_start, close, data, error, ev, exit, session_before_switch, session_compact, session_info_changed, session_shutdown, session_start, session_tree, tool_call, tool_execution_start, tool_result, turn_end`。

**Verdict**：**架构上多数侵入通道有边界、有专用状态根、写盘集中在 `~/.pi/agent/state/*`；但「默认开 + 缺总开关 + 常驻高频轮询 + 无界增长/外部副作用」四类问题仍在 BASE 存在**。最重的仍是上一轮 P0 的默认组合（`initialKeepAlive` 默认 `true`、`loopEnabled` 默认 `true`、夜间提醒默认 `23:30`）——BASE 复核**仍未反转**；其次每个交互会话在空闲态仍自带 3 个常驻定时器（mailbox `4000ms`、session-registry `15000ms`、session-integrity `15000ms`，合计约 **24 次/分钟/会话**），并伴随 169 个写调用点；外部副作用集中在 `pi-wechat-gateway`（systemd 单元写入并 enable）、`pi-peer-agent`/`pi-taskboard`（拉起新会话进程）、`web-search`（Firefox 临时 profile 与 `secret-tool` 子进程）。

**关键结论**：1）默认最小化 **未达标**（P0：keepAlive/loop/night 默认开）；2）轮询与钩子面 **缺统一 kill switch / 全局节流**（P1）；3）写盘与审计 **有轮转但无总量上限、每次 session_start 都写**（P1）；4）外部副作用 **多为显式 CLI 触发，但系统级写入不可逆/需显式 install**（P1）；5）全局 Symbol 槽与跨进程共享状态属可接受设计，但缺注销一致性测试（P2）。

---

## 1 方法与复算命令

1. **实测脚本**（仓根运行，只读 BASE）：
   ```bash
   node .pi/plans/intrusion-sharing-split-audit-20261219/legs/measure-intrusion.mjs
   ```
   输出：`rev=68977aa...`、`sourceFiles=207`、`intervals=6`、`timeouts=23`、`spawns=31`、`fetches=8`、`writeCalls=169`、`envReads=53`、`handlers=71`、20 个 `hookNames`（见 §0）。`measure-lib.mjs` 用 `git ls-tree -r` + `git show REV:path` 读快照，排除 `node_modules/archive/dist/test/tests` 与 `*.d.ts`。
2. **全包分项复算**（与脚本同正则，按顶层目录聚合，用于 §3 表）：
   ```bash
   python3 - <<'PY'
   import subprocess,re,collections
   B="68977aa58a4933d795f7218eb15eec1ca6ee0bcd"
   src=[f for f in subprocess.check_output(["git","ls-tree","-r","--name-only",B],text=True).splitlines()
        if re.search(r'\.(ts|mjs|cjs|js)$',f) and not re.search(r'\.d\.(ts|mts)$',f)
        and not re.search(r'(^|/)(node_modules|archive|dist|test|tests)/',f)]
   # 对每个文件 git show 后按 iv/to/sp/fe/wr/ev/hd 八项计数并聚合
   PY
   ```
   结果与 `measure-intrusion.mjs` 的八个总数逐项对拍一致（207/6/23/31/8/169/53/71）。
3. **锚点复核**：所有 `file:line` 均用 `git show BASE:<path> | nl -ba` 取得；未按工作树读取。`git status` 的并发脏改动不进入结论。
4. 上一轮报告仅作对照：`05dcdf7` 已指出 `initialKeepAlive`/`loopEnabled`/夜间提醒默认开（B 报告 §2）；本报告在 BASE 复核这些默认值**未变**，并补充上一轮未覆盖的定时器、写盘、外部副作用、env、全局槽与审计增长面。

---

## 2 全包侵入面总表（24 个 workspace 包 + 辅助面）

> 「默认」= 不设环境变量/配置时的行为；「频次」= 空闲态或典型触发频次；「写入/副作用」给 BASE `file:line`。

| # | 包 | 通道 / 触发 | 默认值 | 频次 | 写入 / 副作用位置（BASE file:line） |
|---|---|---|---|---|---|
| 1 | **pi-auto** | 8 个钩子（`agent_before_settle`/`agent_settled`/`agent_end`/`turn_end`/`session_tree`/`tool_execution_start`/`session_start`/`session_shutdown`）；loop/night/handoff/nudge；租约 heartbeat | keepAlive **true**、loop **on**、night **23:30**、handoff `remind` 35%、error nudge `auto`、idle nudge **0(关)** | 每轮 settle 可能续轮；夜间每日 1 次；settle 时提醒 | `pi-auto/extensions/pi-auto.ts:156,199,253`；`pi-auto/src/units/night.ts:22,34`；`pi-auto/src/units/session/idle.ts:18,25`；`pi-auto/src/units/session/boot-done.ts:27`（15s spawn 播报）；`pi-auto/src/units/boot/index.ts:170`（审计） |
| 2 | **pi-auto-timer** | 工具 `auto_timer`（显式）+ 2 个钩子；读盘恢复排期 | 仅显式 `auto_timer set` 才排；跨 `/new` resume 恢复 | 到点 1 次；`session_start` 扫一次 | `pi-auto-timer/extensions/pi-auto-timer.ts:53`；`pi-auto-timer/src/store.ts:101`（损坏文件 rename 备份）；状态根 `<state>/auto/timers` |
| 3 | **pi-auto-bg** | 工具 `auto_bg`（显式）+ 2 个钩子；后台进程 pid 轮询 | 仅显式才跑；超时保底 **6h**；轮询 **5s**（有活任务时） | 活动任务期间 1 次/5s；到点 TERM→10s→KILL | `pi-auto-bg/src/index.ts:35,128`（`PI_AUTO_BG_POLL_MS`）；`pi-auto-bg/src/store.ts:58`；`pi-auto-bg/extensions/pi-auto-bg.ts:52,67`；`state/auto/bg/<id>/out.log` |
| 4 | **pi-auto-core** | 共享库：状态根/审计/wake 合批/全局槽/排程 | 无扩展入口；`initialKeepAlive` 默认 true；`PI_AUTO_WAKE_MS` 50ms 合批 | 每次 `audit()` 追加一行；session_start 扫死件 | `pi-auto-core/src/state.mjs:56,66,68`；`pi-auto-core/src/paths.mjs:37,86,89`（2MB 轮转）；`pi-auto-core/src/wake.mjs:15`；`pi-auto-core/src/ports.mjs:9,12`（`globalThis[Symbol.for("pi.auto.runtime.v1")]`） |
| 5 | **pi-mailbox** | 常驻轮询（4s）+ 3 个钩子；drain 投递/GC | 总是启动；`POLL_MS=4000`；启动先 drain；GC TTL 7d/1d/5min | **1 次/4s**；启动 1 次 | `pi-mailbox/index.ts:93,212,221`；`pi-mailbox/src/delivery/drain.ts:30,160,177,233,266`（rename/rm 15 处）；`pi-mailbox/src/gc.ts:35,37,43`；`state/mailbox/presence` 与 inbox |
| 6 | **pi-peer-agent** | 9 源文件：8 个 spawn 调用；`spawn_peer_session` 工具（显式）；可选 peer 通知轮询 | 通知**默认 off**（opt-in `PI_SESSION_SPAWN_PEER_NOTICE`）；轮询缺省 5s 仅开启后 | 显式调用才 spawn；开启后 1 次/5s | `pi-peer-agent/src/peer-notice.mjs:69,80,361`；`pi-peer-agent/src/spawn-api.mjs:48,208,575`（provider 槽）；`bin/pi-peer-agent.mjs` CLI |
| 7 | **pi-agent-handoff** | 4 个钩子；`session_handoff` 工具（显式）；`PI_AUTO_HANDOFF=auto` 时 settle 派发；provider 全局槽 | handoff 默认 `remind`；kickoff 默认 pointer；audit 追加 | 每次 dispatch/refuse 1 行；会话级别显式 | `pi-agent-handoff/extensions/parts/events.ts:17,40,52`；`pi-agent-handoff/src/provider.ts:32,466`；`pi-agent-handoff/src/audit-log.ts:73`；brief 落盘 `src/brief.ts:109` |
| 8 | **pi-file-write-guard** | 5 个钩子（session_start/tree/compact + tool_call/tool_result）；写/删/截断/bash 四门 | **enabled=true**；4 门默认 `block`；bash 高频 kind `warn_after_block`；日志默认不写 | 每次 write/edit/bash 调用反应式 | `pi-file-write-guard/src/config.ts:71,79,84`；`pi-file-write-guard/extensions/write-guard.ts:77,82,242,246,363`（`PI_WRITE_GUARD_LOG` opt-in 才落盘）；`<cwd>/.pi/write-guard.json` 只读 |
| 9 | **pi-project-rules** | 5 个钩子；`tool_call` 阻断/confirm；项目 registry | 只有项目登记规则才生效；confirm 超时 **120s** | 每次匹配工具调用 | `pi-project-rules/extensions/project-rules.ts:13,22,25`；`pi-project-rules/src/gate.mjs:67`；`pi-project-rules/src/engine.mjs:32`；`bin/project-rules.mjs` 写 `<cwd>/.pi/rules`；`state/project-rules/**` |
| 10 | **pi-session-integrity** | 6 个钩子 + 15s 定时扫描；owner 指针/尾行修复 | enabled **on**（`OFF=off` 可关）；BEAT 15s、SCAN 60s、SCAN_MB 0（全扫） | 1 次/15s；原子锁临界区最多等 2s | `pi-session-integrity/src/guard.mjs:38,39,40,42,387,421`；`pi-session-integrity/src/owner.mjs:67`；`pi-session-integrity/src/paths.mjs:40`；`state/session-integrity/owners/<key>.lock/` |
| 11 | **pi-taskboard** | 工具（deferred）+ `session_start`；CLI `run/pump` 子进程；boot 探测 systemd | 交互会话自动 `setActiveTools(tool_search)`；boot 仅显式；CLI 显式；db 写入 | CLI 心跳 interval = ttl/3（≥1s）；boot `systemctl is-active` 超时 4s | `pi-taskboard/extensions/pi-taskboard.ts:387`；`pi-taskboard/src/cli.mjs:203,209`；`pi-taskboard/src/boot/decide.mjs:179`；`pi-taskboard/src/paths.mjs:11`；`state/taskboard/board.db`、`briefs/` |
| 12 | **web-search** | 工具 `web_search`/`web_fetch`/`web_providers`（显式）；7 个 fetch 调用点；`browserfetch` 子进程；`secret-tool` keyring | 仅工具调用才发网络；keyring 默认开（`WEBSEARCH_KEYRING=0` 关）；超时 5s、miss 缓存 30s | 每次搜索/抓取；Firefox 每次新 profile（未设持久 profile 时） | `web-search/src/client.ts:206` 与 5 个 provider；`web-search/bin/browserfetch.mjs:29,127,138,146,157`；`web-search/src/keyring.ts:14,17,52`；`web-search/bin/exec.mjs:40` |
| 13 | **pi-wechat-gateway** | 独立 systemd 进程（非扩展）；长轮询 35s；outbox 发送；CLI install/uninstall | 静默时段 **23:40–07:30**；节流 **1500ms**；重试次数默认 **0=无限**；`PI_WECHAT_SYSTEMD` 默认开 | 常驻长轮询；每条消息 1 次发送 | `pi-wechat-gateway/src/config.ts:119,121,122,123`；`pi-wechat-gateway/src/gateway.ts:23`；`pi-wechat-gateway/src/main.ts:149,176`（写 `~/.config/systemd/user/<unit>` 并 `enable`）；`src/ops.ts:52`（`systemctl` spawnSync）；`~/.pi/wechat` 状态 |
| 14 | **pi-reload-queue** | 工具 `reload_runtime`（deferred）+ 3 个钩子；快捷键 | 仅显式工具/快捷键；settle 时 `injectCommand("/reload-later")` | 每次排期/派发 1 行审计 | `pi-reload-queue/extensions/pi-reload-queue.ts:49,52,185,260`；`state/reload-queue/audit.log` |
| 15 | **pi-undo** | 命令 `/undo` + 快捷键；3 个钩子 | 仅显式/按键；内存 `filledByUndo` Map | 每次 undo 1 次 `pi.appendEntry` | `pi-undo/extensions/undo.ts:124,139,152,156`；不额外落盘（只写会话 entry） |
| 16 | **pi-session-registry** | 5 个钩子 + **15s** 心跳定时器；presence 名册 | 交互/PRC 会话总是写；心跳 15s、过期 90s、死件 5min、GC 60s | **1 次/15s** + `session_start` 1 次 | `pi-session-registry/src/registry.mjs:24,27,30,33`；`pi-session-registry/extensions/pi-session-registry.ts:195,207`；`<mailboxRoot>/presence/<pid>.json` |
| 17 | **pi-plugin-kit** | 无扩展/钩子；共享库：原子写/日志轮转/时间/派发仲裁 | 无默认行为；被调用才写 | 调用方决定 | `pi-plugin-kit/src/log.mjs:5,26,52,117`（2MB 单代/唯一名、保留 7d）；`pi-plugin-kit/src/atomic.mjs`（10 处）；`pi-plugin-kit/src/time.mjs:96`；`pi-plugin-kit/src/dispatch.mjs:21,32` |
| 18 | **pi-plugins-ecosystem** | 命令 `/ecosystem`；CLI `add`（打印/`--run` 执行） | 扩展只 `notify`；**默认不执行**安装，需显式 `--run` | 仅显式命令 | `pi-plugins-ecosystem/extensions/pi-plugins-ecosystem.ts:18`（只读 catalog）；`bin/pi-ecosystem.mjs:108`（`execFileSync` 仅 `--run`）；`catalog.json` 只读 |
| 19 | **pi-hub-status** | 命令；`fetch` 探测 hub | 仅命令执行；超时 3s；无定时器 | 仅显式 | `pi-hub-status/extensions/pi-hub-status.ts:33`；不写盘 |
| 20 | **context-meter** | 2 个钩子；`ctx.ui.setStatus`；工具 `context_usage` | 自动显示状态条（无写盘）；阈值可由 `PI_CONTEXT_METER_THRESHOLDS` 调 | 每次 `agent_end`/`session_start` | `context-meter/extensions/pi-context-readout.ts:120,124`；0 写盘 |
| 21 | **pi-hub-client** | 纯库：URL/鉴权/fetch（由调用方注入） | 无默认动作 | 调用方决定 | `pi-hub-client/index.mjs:13,135`（仅解析 + 调用方 fetch，自身无 fetch/写盘） |
| 22 | **pi-source-gate** | 纯库：解析 `takeover/allow.json` 路径 | 无默认动作 | 调用方决定 | `pi-source-gate/index.mjs:68,76,83`（只读 allow.json） |
| 23 | **pi-session-inject** | 纯库：消息注入选项校验/裁剪 | 无状态、无定时器、不写盘 | 调用方决定 | `pi-session-inject/src/inject.mjs:6`（自述零状态零写盘） |
| 24 | **mcp-stdio-server** | MCP stdio 传输 | 仅 stdin/stdout；诊断 stderr | 事件驱动 | `mcp-stdio-server/index.mjs:148`（无 spawn/无写盘/无网络） |
| — | **scripts / tools** | CI 检查脚本：spawn、写报告/模板 | 非运行时扩展 | 手动/CI | `scripts/plugin-review.mjs`、`scripts/check-*.mjs`、`tools/boundary-gates.mjs`（不计入插件运行时，但计入 207 源文件的 31 spawn/169 write 分母） |

**钩子面补充**：`.on("session_start"` 在 **14** 个扩展入口注册（pi-auto、pi-auto-bg、pi-auto-timer、pi-mailbox、pi-session-registry、pi-session-integrity、pi-file-write-guard、pi-project-rules、pi-peer-agent、pi-reload-queue、pi-taskboard、web-search、pi-undo、context-meter、pi-agent-handoff 的 `events.ts:52`）；`agent_settled` 在 5 处（pi-auto、handoff、reload-queue、session-integrity、session-registry）。20 个 hook 名中 `close/data/error/ev/exit` 来自子进程/流 `child.on(...)` 与 MCP，不是宿主事件，实测 `handlers=71` 的统计包含它们。

---

## 3 实测数字表

### 3.1 全局（`measure-intrusion.mjs` 输出，BASE `68977aa`）

| 指标 | 实测值 | 复算口径 |
|---|---:|---|
| sourceFiles | **207** | 所有 `.ts/.mjs/.cjs/.js`，排除 `*.d.ts`、`node_modules/archive/dist/test/tests` |
| intervals (`setInterval(`) | **6** | mailbox、peer-notice、plugin-kit time、session-integrity、session-registry、taskboard cli |
| timeouts (`setTimeout(`) | **23** | 含 4 处 sleep/超时工具、bg kill grace、project-rules confirm、web-search 等待 |
| spawns (`spawn/execFile*/fork`) | **31** | peer-agent 12、scripts 7、wechat 1、taskboard 1、web-search 3、handoff 1、auto 1、bg 1、reload 1、ecosystem 1、session-integrity 1、.pi/plans 1 等 |
| fetches (`fetch(`) | **8** | hub-status 1 + web-search 7（client/providers） |
| writeCalls | **169** | `writeFile*/appendFile*/mkdir*/rename*/unlink*/rmSync` 调用点数 |
| envReads (`process.env.X`) | **53** | 按字面量出现次数计，非去重变量名 |
| handlers (`\.on("…")`) | **71** | 含宿主钩子 + 子进程/流事件 |
| hookNames | **20** | 见 §0 清单 |

### 3.2 分包聚合（与全局逐项对拍）

| 包 | src | iv | to | sp | fe | wr | ev | hd |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| web-search | 20 | 0 | 6 | 3 | 7 | 6 | 14 | 12 |
| pi-wechat-gateway | 22 | 0 | 4 | 1 | 0 | 24 | 5 | 0 |
| pi-session-integrity | 13 | 1 | 1 | 1 | 0 | 26 | 3 | 6 |
| pi-taskboard | 26 | 1 | 4 | 1 | 0 | 8 | 2 | 3 |
| pi-auto | 19 | 0 | 1 | 1 | 0 | 7 | 4 | 10 |
| scripts | 8 | 0 | 0 | 7 | 0 | 19 | 7 | 1 |
| pi-mailbox | 12 | 1 | 0 | 0 | 0 | 24 | 1 | 3 |
| pi-agent-handoff | 17 | 0 | 2 | 1 | 0 | 7 | 4 | 4 |
| pi-peer-agent | 9 | 1 | 0 | 12 | 0 | 3 | 4 | 2 |
| pi-plugin-kit | 10 | 1 | 1 | 0 | 0 | 16 | 0 | 0 |
| pi-project-rules | 4 | 0 | 1 | 0 | 0 | 12 | 0 | 5 |
| pi-file-write-guard | 9 | 0 | 0 | 0 | 0 | 1 | 2 | 5 |
| pi-auto-bg | 3 | 0 | 1 | 1 | 0 | 5 | 1 | 2 |
| pi-auto-core | 9 | 0 | 0 | 0 | 0 | 3 | 1 | 0 |
| pi-session-registry | 2 | 1 | 0 | 0 | 0 | 3 | 2 | 5 |
| pi-reload-queue | 3 | 0 | 2 | 1 | 0 | 0 | 0 | 5 |
| pi-auto-timer | 3 | 0 | 0 | 0 | 0 | 4 | 0 | 2 |
| pi-plugins-ecosystem | 5 | 0 | 0 | 1 | 0 | 0 | 2 | 0 |
| context-meter | 2 | 0 | 0 | 0 | 0 | 0 | 1 | 2 |
| pi-undo | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 3 |
| .pi/plans/... | 2 | 0 | 0 | 1 | 0 | 0 | 0 | 0 |
| pi-hub-status | 2 | 0 | 0 | 0 | 1 | 0 | 0 | 0 |
| tools | 1 | 0 | 0 | 0 | 0 | 1 | 0 | 1 |
| mcp-stdio-server | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| pi-hub-client | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| pi-session-inject | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| pi-source-gate | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| **TOTAL** | **207** | **6** | **23** | **31** | **8** | **169** | **53** | **71** |

**读数**：写盘调用点前三为 `pi-session-integrity` 26、`pi-wechat-gateway` 24、`pi-mailbox` 24；spawn 第一为 `pi-peer-agent` 12（含库 API 面）；网络面仅 8 处且全部走显式工具/命令。169 个写调用点中 **0** 处落在 `/workspace` 之外的仓根之外？——已核对：全部集中在 `agentDir()/state/*`、`~/.pi/agent/mailbox/presence`、会话文件（integrity repair）、临时目录（web-search profile）与项目 `.pi/rules`。

### 3.3 空闲态常驻定时器（每交互会话）

| 定时器 | 周期 | 触发条件 | 位置 |
|---|---:|---|---|
| pi-mailbox drain | 4000ms | 总是（session_start 即装，`.unref()`） | `pi-mailbox/index.ts:93,212` |
| pi-session-registry 心跳 | 15000ms | 仅 `hasUI && (tui|rpc)` | `pi-session-registry/extensions/pi-session-registry.ts:207` |
| pi-session-integrity 扫描 | 15000ms | enabled（默认 on）且有 sessionFile | `pi-session-integrity/src/guard.mjs:38,387` |
| pi-peer-agent peer 扫描 | 5000ms | **默认 off**，仅 `PI_SESSION_SPAWN_PEER_NOTICE=on` | `pi-peer-agent/src/peer-notice.mjs:80,361` |
| pi-auto-bg pid 轮询 | 5000ms | 仅存在活 bg 任务时 | `pi-auto-bg/src/index.ts:128` |
| pi-taskboard CLI 心跳 | `max(1000, ttl/3)` | 仅 CLI `run` 子进程存活期间 | `pi-taskboard/src/cli.mjs:209` |

**合计**：默认空闲会话 = `4000ms` + `15000ms` + `15000ms` = 约 **24 次/分钟**，每次 mailbox 还会 `readdir` inbox；registry 每次写 presence；integrity 每次 `stat`/尾扫。三者均 `.unref()`（不拖宿主退出），但都无统一关闭键。

---

## 4 发现清单（按优先级）

### P0-1 默认组合仍未反转：keepAlive + loop + 夜间提醒默认开（上一轮 P0 仍开放）

- **位置**：`pi-auto-core/src/state.mjs:66-70`（`initialKeepAlive` 空 env 返回 `true`）；`pi-auto/src/policy/loop.ts:19-23`（`loopEnabled` 空 env 返回 `true`）；`pi-auto/src/units/night.ts:22,34`（`DEFAULT_AT="23:30"` 且无 env 时直接排程）；连带 `pi-auto/src/units/session/settle.ts:220-282` 的续轮/错误轻推。
- **证据（直接）**：BASE 快照中三处默认值逐字为 `if (!raw) return true;`（state.mjs:68）、`if (!raw) return true;`（loop.ts:21）、`const DEFAULT_AT = "23:30"`（night.ts:22）且在 `arm()` 中 `nightMinute(process.env.PI_AUTO_NIGHT_REMIND ?? DEFAULT_AT)`（night.ts:34）。
- **影响**：人工新会话默认进入无人值守态：每轮 completed 都追加 `custom_message + continue`；夜间 23:30 自动注入提醒；与 handoff 35% 提醒叠加会打断「等用户回复」的人工门（上一轮 B 报告已用 05dcdf7 及 handoff 实证证明）。
- **最小整改**：`initialKeepAlive` 默认 `false`、`loopEnabled` 默认 `false`、`nightMinute` 无 env 返回 `null`；显式 `/auto on` 或 `PI_AUTO_DEFAULT_ON=1` 才开；同步改默认断言测试与 README。**这是本主题唯一的 P0，其余均可降级为 P1/P2。**
- **置信度**：高。
- **判级溯因**：上一轮 keepAlive/loop=P0、night=P1；本轮因三者为默认组合，night 随组合并入 P0 组。

### P1-1 空闲态 3 个常驻轮询（24 次/分钟/会话），且缺统一总开关

- **位置**：`pi-mailbox/index.ts:93,212`（4000ms）；`pi-session-registry/extensions/pi-session-registry.ts:207`（15000ms）；`pi-session-integrity/src/guard.mjs:387`（15000ms）。
- **证据（直接）**：源码分别写 `const POLL_MS = 4000;`、`setInterval(..., DEFAULT_HEARTBEAT_MS)`（registry.mjs:24 = 15000）、`setInterval(..., Math.max(1000, BEAT_MS))`（BEAT_MS 默认 15000，guard.mjs:38）。三者没有共同开关；mailbox 只有 `PI_MAILBOX_INSTANCE_GUARD=0`（关校验，反而更松，index.ts:132-133），registry 无 OFF，integrity 有 `PI_SESSION_INTEGRITY_OFF=off`（paths.mjs:40）。
- **影响**：每会话的空闲 I/O 底噪（文件读/写、审计），在多会话并行（tmux/window）时线性叠加；缺统一 opt-out，无法一键静默整个侵入面。
- **最小整改**：引入统一 `PI_AUTO_QUIET=1`/`PI_RUNTIME_INTRUSION=off`（或 kit 级 `intrusionEnabled()`）让 mailbox/registry/integrity/peer 的定时器不装或只做显式事件；mailbox 至少补 `PI_MAILBOX_POLL_MS=0` 关闭；registry 补 `PI_SESSION_REGISTRY_OFF=off`。
- **置信度**：高。

### P1-2 审计/日志增长有单文件轮转但无总量上限，且 session_start 恒写

- **位置**：`pi-auto-core/src/paths.mjs:70,86,89`（`AUDIT_MAX_BYTES = DEFAULT_LOG_MAX_BYTES` 2MB）；`pi-plugin-kit/src/log.mjs:5,26,52`（唯一名轮转 + 保留 7 天）；`pi-agent-handoff/src/audit-log.ts:73`；`pi-reload-queue/extensions/pi-reload-queue.ts:49,52`。
- **证据（直接）**：`log.mjs:5` `DEFAULT_LOG_MAX_BYTES = 2 * 1024 * 1024`，`log.mjs:26` 保留 7 天；但每个 `<pid>` 生成一个轮转段，跨多会话多 pid 时总量 = 活跃 pid 数 × 2MB × 多日志（auto audit、handoff audit、reload-queue audit、mailbox error、taskboard ledger），**无全局上限/无总容量清理**。`pi-auto/extensions/pi-auto.ts:206` 每次 `session_start` 写 `session-start` 审计，`pi-auto/src/units/boot/index.ts:76,170` 每次 boot skip/命中写审计（上一轮快照 43,613 行、单日 234 wake）。
- **影响**：长期运行磁盘占用增长不可控；audit 是「旁路」设计，写失败不阻断（paths.mjs:84-92），因此不会自我限流。
- **最小整改**：给 `appendAuditLine` 增总量配额（按 state 根统计所有 `audit.log*`，超阈值按最旧 `.<pid>` 清理并记一行 `audit-pruned`）；给日志设 `AUDIT_TOTAL_MAX_BYTES` 环境变量；高频 skip 类事件改为聚合计数（如每 100 次落一行）。
- **置信度**：高。

### P1-3 外部副作用面：systemd 单元写入并 enable（可逆但系统级）、无限重试、CLI 子进程

- **位置**：`pi-wechat-gateway/src/main.ts:149,176`（写 `~/.config/systemd/user/<unit>`）、`main.ts:177-178`（`daemon-reload` + `enable`）、`src/ops.ts:52`（`systemctl` spawnSync）、`src/config.ts:121-123`（节流 1500ms、轮询 35s、回复 TTL 30min）；`src/gateway.ts:23-27`（`PI_WECHAT_MAX_ATTEMPTS` 未设 = `0` = 无限重试）；`pi-taskboard/src/boot/decide.mjs:179`（`systemctl --user is-active` 每次 boot 探测，超时 4s）；`pi-plugins-ecosystem/bin/pi-ecosystem.mjs:108`（`execFileSync`，仅 `--run`）；`pi-auto/src/units/session/boot-done.ts:27,193`（15s 超时 spawn 播报）。
- **证据（直接）**：`main.ts` 的 `install()` 无确认地 `mkdirSync`+`writeFileSync` 用户 systemd 目录并 `systemctl --user enable`；`config.ts:26` 返回 0 表示无限重试（源码注释 `默认不限制重试次数（0 = 无限）`）。其余 spawn 均为显式工具/命令触发（peer `spawn-api.mjs:208`、taskboard `cli.mjs:203`、ecosystem `--run`）。
- **影响**：`pi-wechat-gateway install` 是对宿主系统的持久副作用；默认无限重试会在对方不可达时持续请求；boot 探测在每次 taskboard boot 都触发一次 4s 外部命令。
- **最小整改**：`install` 改为需 `--yes` 或打印 diff 后确认（或至少 `PI_WECHAT_SYSTEMD=off` 时拒绝写）；`PI_WECHAT_MAX_ATTEMPTS` 默认由 0 改为有限值（如 5）并文档化；README 把「systemd 单元/命令行入口」列为显式外部写入项；taskboard boot 探测结果做 1 次/启动缓存且失败 fail-open。
- **置信度**：高（源码直接可见）。

### P1-4 网络面 8 处 fetch + keyring/profile 子进程：均为显式工具触发，但 `browserfetch` 默认每次新建 profile 并写盘

- **位置**：`web-search/src/client.ts:206`、`src/providers/{anysearch,browser,exa,firecrawl,tavily}.ts`（各自 `fetch`）；`web-search/bin/browserfetch.mjs:29,127,138,146,157`；`web-search/src/keyring.ts:14,17,52`；`pi-hub-status/extensions/pi-hub-status.ts:33`（3s 超时）。
- **证据（直接）**：`browserfetch.mjs:29` 默认 `PI_FIREFOX_BIN || "/usr/bin/firefox"`；`:127` `CUSTOM_PROFILE ?? path.join(BASE_DIR, browserfetch-<pid>-<ts>)`；`:138` 退出时 `rmSync(profile, {recursive:true,force:true})`（未设 `PI_FIREFOX_PROFILE` 时）；`:157` `spawn(BIN, args, ...)`。`keyring.ts:17` 超时 5s、`:14` miss 缓存 30s、`:52` 每次凭证解析 `secret-tool`（有 inflight 去重）。
- **影响**：单次 `web_fetch` 可能拉起浏览器进程 + 临时 profile 写盘；keyring 查询最多阻塞 5s；网络只在显式工具调用发生（符合最小化），但浏览器 profile 目录清理失败会残留。
- **最小整改**：browserfetch 把 `BASE_DIR` 纳入 state/tmp 统一清理（启动扫旧 profile）；文档列出 `PI_FIREFOX_PROFILE` 持久化副作用；为网络面增加「默认无网络、仅工具触发」的门禁测试已可通过现有注册面确认。
- **置信度**：高。

### P1-5 `pi-mailbox` 投递无总开关仍在（上一轮 B 报告 P1 未修）

- **位置**：`pi-mailbox/index.ts:93,212,221`（4s drain + 启动立即 drain）；`src/delivery/drain.ts:30,160-177,233-294`；`src/gc.ts:35-43`。
- **证据（直接）**：`index.ts` 只读 `PI_MAILBOX_DIR` 与 `PI_MAILBOX_INSTANCE_GUARD`（129-133），无 `PI_MAILBOX_INJECT`/`PI_MAILBOX_OFF`；`drain()` 启动即投递（`:221`），且每个 tick 都 `readdir`/可能 rename/rm。
- **影响**：外部可向会话注入消息且无法只关注入；4s 轮询 + 写盘是空闲底噪的一部分（与 P1-1 同源）。
- **最小整改**：`PI_MAILBOX_INJECT=off` 时 `drain()` 立即返回 0（保留文件/日志/队列语义）；`PI_MAILBOX_POLL_MS` 可调且 0 = 停轮询、改为显式触发；保留默认 on 但必须可关。
- **置信度**：高。

### P2-1 全局 Symbol 槽（5 个键）共享进程级状态，缺统一注销/超时清理

- **位置**：`pi-auto-core/src/ports.mjs:9,12`（`pi.auto.runtime.v1`）；`pi-agent-handoff/src/provider.ts:32,466-468`（`pi.handoff.provider`，有显式注销 `registerHandoffProvider(undefined)`）；`pi-peer-agent/src/spawn-api.mjs:48,575`（`pi.session.spawn.provider`）；`pi-plugin-kit/src/dispatch.mjs:21,32`（`pi.settleDispatch.v1`）。
- **证据（直接/解释）**：各文件均有 `Symbol.for(...)` 与 `globalThis` 槽；handoff 提供注销函数（provider.ts:466），但 `spawn-api.mjs:575` 的注册/注销是否在 `session_shutdown` 调用需逐个核对（`pi-peer-agent/extensions/pi-peer-agent.ts:287,310` 只挂 session_start/shutdown，未见显式注销调用点——此为**推断**，需后续确认）。`dispatch.mjs:32` 用 `??=` 惰性建槽，无清理。
- **影响**：进程内多实例/重载后旧 provider 可能残留；键名是跨包契约，改名会静默失配（`lookup` 返回 undefined 退化，不会报错）。
- **最小整改**：为 5 个全局槽建立「注册/注销配对」清单测试（每个写方必须有 shutdown 清理或在文档标明常驻）；把键名收敛到 kit/contract 常量导出，禁止散落字面量。
- **置信度**：中（槽位存在为直接证据，清理缺口为局部核对）。

### P2-2 钩子面 71 个 handler / 20 个事件名，session_start 在 15 个入口执行写/扫/装 timer

- **位置**：见 §2 表；典型 `pi-auto/extensions/pi-auto.ts:199-250`（session_start 内 `rearmAfterStart`、`timerPort().prune()`、`bgPort().prune()`、`pruneDeadSessionStates()`、`night.arm()`）；`pi-session-registry/extensions/pi-session-registry.ts:195-221`；`pi-mailbox/index.ts:178-226`；`pi-file-write-guard/extensions/write-guard.ts:242-244`（rebuild 读状态）；`pi-project-rules/extensions/project-rules.ts:13`。
- **证据（直接）**：实测 `handlers=71`；`.on("session_start"` 命中 15 个文件（见 §2 末）；`agent_settled` 5 处。每个 session_start 都至少做一次文件读/写或 timer 安装，且多数无 try/catch 之外的短路。
- **影响**：新开/切换会话的延迟与 I/O 随安装包数线性增长；任一包抛错可能影响同事件其他 handler（宿主是否隔离 pending）。
- **最小整改**：把「非必要启动工作」改为首次使用时惰性（如 web-search 的 session_start 只做 keyring 预热可懒触发）；给 session_start 增加总预算/顺序文档；跑一次全量 session_start 的耗时基线并加入门禁。
- **置信度**：高。

### P2-3 反应式拦截：write-guard 默认 4 门 `block`，bash 高频 kind 仅 `warn_after_block`（有配置可关）

- **位置**：`pi-file-write-guard/src/config.ts:71-89`（默认 `enabled:true`、`codes` 四门 `block`、`bashKinds` 5 个 `warn_after_block`）；`extensions/write-guard.ts:246,363`。
- **证据（直接）**：`DEFAULT_GUARD_CONFIG` 明确 `mode:"block"`、`codes:{not_read:"block", modified_since_read:"block", truncated_write:"block", bash_mutation:"block"}`；每 kind 的 `warn_after_block` 覆盖在 config.ts:71-77。
- **影响**：默认会对模型写入/覆盖做阻断，属「必要打扰」但仍是默认开启的拦截面；有 `enabled:false`/`codes.*:off` 配置（config.ts:79-89），且日志默认不落盘（write-guard.ts:77 `LOG_FILE = process.env.PI_WRITE_GUARD_LOG ?? ""`，未设不写）。
- **最小整改**：维持默认（安全门），只需在 README/AGENTS 中明示「首次阻断、二次警告」的默认档位；给 `PI_WRITE_GUARD_OFF=1` 显式 kill switch（与配置并存）以便一键静默。
- **置信度**：高。

### P2-4 审计/标记文件写面分散但归属清楚；`next marker` / `boot-consumed` / `last-handoff` 等每会话清理

- **位置**：`pi-auto-core/src/state.mjs:56`（`pruneDeadSessionStates` 的 `rmSync`）；`pi-auto/src/units/session/marker.ts:67,86`；`pi-agent-handoff/src/last-handoff.ts`（3 处写）；`pi-agent-handoff/src/brief.ts`（2 处写）；`pi-taskboard/src/boot/ledger.mjs:1`；`pi-wechat-gateway/src/main.ts` 9 处写。
- **证据（直接）**：`state.mjs:56` 仅在 pid 已死时 rm；`marker.ts:67,86` 写/清 next marker；`paths.mjs:58-61` boot-consumed 目录按 cwd 归档。归属与 TTL 在代码注释中明确，但缺少「每个目录的保留策略」集中表。
- **影响**：`state/auto/next`、`state/auto/boot-consumed`、`state/auto/timers`、`state/auto/bg` 会随 cwd 数量增长；`next` 按 cwd 哈希文件，无自动过期（只在消费/清 marker 时删）。
- **最小整改**：为 `<state>/auto/next` 与 `boot-consumed` 增 30 天过期清理（复用 `pruneDeadBgDirs` 模式）；把各状态根保留策略写入 ownership/README 并加一条「无任意 cwd 目录无限增长」测试。
- **置信度**：中（增长面为代码可见，实际增长量需本机快照验证）。

### P2-5 显式动作的等待件合理，但缺少「全局注入/唤醒 kill switch」（承接上一轮）

- **位置**：`pi-auto-timer/src/index.ts:50-89,210`（到点 `wake`）；`pi-auto-bg/src/index.ts:185,209,234`（完成/超时/丢失 `wake`）；`pi-auto-core/src/wake.mjs:15,53,56`（合批/失败审计）。
- **证据（直接）**：`auto_timer`/`auto_bg` 只在显式工具调用后存在；wake 合并窗口 50ms（`PI_AUTO_WAKE_MS` 可调，wake.mjs:15）；失败落 `audit({kind:"wake-failed"})`（wake.mjs:53）。
- **影响**：显式等待件本身不是打扰，但多等待件+loop 同时存在时唤醒会叠加；没有全局「本次会话静默所有注入」的开关（上一轮建议仍未落地）。
- **最小整改**：在 `pi-auto-core` 的 waker 增加 `PI_AUTO_INJECT=off`（或 `PI_RUNTIME_INTRUSION=off`）：仍执行排程/审计，但不调用 `sendUserMessage`；读侧在 `wake.mjs` 统一判断，避免每个包各写一份。
- **置信度**：高。

---

## 5 残留缺口 / 后续门禁候选

1. **默认值回归门**（最高优先）：表驱动单测断言「空 env 下」`initialKeepAlive() === false`、`loopEnabled() === false`、`nightMinute(undefined) === null`、`handoffMode({}) === "remind"`、`idleNudgeMs({}) === 0`、`peerNoticeEnabled({}) === false`；阴控：把任一默认改回 on 必红。当前 BASE 前三个仍会红（P0-1）。
2. **定时器清单门**：静态扫描全仓 `setInterval(` 调用点，断言每处都 `.unref()` 且登记在白名单（6 处：mailbox/peer-notice/plugin-kit/session-integrity/session-registry/taskboard cli）；新增未登记 `setInterval` 必红；并断言 `POLL_MS/HEARTBEAT/BEAT` 默认值不下降（当前 4000/15000/15000）。
3. **写面/状态根边界门**：扩展现有 `tools/boundary-gates.mjs`，把 `writeCalls` 的目标路径按包归属做硬断言（当前由 `tools/boundary-gates.mjs:100,121,153,165` 已有 `state/auto`、`state/reload-queue`、`state/taskboard`、`state/project-rules` 四类 marker），补 `state/mailbox`、`state/session-integrity`、`state/agent-handoff`、`state/write-guard`；禁止任意包写 `~/.config/systemd/user`（仅 wechat 显式 CLI 白名单）。
4. **日志总量门**：`pi-plugin-kit/src/log.mjs` 加 `DEFAULT_TOTAL_LOG_MAX_BYTES` 与单测：构造多 pid 的 `.audit.log.*` 超过配额 ⇒ 清理最旧并只留审计一行；阴控：不清理必红。
5. **默认关闭自证**：`PI_WECHAT_SYSTEMD=off` 下 `install` 必须拒绝写并给明确错误；`PI_MAILBOX_INJECT=off` 下 drain 返回 0 且不投递；`PI_AUTO_INJECT=off` 下等待件只审计不发送。
6. **外部副作用清单门**：CI 静态扫描 `spawn/execFileSync/systemctl/fetch`，要求每个调用点对应 `docs/ownership` 的「触发方式（显式/自动）」登记；当前 31 spawn/8 fetch/169 write 可作为基线数字，只许降不许升（加新调用必须显式改基线并说明）。
7. **未覆盖/待实测**：未取得本机 `~/.pi/agent/state` 全量磁盘占用与 `state/auto/next`、`boot-consumed` 目录数（本轮只读、未跑产物统计命令）；`spawn-api.mjs` 的 provider 注销是否在 peer-agent `session_shutdown` 调用需代码复核（见 P2-1）；`pi-wechat-gateway` 生产 systemd 单元是否存在及 `enable` 状态属机器态，需另查 `systemctl --user list-unit-files`。

---

## Sources

- **Kept**：`git show 68977aa...:<path>` 的全部 BASE 源文件（逐条已给 `file:line`），`measure-intrusion.mjs` 输出（207/6/23/31/8/169/53/71/20），`measure-lib.mjs`（快照读取口径），上一轮 `.pi/plans/minimal-intrusion-audit-20261219/evidence/b-runtime-injection-audit.md`（仅作「继续」对照与 P0 复核参照，不重复其细节）。
- **Rejected**：工作树未提交文件（并发会话脏状态，非判据面）；上一轮 a/c 报告中的字符预算与指针字节数（属预注入/索引主题，本轮不重复）。
