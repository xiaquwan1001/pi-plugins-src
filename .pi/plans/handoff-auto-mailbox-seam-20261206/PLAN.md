# PLAN: handoff × pi-auto × mailbox 衔接整改 — 2026-12-06

> L0（父会话）唯一产物。审计结论见本文件「背景」，不改动声明见末节。

## 背景（已核实的缺口，全部在三个包各自绿测之外）

| id | 缺陷 | 证据 |
|---|---|---|
| P1-1 | 每次 `/new`（含交接换会话）都把 pi-auto 会话状态写回默认值：`renewDone` 累计 / `renewCount` 上限 / 15s 去抖与 10min 冷却 / idle 当天预算 全部跨会话失效 | `docs/extensions.md:512`（swap 会 reload 扩展）+ `pi-auto/src/session/runtime.ts:423` `state ??=` + `pi-auto/extensions/pi-auto.ts:70` 直接 touch；旁证：892 个 `session-*.json` 无一含 `renewCount`；`/tmp/piauto-rehydrate-check.mjs` 读数 `rounds 7→0 / renewCount 3→undefined / handoffStage 1→undefined` |
| P1-2 | 交接被拒/被取消时 pi-auto 认为成功（已撤计时器、已扣信箱、已撤 idle），daemon 兜底只认「pid 已死」⇒ 无人值守会话静默停滞 | `pi-auto/src/session/switch.ts:111,119`、`src/session/handoff.ts:166`、`pi-agent-handoff/extensions/pi-agent-handoff.ts:305-330`（只有 notify）、`pi-auto/lib.sh:170`（`kill -0` 活着就放弃） |
| P1-3 | 无人值守前置门只认 `PI_AUTO_HANDOFF=auto`；`auto_switch handoff`（同样无人值守）不查 pi-subagents patch ⇒ 升级 subagents 后会卡在没有超时的 TUI select | `pi-agent-handoff.ts:226 inAutoMode()`、`pi-auto/src/session/switch.ts:102`（只 grep settings.json） |
| P2-4 | 交接前不清理信箱里属于本轮的 `kind:"handoff"` 提醒 ⇒ swap 后由新会话 `session_start` 的 `drainInbox` 投进来（信箱按 pid 分箱，swap 不变 pid），新会话收到「别再开新活、去写 brief」 | `pi-mailbox/index.ts:579-621`、`pi-auto/src/session/handoff.ts:128` |
| P2-5 | brief 契约两条通道不一致：tool 有 40 字下限 / 32 KiB 上限；`/handoff-new` 命令通道只查「非空 + tui」，上限与去抖对自动化路径不生效；命令名字面量在 pi-auto 侧硬编码无同源 | `pi-agent-handoff.ts:305-330` vs `:240-275`；`pi-auto/src/session/handoff.ts:166` |
| P2-6 | `LOOP_HINT` 声称「上一会话排的续轮随它死」，实际 pi-auto 计时器/bg 落盘同 pid 存活并投给新会话 | `handoff-text`/`LOOP_HINT`；审计 09:51:00 swap → 09:59:08 计时器仍投同 pid |
| P3 | 双派 `/handoff-new`（模型自身 + pi-auto 两支）无互认；`deliverAs` 合并取最新会把 followUp 抬成 steer；`purgeAutoMailbox` 与 `.delivering` 认领竞态 | 见审计报告 |

## 目标与验收

- 目标：把上面 3 条 P1 + P2-4/5/6 修掉，并把**这条链路本身**接进跨仓契约 gate（现在 13 条不含它）。
- 全局 gate：`bash .pi/plans/handoff-auto-mailbox-seam-20261206/gate.sh`（退出码 0 才算过）
- 单 lane gate：`... gate.sh --lane auto|handoff|mailbox|seam`
- 三态：0 过 / 1 挂 / 77 全部 honest SKIP（不许把 SKIP 当 PASS）

## lane 表

| lane | 角色 | 文件边界（glob） | gate 命令 | 依赖 | 资源槽 |
|---|---|---|---|---|---|
| L1-auto | worker / lane lead | `pi-auto/extensions/**`、`pi-auto/src/**`、`pi-auto/lib.sh`、`pi-auto/test/**`、`pi-auto/README.md`、`pi-auto/CHANGELOG.md` | `gate.sh --lane auto` | — | L0 已开 `pi-plugins:seam-batch` |
| L1-handoff | worker / lane lead | `pi-agent-handoff/extensions/**`、`pi-agent-handoff/test/**`、`pi-agent-handoff/README.md`、`pi-agent-handoff/CHANGELOG.md` | `gate.sh --lane handoff` | — | 同上 |
| L1-mailbox | worker / lane lead | `pi-mailbox/index.ts`、`pi-mailbox/test/**`、`pi-mailbox/contract.md`、`pi-mailbox/README.md`、`pi-mailbox/CHANGELOG.md` | `gate.sh --lane mailbox` | — | 同上 |
| L1-seam（wave 2） | worker / lane lead | `pi-mailbox/bin/contract-check.mjs`、`pi-mailbox/test/handoff-seam.test.mjs`、`pi-mailbox/contract.md`（仅 §4/§6） | `gate.sh --lane seam` | L1-auto / L1-handoff / L1-mailbox | 同上 |
| L3-review（wave 2） | reviewer（只读） | 无写权限 | 独立重跑全部 lane gate | wave 1 三个 lane | — |

三个 wave-1 lane 落在**三个不同包目录**，文件互斥，不需要 worktree；同批派。L1-seam 只碰 pi-mailbox 的一个 bin 文件 + 新测试文件（wave 1 的 pi-mailbox lane 不碰它们，写作顺序上 wave 2 在 wave 1 之后）。

## 各 lane 验收（必须逐条打勾，缺一条即未验收）

### L1-auto
1. `session_start` 先回灌再 touch：同 `pid` + 同 `cwd` 时从 `readState(process.pid)` 恢复，**保留** `keepAlive`、`renewCount`、`renewDate`、`renewDone`、`lastRenewAt`、`idleNudges`、`idleDate`、`handoffStage`、`handoffPercent`、`handoffReminders`、`lastHandoffAt`；**重置** `rounds:0`、`outcome:"completed"`、`phase:"start"`、`lastNudgeAt:null`、`idleDueAt:null`、`contextPercentMax:null`、`startedAt:now`、`sessionId`（取 ctx）。
2. 新增用例：同 pid 同状态根、**重新实例化扩展**（第二次 boot 同一 cwd）后，上表保留字段仍在（先写状态文件再 boot）。不许只测纯函数。
3. `pi_renew_match` 增加第二支：`phase=="renew"` + `boot:true` + 当天 + pid **活着**但 `updatedAt` 超过 `PI_AUTO_RENEW_STALL_MIN`（默认 10，0=关）⇒ 走 `pi_mailbox_send` 递一条「交棒没发生」的 nudge（不是新拉会话），用 `renewNudgeAt` 标记只做一次；pid 已死的旧分支行为不变。
4. `test/lib.test.sh` 增用例：活 pid（`sleep 300 &`）+ 旧 `updatedAt` ⇒ 第一次出 nudge、第二次不再出；`PI_AUTO_RENEW_STALL_MIN=0` 关闭；死 pid 分支不回退。
5. `pi-auto` README 的「交棒兜底」段落补一句「活着但停滞」这一支；CHANGELOG 记一条。

### L1-handoff
1. 无人值守判据从 `inAutoMode()` 扩到 `inAutoMode() || isBootSession()`（boot env 与 `pi-auto/src/contract/paths.ts:isBootSession` 同源：`PI_AUTO_SESSION_ID|PI_BOOT_SESSION_ID|PI_RUN_DIR|PI_GUARD_DIR`），文案与 tool/command 两处提示同步；`session_start` 的警告同样按新判据。
2. 命令通道补齐 tool 的两条闸：`MAX_BRIEF_BYTES`（32 KiB，超限明确拒绝并说明「写文件给路径」）与 15 s 去抖（`lastHandoffAt`）；补用例：command 通道超限被拒、连派两次第二次被拒。
3. `LOOP_HINT` 改口径：「盘上计时器/后台命令（pi-auto `auto_timer`/`auto_bg`）与进程同 pid 存活，换会话后仍会叫醒你；前台命令与子代理绑定随上一会话结束」。
4. 新增用例：boot env 下 unpatched 时 tool 与 command 都拒绝并给原因；`PI_AUTO_HANDOFF` 未设时 boot 会话仍被拦。
5. README「Command `/handoff-new [brief text]`」段说明它也**是 pi-auto 的编排入口**（两条通道同一套闸）；CHANGELOG 记一条。

### L1-mailbox
1. 读方语义新增第 7 条：`session_start` 且 `reason ∈ {"new","fork"}` 时，把本收件箱里 `from==="pi-auto"` 且 `kind==="handoff"` 的件改名 `.stale` + 记 `logs/dropped.log`（`reason:"stale-after-session-replacement"`）；其余 `kind`（`timer`/`bg`/`idle`/`nudge`）**一律不动**（它们是给新会话的合法唤醒）。
2. 用例：`kind:"handoff"` 被扣下且落 `dropped.log`；`kind:"timer"`/`kind:null` 照常投递；`reason:"resume"` 时不扣（resume 不是换会话）。
3. `contract.md` §2 补该条 + §6 变更记录加一行（兼容变更，`contractVersion` 不变）。

### L1-seam（wave 2）
1. `contract-check.mjs` 新增并编号：
   - `C14` 命令名同源：`pi-auto` 派发字符串里的命令名 == `pi-agent-handoff` `registerCommand("handoff-new")` 的名字；
   - `C15` brief 上限同源：两侧 32 KiB 常量解析值相等 + pi-agent-handoff 的 command 通道确实引用它（行为断言：超限 brief 被拒）；
   - `C16` pi-auto 会话状态回灌不变量（行为：预写状态 → 重载实例 → 保留字段还在）；
   - `C17` 交棒可恢复性：`lib.sh` 的「活着但停滞」分支存在且 `pi_renew_match` 两支都能命中（行为断言）。
2. `pi-mailbox/test/handoff-seam.test.mjs`：同一 fake host 同时装 `pi-auto` + `pi-agent-handoff`，跑到 `auto_switch({action:"handoff"})` → settle → 断言 `newSession` **恰好 1 次**、新会话首条消息含 brief、`kind:"handoff"` 的旧件被扣下。
3. `contract-check` 与三个包的测试全绿；`SUMMARY pass=17 fail=0`（13+4）。

## 复核安排（规则 7）

| 产出 lane | 复核者 | 方式 | 必须回报 |
|---|---|---|---|
| L1-auto / L1-handoff / L1-mailbox / L1-seam | L3-review（**非产出方** reviewer） | 自己重跑 `gate.sh`（全 lane）+ 读 diff | 退出码 + 每个 lane 的 PASS/FAIL 行 + P1/P2/P3 清单（file:line） |

## 不改动声明（越界即退回）

- 不 bump 任何 `package.json` 版本、不 `npm publish`、不 `git commit`、不 `git push`（发版与推送是人工门）。
- 不动 `pi-session-lock` / `pi-session-follow` / `pi-wechat-gateway` / `web-search` / `context-meter` / `pi-file-write-guard`。
- 不动 `~/.pi/agent/settings.json`、`~/.pi/agent/state/**` 里的真实运行态（测试一律用 `mkdtemp`）。
- 不新增 agent 标签、不改 `subagents` 配置。
- 不重写 `pi-mailbox/contract.md` 的 mailboxRoot 口径与 5 写方清单（只加读者语义一条 + 变更记录）。

## 裁定记录

| 时间 | lane | 决定 | 依据 |
|---|---|---|---|
| 2026-12-06 21:5x | 布局 | 派 wave-1 三个 worker | 文件互斥（三包）、gate 已就位 |
| | | | |
| 2026-12-06 22:0x | gate A1 | 改成两级：A1a 全局边界才 FAIL、A1b 本 lane 越界降 INFO | 单 lane 共享 worktree 会因兄弟 lane 并发写而必然红（L1-auto 提出）；改后 `--lane auto` PASS=8 FAIL=0。lane 级越界改由 LANE.md 自述 diff + L3 复核判，最终一律看 `--lane all` |
| 2026-12-06 22:0x | wave 1 | 三条 lane 全落地，L0 抽样核过（rehydrate / lib.sh stall 支 / 命令通道闸 / dropStaleHandoffs 四处 diff） | `--lane {auto,handoff,mailbox}` 各 rc=0；`--lane all --fast` 仅剩 T-seam-1/2（wave 2 范围） |
| 2026-12-06 22:0x | 布局 | 派 wave 2：L1-seam（worker）+ L3-review（reviewer）并行 | wave 1 全部落地；seam 只碰 contract-check + 新测试文件，与 review 只读不冲突 |
| 2026-12-06 22:2x | wave 2 | L1-seam 落地（contract-check C14–C17 + 跨插件 e2e），L0 核过 `--lane all --fast` PASS=13 FAIL=0 | 首派因网关连接错误零产物，重派成功；`SUMMARY pass=17 fail=0` |
| 2026-12-06 22:2x | L3-review | **APPROVE-WITH-NITS**（P1=0 / P2=3 / P3=6），自跑 gate：auto/handoff/mailbox/seam/all 全 rc=0（`--lane all` PASS=22 FAIL=0），判据自证两条都真红过 | 报告 lanes/review-LANE.md；越界核对 20 条路径全归 lane，无越界 |
| 2026-12-06 22:3x | wave 3 | 派 L1-fix（单 worker）：3 条 P2 + 5 条 P3 逐条处置，验收含 `--lane all` rc=0 | 复核给的修法都在现成函数里，无架构变更；不动 gate.sh 与 pi-agent-handoff 实现 |
| 2026-12-06 22:4x | L3-review #2 | APPROVE-WITH-NITS：closure 7 CLOSED + 1 PARTIAL（idle.ts 5 处 writeState 绕过 merge），2 条 P3 | final-LANE.md |
| 2026-12-06 23:0x | wave 3→4 | fix 批（daemon 键合并/失效新鲜度闸/CHANGELOG 口径）→ fix2 批（saveState 统一写盘、procStart 进程身份闸、lib.test 竞态）；两次派发前挂（网关连接错误、零产物）均重派同 lane | `--lane all` rc=0 PASS=22 |
| 2026-12-06 23:1x | 终验 | **APPROVE-WITH-NITS**：3 条全 CLOSED，阴性控制真红过（删 merge 三行 ⇒ 用例红，还原 74/74 绿）；仅剩 1 条 report-only P3（lib.test.sh 跨午夜 `date +%F`）×3 次 rc=0 | final2-LANE.md；contract-check 17/17；`--lane all` PASS=22 FAIL=0 |
