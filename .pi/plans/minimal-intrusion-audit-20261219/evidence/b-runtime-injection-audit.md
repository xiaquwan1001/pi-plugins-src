# B｜运行时消息注入审计：开关、默认与打扰度

**审计时间**：2026-12-19 15:35–15:50 CST｜**BASE**：`05dcdf7`｜**方式**：只读源码枚举注入出口（`injectUserMessage` / `injectCommand` / `pi.sendMessage` / `custom_message` / `tool_result` 追加 / `ui.notify`）+ 本机审计日志快照

**结论一句话**：注入通道分为三类——**自发环境推力**（ambient：loop/nudge/handoff 提醒/夜间提醒）、**显式等待件**（agent 自己排的 timer/bg、显式 handoff/reload/undo、外部 mailbox）、**反应式提示**（write-guard/project-rules）。**最严重违规是默认组合**：`initialKeepAlive` 默认 `true`（`pi-auto-core/src/state.mjs:66-70`）+ `loopEnabled` 默认 `true`（`pi-auto/src/policy/loop.ts:19-23`），普通新会话每轮 completed 都会自动续轮，直到 agent 主动 off，属于「一直踢 agent」；夜间提醒默认 23:30 也是 ambient 默认开。**缺开关**：`pi-mailbox` 每 4 秒轮询注入无总开关；boot 简报只有隐式门无显式 off 开关；timer/bg 无全局注入 kill switch。

---

## 1. 注入通道总表（逐条可核对）

| # | 通道 | 包 | 触发/出口（file:line） | 机制 | 默认 | 开关 | 判级/意见 |
|---|---|---|---|---|---|---|---|
| 1 | loop 续轮草稿 | pi-auto | `pi-auto/src/units/session/settle.ts:220-236`；策略 `pi-auto/src/policy/loop.ts:18-23` | `agent_before_settle` 追加 `custom_message` + `continue:true` | **开**（keepAlive 且 completed、无等待件、未到线；keepAlive 默认开） | `PI_AUTO_LOOP=off`（opt-out） | **P0 默认违规**：未设即开 + 不设上限/延迟，逐轮续轮；应改 opt-in 默认 off |
| 2 | keepAlive 默认开关 | pi-auto / pi-auto-core | `pi-auto-core/src/state.mjs:65-70`；`pi-auto/src/units/session/switch.ts:242` | 控制提醒/loop/错误轻推的母开关 | **开**（`initialKeepAlive({})===true`） | `PI_AUTO_DEFAULT_ON=0` | **P0 默认违规**：人工新会话默认进入无人值守态；应默认 off，`/auto on` 显式开 |
| 3 | 错误轻推 | pi-auto | `pi-auto/src/units/session/settle.ts:248-282`；`pi-auto/src/units/session/idle.ts:225-243`；口径 `pi-auto/src/policy/error-class.ts:109-123` | waker → `injectUserMessage`（`pi-auto/extensions/pi-auto.ts:78`） | `PI_ERROR_NUDGE=auto`（仅 keepAlive）；只对 gateway 类、每轮最多 1 次 | `PI_ERROR_NUDGE=off`、`PI_AUTO_NUDGE_MAX=0`、`PI_AUTO_NUDGE_ON_ABORT=0`（默认） | P1 有界、有开关；但叠加 keepAlive 默认开后变 ambient 默认开；keepAlive 默认 off 后自然收敛 |
| 4 | 交接线提醒 | pi-auto | `pi-auto/src/units/session/settle.ts:123-202`；策略 `pi-auto/src/policy/handoff-policy.ts:9-24`、`pi-auto/src/policy/reminder.ts:157-216` | keepAlive 时 `rt.wake`（sendUserMessage）；off 时仅 `ctx.ui.notify` | `PI_AUTO_HANDOFF=remind`（阈值 35%；每线一次，掉回 −5 重武装） | `PI_AUTO_HANDOFF=off` | P1 有开关但默认开；keepAlive 默认 off 后只 UI 提示不注模型 |
| 5 | 夜间提醒 | pi-auto | `pi-auto/src/units/night.ts:22,34-53`；文案 `pi-auto/src/policy/reminder.ts:140-154` | 定时器 → `wake` → `injectUserMessage` | **开，默认 23:30**（仅 keepAlive） | `PI_AUTO_NIGHT_REMIND=off` | **P1 默认违规**：ambient 定时注入默认开；应默认 off，opt-in `HH:MM` |
| 6 | 开机简报 | pi-auto | `pi-auto/src/units/boot/index.ts:79,153-169`；拼装 `pi-auto/src/policy/boot-brief.ts:78-95` | `wake(deliverAs:steer)` | 仅 `PI_HUB_BOOT=1` 且 `reason===startup` 一次 | 无显式 off（只能不设 PI_HUB_BOOT） | P2：建议加 `PI_AUTO_BOOT_BRIEF=off` 显式开关；只在启动方开机拉起时触发 |
| 7 | `on` 立即接续 | pi-auto | `pi-auto/src/units/session/switch.ts:34,45-58` | `rt.wake`（kind=idle） | 只在 agent 显式 `auto_switch on` 且空闲时 | 不调用即不发生 | ✅ 显式动作，合理 |
| 8 | timer 到点唤醒 | pi-auto-timer | `pi-auto-timer/src/index.ts:50-89,210` | `wake` → `injectUserMessage` | 显式 `auto_timer set` 才发生；`receiving()` 无 state 时默认 true（`pi-auto-timer/extensions/pi-auto-timer.ts:43-46`） | cancel；`auto_switch off` 清场（有 state 时） | P2：显式等待件合理；建议统一 kill switch（见 §4） |
| 9 | bg 完成/超时/丢失/收货 | pi-auto-bg | `pi-auto-bg/src/index.ts:185,209,234,453,466`（唤醒正文内联 `slice(-800)` 日志尾：`:168,205,230` → `:189,213,238`）；入口 `pi-auto-bg/extensions/pi-auto-bg.ts:38-47` | `wake` → `injectUserMessage` | 显式 `auto_bg` 才发生；启动 prune 会在有死条目/收货条目时 wake；无 state 时 receiving 默认 true | cancel；off 清场（有 state 时） | P2：显式等待件合理；但唤醒正文内联 800 字符日志尾（索引+懒加载违规，见 C 报告）；启动 prune 的 `bg-lost`/`bg` 收货在无 state 时也会注入，建议受全局开关约束 |
| 10 | mailbox 投递 | pi-mailbox | `pi-mailbox/index.ts:93,159-160,212-218`；决策 `pi-mailbox/src/delivery/plan.ts:70-110` | 每 4000ms 扫 inbox → `injectUserMessage`（默认 steer） | 有消息到达即注入 | **无注入总开关**（`PI_MAILBOX_INSTANCE_GUARD=0` 只是关校验，反而更松） | **P1 缺开关**：必须加 `PI_MAILBOX_INJECT=off`（或 `PI_MAILBOX_OFF=1`）；默认可按「外部显式发送」保留 on，但必须可关 |
| 11 | peer 后来者通报 | pi-peer-agent | `pi-peer-agent/src/peer-notice.mjs:69-77,252`；入口 `pi-peer-agent/extensions/pi-peer-agent.ts:276-305` | `pi.sendMessage({customType:"pi-peer-agent:peer"})`，不带 triggerTurn | **默认关闭** | `PI_SESSION_SPAWN_PEER_NOTICE=on|1|true`（默认 off） | ✅ **正面样本**：默认最小干扰、显式 opt-in、忙时排队/有 TTL |
| 12 | 换会话 kickoff | pi-agent-handoff | 派发 `pi-agent-handoff/extensions/parts/events.ts:35`（`injectCommand("/handoff-new")`）；注入 `pi-agent-handoff/extensions/parts/commands.ts:162`（`injectUserMessage`） | 显式 tool/命令或 `PI_AUTO_HANDOFF=auto` 后 settle 派发 | 仅显式交接或 auto 模式到线 | 不调用 tool / `PI_AUTO_HANDOFF=off` | ✅ 显式触发；kickoff 默认 pointer（见 C 报告） |
| 13 | reload 排期 | pi-reload-queue | `pi-reload-queue/extensions/pi-reload-queue.ts:200,214` | `injectCommand("/reload-later")` | 仅显式 `/reload-later` 或 `reload_runtime` 后 settle | 不排即不发生 | ✅ 显式；工具 deferred |
| 14 | undo 快捷键 | pi-undo | `pi-undo/extensions/undo.ts:144` | `injectCommand("/undo")` | 仅按快捷键触发 | 不按即不发生 | ✅ 显式 |
| 15 | write-guard 警告 | pi-file-write-guard | `pi-file-write-guard/extensions/write-guard.ts:59-60,130-134,363-374`；配置 `src/config.ts:16-22,80-84` | `tool_result` 追加 `[write-guard warn: ...]`（模型可见） | 启用；`not_read/modified_since_read/truncated_write` 默认 block，bash 变异默认 `warn_after_block` | `enabled:false` 或 `codes.*:off`（配置，`config.ts:140-161`） | P2 反应式、有开关；不是每轮预注入 |
| 16 | project-rules 拦截/确认 | pi-project-rules | `pi-project-rules/extensions/project-rules.ts:22-26`；`src/gate.mjs:194-225,241-351` | `tool_call` block 理由 / `ui.confirm` | 项目登记规则才生效 | 项目 registry 规则 `enabled` / 不登记 | P2 项目显式 opt-in、反应式 |
| 17 | session-integrity 告警 | pi-session-integrity | `pi-session-integrity/src/guard.mjs:195,219,298,338,379,407,510` | 仅 `ctx.ui.notify`（不进模型上下文）；`session_before_switch` 可 cancel | 启用；无多写风险时静默 | `PI_SESSION_INTEGRITY_OFF=off` | ✅ 不注入模型消息；有总开关 |
| 18 | taskboard 工具面激活 | pi-taskboard | `pi-taskboard/extensions/pi-taskboard.ts:391-397`（setActiveTools 在 `:393`） | `pi.setActiveTools` 加 `tool_search` | 每会话尝试激活 `tool_search`（索引） | 无独立开关 | P2 仅工具面索引；见 A-5 |
| 18b | reload-queue 工具面激活 | pi-reload-queue | `pi-reload-queue/extensions/pi-reload-queue.ts:251` | `pi.setActiveTools` 加 `tool_search` | 每会话尝试激活 `tool_search`（索引） | 无独立开关 | P2 同型；建议与 taskboard 统一开关（见 C §4） |
| 19 | wechat 入站 | pi-wechat-gateway | 不直接注入：落 `<state>/inbox-queue`（`src/deliver.ts:30`），由 `wechat_pull` MCP 显式拉取 | 队列文件 | 无自动注入 | 不拉取即不入会话 | ✅ 不由网关直注模型 |

**无注入出口的包（已核对）**：`pi-session-registry`（只写 presence）、`context-meter`（只 `ctx.ui.setStatus` + 工具结果）、`pi-hub-status`（只命令 notify）、`pi-plugins-ecosystem`（只命令 notify）、`pi-source-gate`/`pi-hub-client`（纯库，无 extensions）、`pi-budget`（shell 预算工具，无扩展入口）、`pi-plugin-kit`/`pi-auto-core`/`pi-session-inject`（库，无扩展）。

## 2. 默认最小化判定

| 项 | 现状默认 | 是否符合「默认最小化干扰」 | 目标默认 |
|---|---|---|---|
| `initialKeepAlive` | **true**（`state.mjs:66-70`） | ❌ 人工新会话默认无人值守 | **false**（显式 `/auto on` 或 `PI_AUTO_DEFAULT_ON=1`） |
| loop 续轮 | **on**（`loop.ts:19-23`） | ❌ 逐轮自动续轮，无上限 | **off**（显式 `PI_AUTO_LOOP=on`） |
| 夜间提醒 | **23:30 on**（`night.ts:22,34`） | ❌ ambient 定时注入 | **off**（显式 `PI_AUTO_NIGHT_REMIND=HH:MM`） |
| 交接线提醒 | `remind` + 阈值 35%（`handoff-policy.ts:9-24`） | ⚠️ keepAlive 默认 off 后只 UI notify 不注模型 | 保持 `remind`（依赖 keepAlive 默认关收敛） |
| 错误轻推 | `auto`（仅 keepAlive）+ 每轮 ≤1 + gateway 类 | ⚠️ 同上，依赖 keepAlive 默认关 | 保持 `auto` 或改 opt-in |
| idle 轻推 | **0/关**（`idle.ts:18`，6.0.0 已默认关） | ✅ 已是正面样本 | 保持 |
| peer 通报 | **off**（`peer-notice.mjs:69-77`） | ✅ 正面样本 | 保持 |
| boot 简报 | 仅 `PI_HUB_BOOT=1` | ⚠️ 隐式门；缺显式 off | 加 `PI_AUTO_BOOT_BRIEF=off` |
| mailbox 注入 | on（有件即投，无总开关） | ⚠️ 显式外部发送可接受，但缺开关 | 加 `PI_MAILBOX_INJECT=off`（默认 on 或按需 off） |
| handoff kickoff | pointer（`config.ts:54`） | ✅ 默认指针 | 保持 |

## 3. 本机实测快照（可复算）

**auto 审计日志**（`~/.pi/agent/state/auto/audit.log*`，3 份共 43,613 条 JSON，2026-12-19 15:35 快照；命令 `python3` 统计 `kind`）：

| kind | 总计数 | 说明 |
|---|---:|---|
| `wake-delivered` | 5158 | 所有发送到会话的 wake（含 timer/bg/nudge/handoff/night/boot） |
| `continue` | 20 | loop 续轮（全部为 2026-12-19 产生，新 loop 回归当天） |
| `idle-nudge` | 646 | 历史 idle 轻推（旧代码默认开时产生；12-13～12-18 日均 33–82 次，12-19 当日 0 次，与 6.0.0 默认关一致） |
| `nudge-enqueued` | 604 | 错误轻推排队（历史，含旧默认更宽口径） |
| `boot-brief` / `boot-brief skip` | 216 / 5166 | 开机简报实际注入 / 跳过 |
| `bg-done` / `bg-lost` | 1052 / 3 | 后台命令完成 / 丢失 |
| `handoff-submitted` | 2 | 显式交棒提交（另见 handoff 审计 159 条 dispatch） |
| `off` / `on` | 815 / 115 | 开关显式操作 |
| 2026-12-19 当日 | `continue` 20、`wake-delivered` 234、`nudge-enqueued` 8、`boot-brief` 23、`bg-done` 12 | 说明默认 combo 一旦被会话触发会高频注消息 |

**会话文件侧抽证（1536 个 mtime<3d 的 `.jsonl`，含文件内历史，不等于 3 天增量）**：`custom_message` 类型 `pi-peer-agent:peer` 178、`pi-auto-continuation` 18；`【pi:...】` 标签出现次数：`handoff:kickoff` 1267、`auto:timer` 603、`mailbox` 469、`auto:idle` 394、`auto:loop` 281、`peer-agent:peer` 257、`auto:nudge` 251、`auto:bg-done` 98、`auto:boot` 54。**历史里 peer 通报 257 次与今日默认 off 并存**，说明旧版/旧 opt-in 会话仍在，但本审计的现码默认是 off（`peer-notice.mjs:69-77`）。

**可复算命令**：
```bash
# auto 审计 kind 计数
python3 - <<'PY'
import glob,json,os,collections
c=collections.Counter()
for fn in glob.glob(os.path.expanduser('~/.pi/agent/state/auto/audit.log*')):
  for line in open(fn,errors='ignore'):
    try:d=json.loads(line)
    except:continue
    c[str(d.get('kind','?'))]+=1
print(sum(c.values()), c.most_common(20))
PY
# handoff 审计 dispatch / pointer 统计
python3 - <<'PY'
import glob,json,os
rows=[]
for fn in glob.glob(os.path.expanduser('~/.pi/agent/state/agent-handoff/audit.log*')):
  for line in open(fn,errors='ignore'):
    try:d=json.loads(line)
    except:continue
    if d.get('event')=='dispatch': rows.append(d)
kb=[d.get('kickoffBytes',0) for d in rows if d.get('kickoffMode')=='pointer']
print(len(rows), len(kb), sum(kb)/max(1,len(kb)))
PY
```

## 4. 整改优先级建议（后续批次落地）

1. **P0 默认反转**：`initialKeepAlive` 默认 `false`；`loopEnabled` 默认 `false`（显式 `PI_AUTO_LOOP=on` 或随显式 keepAlive 开）；`nightMinute` 无 env 时返回 null（默认不武装）。更新 `pi-auto/test/pi-auto.test.mjs:66-70` 等默认断言与 README 默认列。
2. **P1 补总开关**：
   - `pi-mailbox`：`PI_MAILBOX_INJECT=off` 时 `drain()` 直接返回 0（保留文件与 `.rejected`/日志语义），默认 on。
   - `pi-auto-bg` / `pi-auto-timer`：统一 `PI_AUTO_INJECT=off`（或在 core 提供 `injectionEnabled()` 判据）⇒ 唤醒只审计不发送；显式等待件语义不变（默认 on）。
   - `pi-auto` boot brief：`PI_AUTO_BOOT_BRIEF=off` 显式关闭（默认仅在 `PI_HUB_BOOT=1` 时开）。
3. **P1 默认最小化自证**：把「默认 env {} 下各注入开关的取值」做成表驱动单测（loop=false, keepAlive=false, night=off, peerNotice=false, idle=0, kickoffMode=pointer, mailbox/timer/bg explicit-only），阴性控制：把任一默认改回 true 必红。
4. **不做**：不把 write-guard/project-rules 的反应式消息当预注入；不给显式 action（auto_switch on、auto_timer set、auto_bg run、/undo、/reload-later、session_handoff）加额外确认，避免把显式需求变成打扰。

## 5. 交接负向干扰实证接入（mailbox 投递，2026-12-19）

用户经 `pi-mailbox` 转来 y700-elden 交接链 `a8ef49df → 4894d923 → ab40b0b4` 的实证报告：`.pi/plans/handoff-interference-20261219/REPORT.md`（120 行，6 条负向干扰，全部带 file:line 与复算命令）。它不属于新注入通道，但直接证明当前默认策略（keepAlive+loop+35% 交接线）会在错误时机注入/换会话；纳入本轮最小侵入审计：

| 编号 | 干扰（原报告） | 关键锚点 | 与本轮主题的关系 / 整改归属 |
|---|---|---|---|
| N1 | 人工门对话被打断：旧会话 05:57:46 请用户物理恢复，19 秒后自动交接，05:59:40 用户答复落到新会话 | 原报告 §1、N1（两次 dispatch `audit.log`；brief 8,821→13,332 B；触发链 `handoff-policy.ts:9-24` + `settle.ts:156-202` + `events.ts:35`） | **P0 同源**：keepAlive/loop 默认开 + 交接线在「等用户回复」时自动触发；P0 默认反转 + 交接前「末轮在等人工动作」抑制 |
| N2 | 过期 next marker 被重复注入且与 brief/taskboard 自相矛盾（K0/K1 已完成仍报 dangling） | `pi-agent-handoff/src/brief-compose.ts:93,116,138`；`state/auto/next/bfe91ed6.json` | 注入内容索引/去重问题：next marker 同链消解、全文只出现一次、dispatch 成功后清/标已消费（C 报告 §4 P1） |
| N3 | acceptance 假阴性：正文已有验收仍追加「未显式给出 acceptance」 | `brief-compose.ts:128-129`；`provider.ts:242` | 注入噪声/误导：识别正文验收或改写文案（C §4 P1） |
| N4 | 手写 brief 路径 `human` 丢失、不进 closing/审计，但 pointer 文案要求读「卡人的项」 | `provider.ts:242`；`brief-compose.ts:99-101`；`brief.ts:62` | 结构化字段缺失导致误导性注入；`human` 并入 closing + 审计 `humanProvided` |
| N5 | 脏工作区跨批次重复噪声；brief 8,821→13,332 B（+51%），尾部逐字重复 | `brief-compose.ts:83-87,131-138` | 索引/懒加载：只列增量或标历史遗留，截断报「另有 N 项」；>8 KiB WARN 建议「报告文件+指针」 |
| N6 | pointer 文案「先规划…规划完、动手前读一遍」自相矛盾 | `brief.ts:60-62` | 文案修正：先读文件再规划；「卡人的项」措辞覆盖手写 brief |

**结论**：N1 是默认干扰（P0 同源，靠 §4 第 1 条最终反转默认值 + 交接抑制）；N2/N3/N4/N5 是 handoff 注入内容的质量问题（去重/索引/结构化字段），与 §4 补齐 handoff 整改项合并执行；N6 仅文案（P3）。原报告保留在 `.pi/plans/handoff-interference-20261219/REPORT.md`，本报告不复制其全文。
> 编号说明：N1–N6 沿用原报告 TL;DR 编号（其 §2 小节另有侧重命名）；保留原文锚点便于回查。
