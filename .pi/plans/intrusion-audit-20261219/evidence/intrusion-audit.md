# 插件审计报告：最小侵入和干扰（intrusion-audit-20261219）

**时间**：2026-12-19｜**范围**：本仓 `pi-*` / `context-meter` / `web-search` 全部已装插件（`~/.pi/agent/settings.json` 的 17 个包）+ 其消息/提示注入面｜**性质**：只读审计，不改产品代码｜**复算脚本**：`.pi/plans/intrusion-audit-20261219/measure-prompt-surface.mjs`

**结论**（按用户四条口径判）：

1. **默认一直在踢 agent**：`pi-auto` 的 `keepAlive` 默认开（`pi-auto-core/src/state.mjs:65-70`），`PI_AUTO_LOOP` 默认开（`pi-auto/src/policy/loop.ts:18-22`）；任何新会话每次 completed settle 都会追加 `custom_message` + `continue: true`（`pi-auto/src/units/session/settle.ts:220-235`），无界续轮。这是本轮最重的 P0。
2. **消息注入不是都能开关**：`pi-mailbox` 每 4s 轮询收件箱并 `injectUserMessage`（`pi-mailbox/index.ts:93,212-221`），只有 `PI_MAILBOX_INSTANCE_GUARD` / `PI_MAILBOX_DIR` / `PI_MAILBOX_DELIVER` / `PI_MAILBOX_MAX_ATTACHMENT_BYTES` 等变量，**没有总开关**（无 `PI_MAILBOX_OFF`/`ENABLED`；`grep -n "env.PI_MAILBOX" pi-mailbox/index.ts pi-mailbox/src/*` 仅命中上述）。P0。
3. **handoff 的「提示词墙」仍在系统提示里**：kickoff 默认已改 `pointer`（`pi-agent-handoff/src/config.ts:54`，正面），但 `session_handoff` 工具注册仍带 `promptSnippet` 146 字 + `promptGuidelines` 1573 字（`extensions/parts/tools.ts:41-47`），合计 **1719 字符**常驻每条 system prompt；同包已带技能 `skills/agent-handoff/SKILL.md`（7356 B，pi 启动只注入 name/description，正文懒加载，见 Pi 文档 `/home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent/docs/skills.md:43`）——留索引就够。P0。
4. **默认干扰仍偏多**：即使 `loop` 关，`keepAlive` 默认开时夜间提醒默认 23:30 会 wake（`units/night.ts:22,34` + `policy/reminder.ts:140-141`）、交接线默认 35% 会 wake 一次（`policy/handoff-policy.ts:29-33`）、网关错误默认 3s 后轻推一次（`policy/error-class.ts:110-120`）。三者都有 env 开关，但默认值不是「最小化」。
5. **预注入提示词面**：7 个注册工具合计 **4240 字符** `promptSnippet`+`promptGuidelines` 常驻（复算脚本输出；handoff 1719、peer-agent 833、web-search 791、auto_switch 339、auto_bg 311、auto_timer 183、context-meter 64）。除 context-meter 外均无开关，且多数内容与已有 skill/README/`--help` 重复，应改成「一行 snippet + 文档/技能指针」。
6. **索引+懒加载**：已有三处好样本——handoff kickoff pointer、boot pointers（只给路径+行数）、taskboard pump 的 brief 文件指针；违规处是 `auto_bg` 唤醒内联日志尾 800 字符（3 处）、handoff 指针不可用时静默退回全文（≤32 KiB）、boot INBOX 全文无上限内联。

---

## 1. 消息/提示注入面逐项判定

| # | 包 / 通道 | 注入形式（位置） | 触发 | 开关 / 默认 | 判定 |
|---|---|---|---|---|---|
| 1 | `pi-auto` loop | `custom_message` + `continue:true`（`pi-auto/src/units/session/settle.ts:220-235`） | 每次 completed settle | `PI_AUTO_LOOP`；**默认 on**（`policy/loop.ts:18-22`）；`keepAlive` 默认 on（`pi-auto-core/src/state.mjs:65-70`，换会话重置也为默认 on `:89-92`） | **FAIL P0**：无界续轮、默认开 |
| 2 | `pi-auto` keepAlive | 启用上面 loop + 提醒类 wake | 会话 start | `PI_AUTO_DEFAULT_ON` / `auto_switch`；**默认 on**（`pi-auto/README.md:261,350`） | **FAIL P0**：新会话默认无人值守 |
| 3 | `pi-auto` 夜间提醒 | user message wake（`policy/reminder.ts:140-148`） | 23:30（`units/night.ts:22,34`），仅 keepAlive | `PI_AUTO_NIGHT_REMIND=off`；**默认 23:30 开** | **FAIL P1**：默认周期性踢 |
| 4 | `pi-auto` 交接线提醒 | wake steer（`settle.ts:148-215`） | 到 35%（默认 `handoff-policy.ts:29-33`）每条线一次 | `PI_AUTO_HANDOFF`；**默认 `remind`** | WARN P1：有界（每线一次+冷却），但默认非最小 |
| 5 | `pi-auto` 错误轻推 | wake steer（`settle.ts:250-280`、`units/session/idle.ts:27`） | gateway 类错误 3s 后，默认最多 1 次 | `PI_ERROR_NUDGE`；**默认 `auto`**（仅 keepAlive） | WARN P2：有界、仅错误，默认仍有注入 |
| 6 | `pi-auto` idle 轻推 | wake | 已废弃 | `PI_AUTO_IDLE_NUDGE`；**默认关**（`idle.ts:17-19`） | PASS |
| 7 | `pi-auto` 开机简报 | user message（`units/boot/index.ts:69-166`） | `PI_HUB_BOOT=1` + startup | 仅该位；默认不触发 | PASS（opt-in）；但 INBOX **无字节上限内联**（`policy/boot-brief.ts:80-83`），见 §3 |
| 8 | `pi-auto-timer` | wake user message（`src/index.ts:48-58`） | 用户显式 `auto_timer` 到点 | 显式调用才存在；`keepAlive off` 清场/不 arm（`receiving`） | PASS（显式动作） |
| 9 | `pi-auto-bg` | wake user message（`src/index.ts:185-240`） | 用户显式 `auto_bg` 结束/超时/丢失 | 同上 | **FAIL P1（索引/懒加载）**：3 处内联日志尾 800 字符（`:168,205,230`） |
| 10 | `pi-mailbox` | user message（`index.ts:156-166`） | 每 4s 轮询收件箱任何件（`index.ts:93,212-221`） | **无总开关**；只有目录/投递时机/实例守卫/附件上限 | **FAIL P0**：不可关、默认常开 |
| 11 | `pi-agent-handoff` kickoff | user message（`extensions/parts/commands.ts:162`） | 仅显式 handoff tool/命令 + swap | `kickoffMode` 配置；**默认 `pointer`**（`src/config.ts:54`） | PASS（默认已指针）；但见 #12/#13 |
| 12 | `pi-agent-handoff` 提示词 | system prompt（`extensions/parts/tools.ts:41-47`） | 工具激活即常驻 | 无 | **FAIL P0**：1719 字符常驻，技能已可懒加载 |
| 13 | `pi-agent-handoff` full fallback | user message 全文（`src/provider.ts:351-365`） | brief 写盘失败或 hub 非本机时自动 `full` | 无独立开关；不告知就退回全文 | **FAIL P1**：静默全文注入（上限 32 KiB，`src/brief.ts:29`） |
| 14 | `pi-agent-handoff` settle 派发 | 命令注入 `/handoff-new`（`extensions/parts/events.ts:35`） | 仅 pending（显式 handoff） | 显式动作触发 | PASS |
| 15 | `pi-peer-agent` 后来者通报 | `sendMessage` custom message（`src/peer-notice.mjs:122,252`） | 同 cwd 新 peer | `PI_SESSION_SPAWN_PEER_NOTICE`；**默认关**（`:69-77`） | PASS（好样本：默认关 + 负载只 2 个事实） |
| 16 | `pi-peer-agent` 提示词 | system prompt（`extensions/pi-peer-agent.ts:161-166`） | 工具激活即常驻 | 无 | **FAIL P1**：833 字符 |
| 17 | `pi-reload-queue` 命令注入 | `/reload-later`（`extensions/pi-reload-queue.ts:200,214`） | 用户显式请求后 settle | 显式动作 | PASS |
| 18 | `pi-reload-queue` 工具面 | `setActiveTools` 加 `tool_search`（`extensions/pi-reload-queue.ts:238-252`） | 每次 session_start | 无 | **FAIL P2**：无条件改 active 工具面 |
| 19 | `pi-taskboard` 工具面 | `setActiveTools` 加 `tool_search`/`taskboard`（`extensions/pi-taskboard.ts:387-394`） | 每次 session_start | 无 | **FAIL P2**：无条件改 active 工具面 |
| 20 | `pi-taskboard` pump | spawn/复用 kickoff 用 brief 文件指针（`src/pump.mjs:216-229`）；通知经 mailbox-send | 仅带 `notifySession/notifyLabel` 的任务 | 逐任务显式；入口受板/pump 配置 | PASS（指针样本）；通知注入继承 #10 的 mailbox 无总开关 |
| 21 | `pi-wechat-gateway` | 无直接 `pi.sendUserMessage/sendMessage`；入站落队列由 `wechat_pull` 拉 | — | — | PASS（无 ambient 注入） |
| 22 | `pi-file-write-guard` | tool_result 追加 `[write-guard warn: …]`（`extensions/write-guard.ts:131-134,368-376`） | 按门判定（逐动作，非常驻） | `codes.*`/`bashKinds` 可设 `off/warn/block/warn_after_block` + `PI_WRITE_GUARD_BASH`；默认 bash 五类 `warn_after_block`（`src/config.ts:70-86`） | PASS（可开关、逐动作）；默认警告档有噪音但归门禁产物 |
| 23 | `pi-project-rules` | 仅 tool_call block reason / UI notify | 逐动作 | 规则注册表配置 | PASS（无 ambient 注入） |
| 24 | `pi-session-integrity` | 仅 `ctx.ui.notify` | 事件 | `PI_SESSION_INTEGRITY_OFF` | PASS（不进模型上下文） |
| 25 | `context-meter` | 无消息注入（测试明确禁止 sendMessage）；snippet+guideline 共 64 字符 | 工具/底栏 | 工具可不用 | PASS（最小） |
| 26 | `web-search` | 无消息注入；3 工具 snippet+guideline 共 791 字符 | 工具激活即常驻 | 无 | WARN P2：提示词重复且可压缩 |
| 27 | `pi-undo` / `pi-hub-status` / `pi-session-registry` / `pi-source-gate` / `pi-hub-client` / `pi-plugin-kit` / `pi-session-inject` | 无 ambient 模型消息注入（undo 仅快捷键命令注入，显式） | — | — | PASS |

合计：**P0 4 项（表中 1/2/10/12）｜P1 5 项（3/9/13/16 + 提示词面汇总）｜P2 4 项（5/18/19/26 + boot INBOX）**。

## 2. 数字口径（可复算）

```bash
node .pi/plans/intrusion-audit-20261219/measure-prompt-surface.mjs
# pi-agent-handoff/extensions/parts/tools.ts:41 snippet=146 guidelines=1573
# pi-auto/src/units/session/switch.ts:76 snippet=73 guidelines=266
# pi-auto-bg/src/index.ts:283 snippet=52 guidelines=259
# pi-auto-timer/src/index.ts:217 snippet=65 guidelines=118
# pi-peer-agent/extensions/pi-peer-agent.ts:161 snippet=91 guidelines=742
# context-meter/extensions/pi-context-readout.ts:94 snippet=21 guidelines=43
# web-search/src/index.ts:77 snippet=105 guidelines=516
# web-search/src/index.ts:100 snippet=92 guidelines=0
# web-search/src/index.ts:117 snippet=78 guidelines=0
# TOTAL snippet=723 guidelines=3517 sum=4240
```

- `pi-agent-handoff` 技能体量：`wc -c pi-agent-handoff/skills/agent-handoff/SKILL.md` → 7356 B；按 Pi 文档 `docs/skills.md:43` 启动只进 name/description，正文懒加载。
- `pi-auto-bg` 内联日志尾：`grep -n 'slice(-800)' pi-auto-bg/src/index.ts` → 168/205/230 三处。
- mailbox 环境变量全集：`grep -rn 'PI_MAILBOX' pi-mailbox/index.ts pi-mailbox/src | grep -v test` → 无 `OFF/ENABLED` 总开关。

## 3. 修复建议（按优先级，留给后续落地批次）

1. **P0 `pi-auto` 默认值反转**：`PI_AUTO_LOOP` 未设 ⇒ **off**（`policy/loop.ts:19-22`）；`initialKeepAlive` 未设 ⇒ **false**（`state.mjs:66-70`），新会话不自动进入无人值守；`auto_switch on` / `/auto on` 保持显式开启。若要保留「auto 默认开」的旧环境，提供显式 `PI_AUTO_DEFAULT_ON=1`/`PI_AUTO_LOOP=on`，并在 README 环境表改默认值。
2. **P0 `pi-mailbox` 总开关**：在 `index.ts` 的 `session_start` 与 `drain()` 入口判 `PI_MAILBOX_OFF=1|on|true`（或 `PI_MAILBOX_ENABLED=0`），命中即不挂 timer、不注入；在 README 环境表登记，并补阴性用例（置位后 inbox 有件也不调用 `send`）。
3. **P0 handoff 提示词墙瘦身**：`pi-agent-handoff/extensions/parts/tools.ts:41-47` 只留一行 `promptSnippet`（≤80 字）+ 0~1 条短 guideline（指向 `agent-handoff` skill）；删除与 AGENTS 规则/技能正文重复的 1573 字。`pi-peer-agent`、`web-search`、`pi-auto` 三工具的 `promptGuidelines` 同样改「一行 snippet + 文档/skill 指针」，目标常驻 snippet+guidelines ≤ ~1200 字符（现 4240）。
4. **P1 handoff 不再静默全文降级**：`provider.ts:351-365` 仅在显式 `kickoffMode:"full"` 时注入全文；`pointer` 模式下 brief 写盘失败/非本机 hub 应失败或写盘重试/只给可由对方读取的指针，并在审计行记 `kickoffMode:"pointer-fallback"`；顺手修 `commands.ts:139` 的 `?? "full"` 误标签。
5. **P1 `pi-auto-bg` 改索引+懒加载**：`src/index.ts:168,205,230` 的唤醒只留 `日志路径 + rc + 一句下一步`（≤ ~120 字符），删 800 字符日志尾；需要尾部时调 `auto_bg({action:"tail", id})`（已有，`src/index.ts:317-334`）。
6. **P1 auto 提醒默认最小化**：夜间提醒 `DEFAULT_AT` 改为不排（仅 `PI_AUTO_NIGHT_REMIND=HH:MM` 显式开）；交接提醒/错误轻推保持 env 可关，默认建议 `off` 或仅在显式 `PI_AUTO_LOOP=on`/`keepAlive on` 时启用；所有 wake 仍走 `pi-auto-core` waker 合并+标签+预算测试。
7. **P2 boot INBOX 设上限或改指针**：`policy/boot-brief.ts:80-83` 对 INBOX 设字节上限（如 ≤2 KiB，超出落文件给路径），与 pointers 的「路径+行数」一致；启动语「直接按下面内容继续」改成「先读指针/再规划」。
8. **P2 setActiveTools 需开关**：`pi-taskboard/extensions/pi-taskboard.ts:387-394`、`pi-reload-queue/extensions/pi-reload-queue.ts:238-252` 改为显式 env/config 开关（默认不主动改 active tools；宿主有 `tool_search` 时优先靠用户/宿主激活）。
9. **P2 统一登记**：在 `docs/capabilities.md` 或新表登记每个注入通道的「开关 + 默认值 + 触发条件」，并把「新增 wake/提醒/自定义消息必须有开关且默认最小化」纳入 code review 清单。

## 4. 正面样本（保留）

- `pi-agent-handoff` kickoff 默认 `pointer`（`src/config.ts:54`）+ 内容寻址 brief 归档（`src/brief.ts:100-128`）。
- `pi-auto` boot pointers 只发「路径 + 前 N 行」（`policy/boot-brief.ts:88-89`），不内联正文。
- `pi-taskboard` pump kickoff 只发 `briefFile` 路径 + 领取指令（`src/pump.mjs:216-229`）。
- `pi-peer-agent` peer-notice 默认关、负载只有 `pid + joinedAt`（`src/peer-notice.mjs:69-77,122`）。
- `pi-auto` idle 轻推已默认关（`src/units/session/idle.ts:17-19`）；`context-meter` 有测试禁止 `sendMessage`（`context-meter/test/context-readout.test.mjs:42-43`）；`pi-session-inject` 收口单/双参数与命令注入形状，便于后续统一加开关/预算。
