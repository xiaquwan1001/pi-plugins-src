# 2026-12-12：注入正文精简 + 职责拆分审计 + boot 统计配额

状态：**A/B/C 三项均已完成并过门**（2026-12-12 12:2x）
涉及仓：`~/pi-plugins`（A、B 的落点）· `~/pi-hub-suite/pi-hub`（C）

## 0. 一句话结论

| # | 问题 | 结论 |
|---|---|---|
| A | 注入内容能否再精简 | 能。所有注入改为「标签 + 事实 + 一个下一步」，固定开销降 **60–78%**；常驻规矩从注入里移出（本来就在 `AGENTS.md` / 技能里），并用**字符预算门禁**钉住 |
| B | 还有没有职责该拆的插件 | **有 3 个真该拆的面，但都不该拆成新插件**（拆模块/拆可选面），**三条已落地并过门**：pi-mailbox 的「寻址+名册」→ `pi-mailbox/addressing` + C27/C28 对拍、pi-agent-handoff 的 hub 客户端 → `src/providers/hub.ts`、pi-file-write-guard 的 bash 变异面 → `src/bashface.ts` + `PI_WRITE_GUARD_BASH`；其余包职责单一，**不要动**，pi-auto 逐条判据见 §B.4 |
| C | kickoff 统计/配额 | 已加。`boot-sessions.json` 的 `limits`/`quota` 两个维度（今日 kickoff 次数、今日成本 USD），默认不配 = 老行为；本机已开 `kickoffsPerDay: 5` |

## A. 注入正文精简（已完成）

### A.1 口径（写进 pi-auto README「注入正文口径」节）

注入正文 = **标签 + 事实 + 一个下一步**，≤2 行：

- 标签：`【pi:auto:<kind>】` / `【pi:handoff:kickoff】` / `【pi:batch】` —— 让模型机械分清「这不是人敲的」；
- 事实：读数（到点时刻 / 上下文百分比 / rc / pid / 日志路径），不写推理；
- 下一步：**这一条**该做什么，不写通用行为守则。

常驻规矩（不轮内 `sleep`、不问不等确认、收工 `off`、交接线 35–40%、brief 怎么写）**不进注入**：
它们已经在 `~/.pi/agent/AGENTS.md`（规则 15/20/23）与技能里常驻，每条唤醒再抄一遍 = 每轮多烧 100–300 字符。

### A.2 读数（夹具：ECONNRESET / 40 / 35% / 一个词 INBOX；动态位会浮动）

| 注入 | 前 | 后 | 位置 |
|---|---|---|---|
| idle 轻推 | 180 | **78** | `pi-auto/src/units/session/idle.ts` |
| 网关断流轻推 | 188 | **84** | 同上 |
| 普通错误轻推 | 115 | **83** | 同上 |
| `auto_switch on` 立刻唤醒 | 71 | **61** | `pi-auto/src/units/session/switch.ts` |
| 夜间提醒 | 140 | **109** | `pi-auto/src/policy/reminder.ts` |
| 交接提醒 / 升级 | 237 / 263 | **154 / 179** | `pi-auto/src/policy/handoff-policy.ts` |
| 交接不可用 | 171 | **126** | 同上 |
| 开机简报抬头+收尾 | 165 | **108** | `pi-auto/src/policy/boot-brief.ts` |
| 计时器到点的两段守则 | 133 | **84** | `pi-auto/src/units/timer/index.ts` |
| 后台命令 结束/消失/超时/收货的尾句 | 每条 60–90 | **每条 0–40**（只留「接着收这单 / 看日志决定」） | `pi-auto/src/units/bg/index.ts` |
| 合并抬头（kit） | 55 | **42** | `pi-plugin-kit/index.mjs` `mergeBatchHeader()` |
| 交接 kickoff 固定尾巴 | ~500 | **97** | `pi-agent-handoff/src/brief.ts` `LOOP_HINT` |

pi-mailbox / wechat 的注入本来就只加一个来源标签（+ 积压年龄），**没有可精简的冗余**，不动。

### A.3 判据（机器钉住，不靠人肉复查）

- `pi-auto/test/inject-budget.test.mjs`（12 条）：逐条字符上限 + 必须带 `【pi:auto:<kind>】` 标签 + 一条阴性对照
  （把 idle 文案改回旧版必超预算）。
- `pi-agent-handoff/test/kickoff-budget.test.mjs`（2 条）：固定开销 ≤110 + 旧英文尾巴必超预算。
- `pi-plugin-kit/test/merge-batch.test.mjs`：抬头 ≤45 字符。
- 用例数：pi-auto 149→161、pi-agent-handoff 124→126、pi-plugin-kit 43→44；`registry.tsv` 已同步。
- 门：`bash tools/verify.sh --tests` = **11 PASS / 0 FAIL / 0 SKIP**（含 typecheck / 契约 C1-C26 / 用例数对账 / G3 棘轮）。

## B. 职责拆分审计（结论：3 个面拆模块，0 个包拆包）

先给判据，避免「看起来大就拆」：**拆包只在三种情形成立** ——
① 有第二个消费方（别的包/外部仓要 import 它）；② 生命周期不同（可选安装、可单独发版）；
③ 边界可机检（状态根/事件/注册名能各归各家）。否则拆包只是把 import 路径变长、门禁变多。

### B.1 表：13 个包逐个判

| 包 | 现职责（证据） | 判 | 理由 |
|---|---|---|---|
| **pi-mailbox** | 投递/认领/幂等（`src/delivery.ts` 727）· 名册与寻址身份（`index.ts` 的 `writePresence`/`resolveLabels`/`.pi/mailbox-target`）· GC（`src/gc.ts`）· 契约出口（`src/contract.mjs`）· 契约 gate（`bin/contract-check.mjs` 1276） | **拆模块（不拆包）** | 寻址身份是唯一被**第二个消费方**需要的面：`pi-wechat-gateway/src/config.ts:46` 手抄了一份 `mailboxRoot()`（`OWNERSHIP` §2 已记这笔债）。建议把「名册读取 + 根解析 + 收件人匹配」抽成 `src/addressing.mjs`（纯 .mjs，与 `contract.mjs` 同厚度），wechat 只读侧直接 import，消掉第二真源。投递与 GC 已分层，不需要再动 |
| **pi-wechat-gateway** | 网关 daemon（`gateway.ts` 422）· CLI（`main.ts` 591）· MCP 适配（`mcp.ts` 208）· 路由/入站格式化（`router.ts`） | **不拆** | 它本来就不是 pi 插件，是一个服务 + 两种入口（CLI/MCP）；MCP 已是独立 bin。唯一该做的是上面那条「别自己抄根解析」 |
| **pi-agent-handoff** | 交接语义（`provider.ts` 403）· hub HTTP 客户端（`hub-provider.ts` 205）· pi-subagents 集成（`extensions/pi-subagents-support.ts` 263）· brief 产物（`src/brief.ts`） | **拆模块（adapter 层）** | provider 的两份实现已是 adapter 形状（`capability`/`submit`）。`hub-provider.ts` 是**唯一依赖 hub HTTP 契约**的东西，建议挪到 `src/providers/hub.ts` 并让 `provider.ts` 只留选择逻辑 —— 将来 hub 契约变，改动面只剩一个文件。**不拆包**：拆出去后主包仍需它，安装面会变成「装 A 还要装 B」 |
| **pi-file-write-guard** | 写守门（未读先写 / 截断覆盖，`extensions/write-guard.ts` 452）· bash 变异检测（`src/bashgate.ts` 274）· 读状态（`src/readstate.ts`） | **拆模块（可选面）** | 两个 threat model：前者「别覆盖别人」，后者「别绕过 gate」。bash 面本来就是默认 warn、可降级，且误报率必然存在（注释自己写了 false negative 是预期）。建议把它的配置/降级（`bash_mutation` 的 off/warn/block）收成一个独立子模块 + 独立 env，让「只想守 write」的用户能整块关掉。**不拆包**：状态根是同一个（readstate） |
| **pi-auto** | 会话内无人值守：开关/唤醒/计时器/后台命令/交接提醒/开机简报（已按 `units/` 分层） | **不拆** | 2.0 之后已完成单元化（`kit`/`policy`/`units` 零交叉 import + 结构用例机检）。唯一余量：`units/bg/index.ts` 513 行里「v1 老条目迁移/认领」那段可再抽 `legacy.ts`，纯整理，不急 |
| **pi-session-integrity** | 写者 claim 心跳 + 切会话否决（`guard.mjs` 452）· 主人指针 owner/follower（`owner.mjs`）· 分歧点快照（`salvage.mjs`）· 检查 CLI（`inspect.mjs`/`commands.mjs`） | **不拆** | 三个面共享同一个状态根（`owners/`+`claims/`）与同一套 `/proc` 判活，拆开就要复制判活口径（上一轮刚把 proc 归到 kit）。owner 面已被 hub 只读消费，但那是**读**，不需要独立包 |
| **pi-plugin-kit** | agentDir/expandHome/原子 JSON/轮转/proc/bootMarker/tag/mergeBatch/settle 仲裁（661） | **不拆，但要盯** | 已经出现「按主题聚类」的趋势（路径 / 落盘 / 进程 / 通知）。判据：一旦 >800 行或出现第三个簇的独立语义，再拆 `kit-core` + `kit-notify`。现在拆 = 每个消费包多一条依赖 |
| **context-meter** | 纯测量（188 行） | 不拆 | 单一职责，0.1.5 起已把催办甩给 pi-auto |
| **pi-reload-queue** | 排队兑现（327 行） | 不拆 | 单一职责 |
| **pi-undo** | `/tree` 快捷入口（238 行） | 不拆 | 单一职责 |
| **web-search** | 多后端搜索/抓取 + Firefox 渲染兜底 + 扩展 + MCP + CLI（2816） | **不拆（已是双入口）** | 扩展与 MCP 共用同一实现是**刻意**的（避免两套行为）；provider 表是数据不是逻辑。真要拆也只会拆出 `web-search-core`，而目前只有一个消费仓，无收益 |
| **mcp-stdio-server** | stdio 骨架（零宿主 import） | 不拆 | 叶子骨架 |
| **pi-hub-status** | 只读 /hub 的配套命令 | 不拆 | 15 条用例的小件 |

### B.2 建议的落地顺序（都不动发布面）

1. **pi-mailbox `addressing.mjs`**（消掉 wechat 的第二份根解析 + 收件人匹配口径）—— 唯一「有第二个消费方」的证据，收益最大。
2. **pi-agent-handoff `providers/hub.ts`** —— 纯移动 + 一个 import 改动，hub 契约变更的影响面从 3 个文件收到 1 个。
3. **pi-file-write-guard bash 面收成可选子模块** —— 让「关掉 bash 检测」只需关一个开关，不影响 write 守门。

不建议做的事（写在此以防下轮又提）：把 pi-auto 拆成「计时器包 / 后台包」、把 pi-mailbox 拆成「投递包 + 名册包」、
把 pi-plugin-kit 提前拆 —— 三者都会让 `settings.json` 的 packages 变长、`OWNERSHIP` 表翻倍，而消费方全是本机同一套。

### B.3 落地记录（2026-12-12，按上表 1→2→3 执行完毕）

| # | 做了什么 | 证据 |
|---|---|---|
| 1 | **pi-mailbox 读方面单一入口**：新增发布出口 `pi-mailbox/addressing`（`src/addressing.mjs` + 手写 `addressing.d.mts`，纯 `.mjs`，零 kit 依赖），`presence.mjs` 增 `listPresence()`（谁在线的扫描判据）。**wechat 不加依赖**——它「不装 pi-mailbox 也能用」是硬约束（`src/contract.mjs` 头部写明），所以那份独立实现保留，改由契约门对拍：新增 **C27**（同夹具下两份 `listPresence` 的 pid 集合一致）与 **C28**（除契约出口与 wechat 独立实现外，任何文件自己拼 `presence/<pid>.json` 即红，已用造违规文件做过阴性控制） | `pi-mailbox/src/addressing.mjs`、`src/presence.mjs`、`bin/contract-check.mjs`（C27/C28）、`docs/ownership.md` §2 措辞由「债」改「刻意双实现 + 机检」 |
| 2 | **pi-agent-handoff hub 客户端收进 adapter 层**：`src/hub-provider.ts` → `src/providers/hub.ts`（纯移动 + 头部写清分工），`provider.ts` 只留来源选择；3 处 import 同改 | `pi-agent-handoff/src/providers/hub.ts`、`src/provider.ts:26`、`test/hub-provider.test.mjs`、`test/hub-live.test.mjs` |
| 3 | **pi-file-write-guard bash 面独立成可选面**：新增 `src/bashface.ts`（判据 + 档位 + 理由），扩展只剩「拿 verdict → `releaseOrBlock`」；新增进程级开关 `PI_WRITE_GUARD_BASH=off\|warn\|block`（优先于配置 `codes.bash_mutation`），两级 `off` 都连检测都不跑 | `pi-file-write-guard/src/bashface.ts`、`extensions/write-guard.ts`、`test/bashface.test.ts`（9 条：两级开关/env 优先/非法值当没写/enabled:false 连本面一起关/env 不影响其它三个门）、README「The bash face is a separate…」节 |

回归：`tools/verify.sh --tests` = **11 PASS / 0 FAIL / 0 SKIP**（契约门 30 项，含 C27/C28；用例数 pi-mailbox 124→126、
pi-file-write-guard 78→87，pi-agent-handoff 126 不变）；`registry.tsv` 与生成的 README 已同步。

### B.4 为什么 pi-auto **不**拆（逐条对判据）

先重申拆包的三条件：① 有第二个消费方 ② 生命周期不同（可独立安装/发版）③ 边界可机检。pi-auto 三条全不成立，
而且它已经在 2.0 做过一次「拆」，只是拆在**模块层**而不是包层：

1. **已经拆过一次，且拆在正确的层**：`pi-auto/` 现在是 `kit/`（进程内唤醒、状态、路径）+ `policy/`（纯策略，
   不认识宿主）+ `units/`（session / timer / bg / boot / night），单元之间**零交叉 import**，并有结构用例机检
   （`test/pi-auto.test.mjs` 的「units 之间零 import；policy 只 import kit；kit 不 import 宿主 pi / units」）。
   再拆包只是把同一进程里的模块搬到不同 npm 包，模块边界不会更清楚。
2. **运行时强耦合在一份进程态上**：一个 `waker`（合并窗口 50ms 的投递队列）、一份 `state/auto/<pid>.json`
   （开关/轮次/交接阶段/日预算）、一次 `agent_before_settle` 的派发权。拆成多包后这三样要么再造一个共享包
   （等于把 `pi-plugin-kit` 升级成 `pi-auto-core`，四五个包同时依赖它），要么靠 `globalThis` 符号做跨包单例 ——
   比现在更容易在「从 npm 装的两个副本」下静默失效（`claimSettleDispatch` 就是为这个坑才把槽挂到 globalThis）。
3. **生命周期完全一致**：计时器、后台命令、idle 轻推、交接提醒都**只能依附一个开着的会话进程**存在；
   没有任何场景是「只要计时器不要后台命令」。独立安装面不存在 ⇒ 拆包没有收益，只有依赖管理成本。
4. **真边界在「事件 owner」不在「包」**：`agent_before_settle` 单点归 pi-auto、`agent_settled` 四方共管由
   `claimSettleDispatch` 仲裁、注册名全仓唯一（G1）、settle 派发者 ↔ 表（G4）。这些机检都是**按仓**做的；
   拆包只会让 G1/G2/G4/注册矩阵跨包、判定更难，而 owner 矩阵一行都不变。
5. **成本是实打实的**：`settings.json` 的 packages 变长、`registry.tsv` 加行、发布面（先 kit 再各消费包逐一
   repin）翻倍，而消费方还是本机这一套。拆包只在「别人要**只装其中一块**」时才划算 —— pi-auto 没有这种用户。
6. **唯一真该治理的是文件体积，不是包边界**：`units/bg/index.ts` 513 行里「v1 老条目迁移/认领」一段可以再抽
   `legacy.ts`（纯整理、判据不变），已记在本轮余量里；这与「拆包」是两件事。

反过来说：如果哪天出现「**别的程序**要在没有 pi 会话的进程里排一个定时唤醒」，那时才轮到把 waker/timer 抽成
独立包 —— 判据是**第二消费方出现**，不是「包看起来大」。

## C. 开机拉起的统计与配额（已完成）

### C.1 落点

| 文件 | 改动 |
|---|---|
| `pi-hub/src/boot.mjs` | `localDateKey`/`localDayStartMs`、`normalizeLimits`/`effectiveLimits`/`quotaDecision`、状态 v2（`readBootLedger`/`recordKickoff`/`pruneDays`/`kickoffsToday`，v1 兼容）、`parseBootConfig` 读 `limits`/`quota`、`planBootSessions` 挂配额 |
| `pi-hub/src/boot-cost.mjs`（新） | `costFromSessionFile` / `costTodayByCwd`：从会话文件实测「今天这个项目花了多少」 |
| `pi-hub/src/cli/boot.mjs` | 读账、算成本（只对配了 `costPerDayUsd` 的条目扫盘）、配额拒绝时打 `BOOT quota …` 一行、成功后 `recordKickoff` 与 runs 同一次原子写、`--json` 增加 `quota` 块 |
| `pi-hub/README.md` | 新增「统计与配额」节（含 JSON 例、判定顺序、量不到不拦、对账口径） |
| `pi-hub/CHANGELOG.md` | 「未发布 — 开机拉起的统计与配额」 |
| `pi-hub/test/boot-quota.mjs`（新） | 41 条：配额归一化/判定、日账 v1↔v2、`planBootSessions` 挂点、成本实测（含 3 条阴性控制） |

### C.2 配置面

```json
{
  "version": 1,
  "limits": { "kickoffsPerDay": 5 },
  "sessions": [
    { "cwd": "/home/me/proj-a" },
    { "cwd": "/home/me/proj-b", "quota": { "kickoffsPerDay": 2, "costPerDayUsd": 1.5 } }
  ]
}
```

- 两个维度各自缺省 = **不限**（默认行为与 v0.32.2 完全一致）；条目 `quota` 按字段覆盖根 `limits`。
- 判定顺序：`at/every` → `disabled` → `missing_dir` → `live` → `expired` → **配额** → `too_many_live`。
- 拒绝 reason：`quota_kickoffs` / `quota_cost`；journal 另打一行读数
  `BOOT quota cwd=… reason=… kickoffs=3/5 cost=$1.230/$1.50`。
- 成本**实测不记账**：每次判定扫「今天动过的、本项目会话文件」的 `message.usage.cost.total`，按**本地零点**切；
  读不到 ⇒ 按未知不拦 + `BOOT warn cost_read_failed`。
- 状态 `boot-state.json` 升 v2：`{version:2, runs:{…}, days:{"<YYYY-MM-DD>":{<realpath>:{kickoffs:N}}}}`，
  `days` 只留最近 7 天；v1 仍可读（升级不丢去重时间）；文件不存在（首次）不刷 warn。

### C.3 实测证据

```
# 全局 limits=5、条目 quota=1，状态里今天已记 1 次
$ node bin/pi-hub.mjs boot --config /tmp/qt/cfg.json --dry-run
BOOT skip cwd=/tmp/qt/proj reason=quota_kickoffs
BOOT quota cwd=/tmp/qt/proj reason=quota_kickoffs kickoffs=1/1 cost=-/$2.00

# 成本维度（本机真实会话库，costPerDayUsd=0.01 故意压低）
$ node bin/pi-hub.mjs boot --config /tmp/qt/cfg2.json --dry-run --json
costTodayUsd = {"/home/xuqianhui/pi-plugins": 16.662847555999996}   scanned={sessions:9, unreadable:0}
skipped = [("/home/xuqianhui/pi-plugins","quota_cost")]
```

### C.4 本机已启用

`~/.config/pi-hub/boot-sessions.json` 增 `"limits": {"kickoffsPerDay": 5}`（备份
`boot-sessions.json.bak-<时间戳>` 同目录）；四个白名单项目（Median / y700-elden / lobcorp-remake-rs / limbus-auto）
现在每个每天最多被自动拉起 5 次。成本额度暂未设（无金额口径），需要时加
`"costPerDayUsd": N`（或某一条单独写 `quota`）。

### C.5 门禁状态

- `node test/boot.mjs` / `test/boot-schedule.mjs` / `test/boot-quota.mjs` 全 OK。
- `bash scripts/gate.sh --fast`：`syntax` / `protocol` / `decouple` **PASS**；
  `web-build` 与 `protocol-test` **FAIL 与本批无关** —— 工作树里另有未提交的在建改动
  （`web/*.js` 生成物 13 处 stale、`docs/PROTOCOL.md`/`protocol/endpoints.json`/`src/server.mjs` 已改、
  android `versionName` 0.25.1 vs 0.25.2 不一致），属并行工作，未动。

## C6. v1 老等待件退休（2026-12-12，用户拍板「可以开始退役」）

**结论：不再按时间窗猜归属 —— 读到 v1 条目就退休（移除 + 批审计），不做迁移/认领。**

| 项 | 前 | 后 |
|---|---|---|
| 计时器 v1 | `claimLegacyTimers()` + `classifyLegacyEntry()` 四分支（本会话后认领 / 用户 tui 收养为 shared / 更早的休眠 `legacy-unknown` / 超 7 天回收） | `retireLegacyTimers()`：v1 条目一律退休（审计 `timer-legacy-retired`，按批指纹去重，带 ids）；pid 复用整份退休（`timers-foreign-process-retired`） |
| 后台命令 v1 | `claimLegacyBgJobs()`（时间窗认领 + `LEGACY_BG_SESSION_ID` 休眠占位）+ `dormantLegacy()` 轮询/计数分支 | `retireLegacyBgJobs()`：v1 条目退休（`bg-legacy-retired`），`isOwnJob()` 只认 `sessionId` 命中或 `origin:"shared"`；`bg/<id>/` 现场按原有年龄口径留一天 |
| 读侧 | 认 v2 信封 + v1 裸数组 | 仍认（**这一版只为认出并退休它们**）；下一版连裸数组读兼容一起删，`sessionId` 改必填 |

为什么现在退：
1. 2.0（2026-12-10）起写口一律 v2 信封 + 每条带 `sessionId`，v1 只可能来自 ≤3.2.x，已过一个发布周期；
2. 本机实测：`~/.pi/agent/state/auto/{timers,bg}/*.json` 里 `缺 sessionId = 0`（就一份 v2 计时器索引），
   也就是说这次退休在本机**不会丢任何在跑的东西**；
3. 猜归属是这套机制里唯一会**猜错**的地方（猜错 = 跨会话叫醒，2026-12-10 那个 bug 的来源），而它的收益只剩
   给「已经不存在的会话」补一次唤醒 —— 会话内等待件本来就没这个能力（进程一死唤醒就不存在）；
4. 留着「休眠 + legacy-unknown」的条目只会让索引单调增长，且每次 `reconcile()` 都要重新判一遍。

判据：`pi-auto/test/session-scope.test.mjs` 的 ⑦/⑧/⑨/⑮/⑰ 全部改为退休行为（不叫醒、落审计、盘上消失），
外加 `retireLegacyTimers` 两条（v1 不分 source 一律退休 + 幂等；pid 复用整份退休）；用例 161 → 162。

## D. 未做（有意留白）

1. `pi-hub` 的配额只在 hub 侧（`boot` tick）；桌面 TUI 手工开同一项目不计数 —— 口径是「自动拉起」而不是「今天开了几个会话」，
   若要覆盖手工，得在 `pi-hub` 的 `POST /v1/sessions` 里也记 `days`，属另一个契约面。
2. B 表三个拆模块动作**已落地**（§B.3）。`pi-auto` 的 `units/bg/legacy.ts` 抽离**因 v1 退休而取消**（没有 legacy 段可抽了，见 §C6）。
3. 注入正文没有留「详细版」开关：冗余本来就不该存在，需要时改注入文案 + 同步预算数字即可。
