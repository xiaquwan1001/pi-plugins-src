# pi-auto 语义拆分评估（只读，未改代码）

日期 2026-12-06 · 仓库 `~/pi-plugins/pi-auto`（= `~/.pi/boot-agents` 实体）· v0.11.5 · TS 2903 行 + 宿主 bash 1662 行

## 结论

**可以按语义拆，但只能拆到「同包内的 src 子模块 + 1 个可选的独立宿主包」这一层**；一次拆成 4~6 个 npm 包不成立，因为 6 个语义域共享同一份可变闭包（`extensions/pi-auto.ts:113-140`：`state`/`timerHandles`/`idleTimer`/`pendingHandoff`/`bgPoller`）与同一份文件契约（`src/state.ts`）。建议先做 L2（单包多模块，0 契约变更），把 L3（宿主独立包）留到 parity 门迁到 `src/contract/` 之后。

## 1 能力清单与语义分组

| 语义域 | 归属条目（file:line） |
|---|---|
| A 会话续轮/收工 | `auto_switch` `extensions/pi-auto.ts:609-771`；`/auto` `:1300-1323`；钩子 `agent_before_settle :1377-1490`、`agent_settled :1492-1542`、`turn_end :1543-1547`、`session_start :1548-1565`、`session_shutdown :1566-1600`；`touch/setKeepAlive/clearPendingForOff :519-607`；idle/nudge `:294-384,584-606`；handoff 文案 `src/state.ts:1042-1157` |
| B 定时器与预约 | `auto_timer :1053-1170`；`/timer :1324-1375`；`auto_schedule :772-917`；`auto_today :919-1051`；`src/state.ts:633-850`（parseWhen/parseAfter/localIso/sched）、`:851-987`（timers） |
| C 后台命令 | `auto_bg :1172-1298`；`src/state.ts:988-1041`；spawn `/bin/bash -c` `:1269` |
| D 宿主拉起/保活 | `pi-auto-daemon:1-46`；`lib.sh:55-790`；`pi-auto`（sync/run/msg/done/on/service/logs 分发 `:661-686`）；`systemd/pi-auto.service`；`agent-wrapper.sh:1-32` |
| E 状态与迁移 | `src/state.ts:69-180`（根/路径/slug/指纹）、`:181-244`（config）、`:490-631`（plan v2 + 锁 + version 门）、`:300-327`（retire） |
| F 投递/mailbox | `src/state.ts:356-489`（enqueueMailbox/purge/根解析）；`lib.sh:626-635`（pi_mailbox_send）；真正注入在 pi-mailbox 插件（本仓不实现，`SCOPE.md:87`） |

**状态文件读写矩阵**（W=写，R=读；路径根：`autoRoot()` = `PI_AUTO_AGENT_STATE` || `<agentDir>/state/auto`）

| 文件 | TS 扩展 | bash CLI/daemon | 备注 |
|---|---|---|---|
| `session-<pid>.json` | W `:519-549`，quit/off 删 `:1589-1598` | R `lib.sh:185,200,802,889` | 跨语言**双向**：bash 读 `pid/renewDone/renewFallbackAt` |
| `retired/<slug>.json` | W `retire/unretire` `state.ts:300-327`；R `retiredToday:158` | W `pi_retired_set/clear lib.sh:269-276`；R `pi_retired_today:255` | **双写双读**，slug 由两边各自算 |
| `plan.json` | W `updatePlan` `state.ts:572-631`；R 多处 | W `pi_plan_apply lib.sh:324-336` + `pi_plan_sched_*:392-523` | 双写；TS 有 version>2 拒写门，bash **没有** |
| `config.json` | W/R `state.ts:193-225` | — | TS 独占 |
| `audit.log` | W `state.ts:335-343` | — | 只需 append |
| `timers/<pid>.json` | W `writeTimers:938` 独占；R `readTimers:895` | R only `pi_timer_list lib.sh:838` | 权威在 TS |
| `timers/req/<pid>/*` | R `drainTimerRequests :426` | W `pi_timer_req lib.sh:830` | 单向请求通道 |
| `bg/<pid>.json` + `bg/<id>/{out.log,rc}` | W/R `state.ts:998-1041` | — | TS 独占 |
| `~/.local/state/pi-auto/<session>.json`、`sid.*`、`.locks/`、`night/` | — | W/R `lib.sh:108-155,209-227,647,779` | **纯 bash**，TS 完全不认（`README.md:61` 明确） |
| `mailbox/inbox/<pid>/*.json` | W `enqueueMailbox:398` | W `pi_mailbox_send` | 读方是 pi-mailbox |
| `logs/runner.log`、`alerts.log` | — | W `pi_log/pi_alert lib.sh:38-39` | 纯 bash |

**候选布局**

| # | 布局 | 移动清单 | 新包名 | 契约破坏 |
|---|---|---|---|---|
| L1 | 6 包按语义域 | 每域一包 + 共享 contract 包 | `@pi-auto/{contract,session,timer,sched,bg,host}` | 高：contract 是 TS，bash 无法 import ⇒ 对拍变成跨包对拍；`systemd ExecStart` 与 `bin` 指向要改 |
| **L2（推荐先行）** | 单包多模块 | `src/state.ts` → `src/contract/{paths,config,plan,retired,timers,bg,mailbox,handoff-text}.ts`；`extensions/pi-auto.ts` 工具体 → `src/session/{switch,schedule,today,timer,bg,idle,handoff}.ts`，入口只留 `createRuntime` 装配 | 不变 `pi-auto-unattended` | **零**（`extensions/pi-auto.ts:109` 的 `export *` 保持兼容出口） |
| L3（后续） | 2 包 | 把 `pi-auto`/`pi-auto-daemon`/`lib.sh`/`systemd`/`agent-wrapper.sh` 挪到 `packages/host/`；`extensions`+`src/contract` 留主包，`bin` 与 `pi.extension` 分属两包 | `pi-auto-unattended` + `pi-auto-host`（依赖 contract 精确 pin） | 中：`ExecStart` 路径、`bin` 名、parity 的 `REPO/lib.sh` 定位 |

## 2 拆分边界

**可独立（L3 成立）**：宿主层 D。它对会话层零 import（`SCOPE.md:13`「不 import bash 代码」），interface 只有 4 个文件 + mailbox 目录；`pi-auto` 的 sync/run/msg/service/logs 与 daemon 自成闭环。

**必须留在一起**（三条硬耦合，拆开即坏）：
1. `auto_switch off` ↔ daemon `retired`：`setKeepAlive(false)` 里 `retire()` 写 `retired/<slug>.json`（`:580`），bash `ensure_one` 用 `pi_retired_today` 决定今天不再拉起（`pi-auto:86`），`fire_schedules` 又 `pi_retired_clear`（`pi-auto:194`）。
2. `auto_timer` ↔ daemon 唤醒：TS 写权威 `timers/<pid>.json`，CLI 只丢 `req/`，`settle` 里 `readTimers()||readJobs()` 决定不排 idle（`:1468-1479`）。
3. `session-<pid>.json`：TS 写、bash 读（`lib.sh:185` 交棒兜底、`:802` 找计时器宿主 pid、`:889` 清理孤儿）。谁写谁读必须同版本演化。

## 3 阻力与风险

- **双实现面只有 4 项**（`test/parity.test.mjs:3-6`）：`pi_slug_for↔slugFor`、`pi_job_fingerprint↔jobFingerprint`、`pi_plan_today_hash↔todayHash`、`PI_AUTO_AGENT_STATE↔autoRoot()`。但**实际分叉更多**：`pi_plan_tick`（`lib.sh:355-390`）跨天清理语义、`pi_plan_sched_prefix`、`pi_parse_after`（`lib.sh:815`）都只有 bash 有、TS 侧靠未对拍的同构实现。拆包后对拍门必须**留在顶层**（单仓单 `test/parity.test.mjs`），不能跟着包走，否则两边各跑各的 CI 等于没有门。
- **`parity.test.mjs:21` 用 `REPO = 上级目录` 拼 `lib.sh` 路径** ⇒ 一旦 `lib.sh` 移到 `packages/host/`，这个门会静默找错文件（td 里会 404 而非 assert 失败）。L3 必须同时改这行 + `bashCall` 的 env 拼装（`:26-36`）。
- **plan.json 前向兼容是单边的**：TS `updatePlan` 见 `version>2` 抛错拒写（`state.ts:606-613`），bash `pi_plan_apply`（`lib.sh:324-336`）**只 jq 改键、不校验 version**。当前单包同版本无碍；一旦 E 域独立发版，新版写 v3、老 bash 会用 jq 把 v3 改回「字段齐全但语义过时」的形态。拆包前建议先给 bash 补同一道门。
- **升级/混跑**：老 daemon + 新扩展安全（只碰上述文件，字段读取全部 `// empty` 容错，`lib.sh:196`）。老 `retired` 无 `promptHash` 按「已收工」处理（`state.ts:163-165`）——这是安全的降级方向。真正危险的是**老会话 + 新 bash** 时的 `sid.*` 与 tmux 会话名（`lib.sh:65-86` 有 `boot-*` 兼容），拆包不要动 `pi_session_resolve`。
- **回滚**：L2 是纯文件移动 + re-export，`git revert` 单 commit 即可；L3 因为改了 `ExecStart`，回滚需要 `pi-auto service install` 重装（`pi-auto:615-645`）+ `~/.local/bin` 符号链接重指。

## 4 工作量与顺序（每步都可独立验收）

| 步 | 内容 | 规模 | 验收 |
|---|---|---|---|
| 0 | 建 `src/contract/*`，从 `state.ts` 切 8 个文件，保留 `state.ts` 为 barrel | 移 1302 行 / 8 文件，0 测试改动 | `npm run validate`（= `node --test test/*.mjs` + `bash test/lib.test.sh` + `bash test/schedule.test.sh` + `check` + `pack:dry`） |
| 1 | parity 门改成 `import from src/contract/*`，并加一条「扩展入口仍 re-export」门 | 改 `test/parity.test.mjs:18`，加 1 test | `node --test test/parity.test.mjs` |
| 2 | 引入 `createRuntime(pi)` 闭包对象，工具体先**原地**改为读 runtime（不移动） | 改 1601 行内 ~200 行 | `npm test`（57 个 `test()` 保持绿） |
| 3 | 工具体外移 `src/session/{switch,schedule,today,timer,bg}.ts` | 移 163+146+133+118+127 ≈ 690 行 / 5 文件 | `npm test` + `npm run check` |
| 4 | idle/handoff/nudge 外移 `src/session/{idle,handoff}.ts`，钩子只留装配 | 移 `:294-384,584-606,1377-1542` ≈ 400 行 | `npm test`（`aborted`/`handoff` 系列 8 格） |
| 5 | 宿主 L3：`packages/host/` + 改 `parity:21` + `bin`/`files`/`ExecStart` | 搬 898+686+46+32+unit ≈ 1662 行 | `npm run validate` + `pi-auto service install --dry` + `systemctl --user status pi-auto` |
| 6 | 删 6 个 shim、归档 reports | -40 行 | `bash -n` 全部 + `pi-auto help` |

顺序理由：先搬**纯函数**（无闭包、测试已覆盖 4 项对拍）→ 再动闭包 → 最后动进程边界。反过来做会把 parity 与生命周期测试同时打红，无法定位。

## 5 明确不建议拆

1. **5 个工具不要拆成 5 个包**：全部依赖同一闭包（`state`, `timerHandles`, `pendingHandoff`, `lastCleared`, `ctxRef`，`:113-140`），拆开只能靠全局单例，比现在更糟。
2. **`auto_timer` 与 `auto_bg` 不要分家**：二者共享 `clearIdle/resetIdleBudget` 与 `paintStatus`（`:205-292` vs `:1468`），分家会让「有等待件就不排 idle」这条判据出现两份。
3. **`auto_today` 不要跟着 B 域走**：它写的是 `plan.today`，`todayHash` 同时是 `jobFingerprint` 的输入（`state.ts:137-156`）⇒ 属于 E 域契约，放 B 会让 E→B 反向依赖。
4. **handoff 文案 (`state.ts:1042-1157,1186-1299`) 不要外移成独立包**：`mechanicalBrief` 读 git 工作树与仓内指针，属会话事实采集，独立后要跨进程取事实。
5. **`audit.log` 不要升级成事件总线**：它现在是 append-only 旁路（`state.ts:335`），任何读者都不依赖它；改成契约会引入新的双向耦合。

## 6 根目录 shim / docs / logs / reports

**grep 证据**：`lib.sh`/`pi-auto`/`pi-auto-daemon`/`agent-wrapper.sh`/`systemd/`/`package.json`/`ci.yml` 里对 `pi-orch|pi-run|pi-ctl|pi-ops|nudge.sh|run.sh|residual.sh` 的命中 = **0**（唯一命中是 `lib.sh:681,684` 的 `agent-wrapper.sh`、`pi-auto:625,636,684` 的 `pi-auto-daemon`）。CLI 与 service 只认 `pi-auto` + `pi-auto-daemon`；`ExecStart=/home/xuqianhui/pi-plugins/pi-auto/pi-auto-daemon`（`~/.config/systemd/user/pi-auto.service:15`）。

- **6 个 shim（40 行：pi-orch 5 / pi-run 7 / pi-ctl 7 / pi-ops 3 / nudge.sh 9 / run.sh 9）**：保留但收进 `compat/`。理由：`~/.local/bin` 有 4 个真实符号链接（pi-ctl/pi-ops/pi-run/pi-orch），删文件会让它们 dangling；且 `pi-ctl:6` 硬编码 `$HOME/.pi/boot-agents`，改名会断。**建议**：`pi-ctl`/`pi-orch` 改成一行 symlink→`pi-auto`，`pi-ops`→`pi-ctl` 已有转发可留。
- **residual.sh（157 行）**：不是 shim，是独立只读巡检工具；代码里 0 调用，仅 `README.md:52` 与旧 prompt/夜间日志引用。**建议移到 `scripts/residual.sh`**（与 `scripts/` 里其它自用小工具同级），或归档。
- **docs/（2 张 png，140K，git 跟踪）**：`README.md:8,447` 引用 → **保留**。
- **logs/（34M，已 gitignore）**：运行产物，daemon 每天轮转（`lib.sh:851-885`，`pi_trim_logs_daily`）。**不删不移**，`archive/` 按 14 天清。
- **reports/（108K，已 gitignore，2026-11 一次性审计）**：**归档到 `~/archive/pi-auto-reports-2026-11/`**；注意 `reports/ref-audit-20261119.md` 提到的 `watchdog.sh`/`wrapup.sh` 已不存在，留着会误导。
- **`scripts/limbus-morning*.sh`**：`SCOPE.md:109` 已声明「删四个旧模板」，但文件仍在 —— 属已定性的死件，可随本次一起删。

## 已知不一致（供后续修正，本次只读）

`SCOPE.md:46-51` 的行号锚点（1061/1202/1332/1434/1560）全部对不上当前文件（实际 609/919/1053/1172/1300）；`SCOPE.md` 还写「4 个钩子」而实际 5 个（`:1377,1492,1543,1548,1566`）。
