# pi-auto 2.0：单元化 + 复用 pi API + 去掉信箱写方

日期 2026-12-07 · 仓库 `~/pi-plugins/pi-auto` · 基线 = `5548dd7`（1.0.0，33 用例全绿；
`node pi-mailbox/bin/contract-check.mjs` 实测 11 pass / 6 fail，失败项全是 1.0 删除后的陈旧引用）。

## 0 目标（用户口径 → 决定）

| # | 要求 | 本轮决定 |
|---|---|---|
| 1 | 能用 pi 提供的 API 尽量复用 | 自己唤醒自己改走 `pi.sendUserMessage`（不再写文件信箱）；`pi.getCommands()` 判 `/handoff-new` 是否存在（不再扫 settings.json）；`ctx.hasUI` / `ctx.isIdle()` / `ctx.getContextUsage()` / `ctx.sessionManager` 一律用原生面 |
| 2 | 拆成自包含最小单元 | 单包多单元：`kit/`（纯 Node）+ `units/{session,timer,bg,night,handoff}`；**units 之间零 import**，交叉需求由入口注入 port。不拆 npm 包（1.0 的闭包已很小，拆包只增发布/CI 面） |
| 3 | 复用本地其它插件机制并做好桥 | 跨进程投递仍归 `pi-mailbox`（外部 `mailbox-send`/微信网关/只读跟随）；pi-auto 不再当信箱写方，契约门与 `contract.md` 同步改（写方 5→4）。pi-mailbox 既不装也不影响 pi-auto 自唤醒 |
| 4 | 尽量不依赖 tmux | 1.0 已删干净（grep 只剩 README/CHANGELOG 历史说明）；2.0 复检 0 命中，README 保留一句「不用 tmux」 |

## 1 现状问题（都是实测，不是推断）

1. **自唤醒要绕文件信箱**：`enqueueMailbox` 写 `inbox/<pid>/*.json`，等 pi-mailbox 4s 轮询注入。
   没装 pi-mailbox ⇒ 所有 `auto_timer`/`auto_bg`/idle 轻推**静默丢失**（package.json 既没声明它）。
   pi 自己就能 `sendUserMessage`，这一层纯属多余。
2. **`boot` 会话标记已成死门**：`isBootSession()` 认 `PI_AUTO_SESSION_ID` 等环境变量，1.0 删了启动器之后
   没有任何东西设它们（本会话实测 `env | grep PI_` 无此名）。后果：`auto_switch({action:"handoff"})`
   在所有真实会话里都降级成「这是手开会话」，`PI_AUTO_HANDOFF=auto` 永远不触发。
3. **1.0 遗留死码**：`continuationText` / `handoffContinuationText`（0 调用）、`resolveDir`（0 调用）、
   `slug`/`slugFor`（只写不用）、`config.json` 首装机制（`installedAt` 只进审计）、两个扩展入口重复
   `inChildProcess()` 与 `session_start` 广播、`renewBrief` 与 `mechanicalBrief` 各抄一份 40 行 git 事实采集。
4. **unit 之间反向 import**：`session/handoff.ts` import `jobs/timers`+`jobs/bg` 就为了数「有没有等待件」；
   `session/runtime.ts` import `jobs/timers` 清场；`jobs/runtime.ts` import `core/mailbox` 投递。
5. **契约门腐烂**：`contract-check` 的 C6（bash↔TS）、C7/C8（plan.json）、C17（`pi-auto` CLI）指向已删文件，
   C1 还把 pi-auto 列成信箱写方。当前它是红的，等于「跨仓衔接」这条门已经失效。

## 2 目标布局

```
extensions/pi-auto.ts          唯一入口：inChildProcess 闸 + 装配 + 事件转接（~110 行）
src/kit/
  paths.ts                     autoRoot/statePath/audit/formatLocal/localDate/procStartTime/inChildProcess
  wake.ts                      createWaker(send)：进程内合并投递（dedupeKey / deliverAs / 清空）
src/policy/                     纯策略层（无状态、不认识 pi；只 import kit）
  handoff-policy.ts            阈值/模式/stage/冷却/提醒文案
  handoff-brief.ts             repoFacts() 一份事实采集 → renewBrief / mechanicalBrief
src/units/session/             会话开关单元（唯一写 session-<pid>.json 的地方）
  state.ts                     AutoState 契约 + rehydrate（pid/procStart 闸）
  idle.ts                      idle 轻推 + 错误轻推（句柄 + 有界退避）
  runtime.ts                   闭包：touch/save/status/清场/keepAlive
  switch.ts                    auto_switch 工具 + /auto 命令
  settle.ts                    agent_before_settle / agent_settled
src/units/timer/               auto_timer + /timer（timers/<pid>.json 唯一写方）
  parse.ts  store.ts  index.ts
src/units/bg/                  auto_bg（bg/<pid>.json + out.log/rc，rc 轮询）
  store.ts  index.ts
src/units/night.ts             夜间提醒（读 session 状态文件判开关，不 import session）
src/contract.ts                稳定公共出口（测试与跨仓门只认这里）
```

依赖规则（机检）：`kit/` 只 import node 标准库；`policy/` 只 import `kit/`；`units/*` 只 import `kit/` + `policy/`（`session/*` 内部互相 import 视为同一单元）；
`units` 之间零 import；`extensions/pi-auto.ts` 是唯一装配点。落地时把 handoff 从 `units/` 提到 `policy/`（它是被判据层调用的纯库，放进 units 反而要允许 session→handoff 的跨单元 import）。

交叉需求走入口注入的 port：
- `wake(...)`：唯一投递出口（全部单元用）。
- `pending(): {timers, jobs, nextDue}`：session 的 settle 用它判「有等待件就不排 idle」，由入口从 timer/bg 拼。
- `handoffCommandAvailable(): boolean`：`pi.getCommands()` 里有没有 `handoff-new`。

## 3 投递语义变化（唯一的行为变更，需写进 CHANGELOG/README）

| | 1.0 | 2.0 |
|---|---|---|
| 通道 | `inbox/<pid>/*.json` → pi-mailbox 4s 轮询 | `pi.sendUserMessage` 直接注入 |
| 延迟 | ≤4s + 轮询 | 合并窗口 50ms（`PI_AUTO_WAKE_MS` 可调） |
| 合并 | pi-mailbox 同批合并 | waker 合并：`【pi-auto 汇总 N 条】`，任一条 followUp ⇒ 整批 followUp |
| dedupeKey | 同 key 未投递件替换 | 同 key 队列内替换 |
| 过期 | `expiresAt`（20min/1h） | 不需要：消息在进程内排队，最长 50ms |
| `off` 清场 | 删收件箱里 pi-auto 件 | 清空 waker 队列（同 cwd） |
| 缺 pi-mailbox | 全部唤醒丢失 | 无影响 |
| 跨进程 | 同（pi-mailbox） | 同（pi-mailbox，pi-auto 不再是写方） |

`session_start` 的「换会话扣旧 handoff 件」规则（contract §2.7）只对 pi-auto 写方有意义 ⇒ pi-mailbox 保留读侧代码
（兼容旧版 pi-auto），`contract.md` 标注为 legacy-only，C1 写方清单去 pi-auto，新增 C18：
`pi-auto` 源码里不得再出现信箱写方（防回退）。

## 4 语义修正（顺带修 3 个真 bug）

1. 删 `boot` 概念：显式 `auto_switch({action:"handoff"})` 任何会话都允许（agent 自己判断该交棒；
   换会话是可见动作，不需要隐藏的环境标记）。仅 `PI_AUTO_HANDOFF=auto`（到线**自动**派）按
   「命令存在」判据，默认仍是 `remind`。
2. `PI_AUTO_HANDOFF=auto` 前置判据 = `pi.getCommands()` 含 `handoff-new`（与 pi-agent-handoff 同源），
   不再正则扫 settings.json 文本。
3. 删 `config.json` 首装机制：默认 on + `PI_AUTO_DEFAULT_ON=0` 关，语义不变但少一份状态文件。

## 5 验收

- `cd pi-auto && npm test`（重写后 ≥30 用例，覆盖：开关/idle/nudge/交接/brief/计时器/夜间/后台命令/waker 合并与去重/off 清场）
- `npm run validate`（test + import smoke + pack dry）
- `node pi-mailbox/bin/contract-check.mjs` 0 FAIL（C6/C7/C8/C17 retire，C1 去 pi-auto，C5 与新路径对拍，C16 改指新入口）
- 结构门（新用例）：units 之间零 import、kit 不 import units/pi 宿主
- `grep -rn tmux pi-auto/src pi-auto/extensions` = 0
- 目录/行数对比：src 行数、扩展入口数、死码删除量写进 REPORT

## 6 不做

- 不拆 npm 包（单包多单元已验证足够；拆包只把 `package.json`/CI/发版面 ×3）。
- 不引入事件总线/插件间注册中心：port 由入口显式注入，读代码即可见。
- 不把 idle/nudge 塞进 timers 存储：它们只属于当前会话实例，落盘反而要在 `session_start` 反复对账。
- 不删 `session-<pid>.json`（`/new`/`/reload` 同 pid 回灌 + 夜间/关闸读盘都要它；pi 的 `appendEntry`
  随会话文件走，交接后新会话看不到）。
