# C｜索引 + 懒加载审计与整改设计

**审计时间**：2026-12-19｜**BASE**：`05dcdf7`｜**方式**：只读源码 + 本机 handoff 审计日志快照（159 条 dispatch）

**结论一句话**：**必须注入时的「索引+懒加载」机制已经有了正确骨架**——handoff 默认 `kickoffMode:"pointer"`（常驻只给 brief 文件路径，不内联正文）、taskboard/reload_runtime 走 `exposure:"deferred"`、boot brief 的 pointers 只发路径+行数、auto 运行时消息有字符预算（≤110~220 字符）。**主要缺口有三处**：① 工具常驻层仍在全文预注入操作手册（session_handoff 1722 字符 prompt 字段等，见 A 报告）；② boot brief 的 `INBOX.md` 仍整段内联且无字节上限；③ handoff 指针本身平均 876 字节（固定文案约 305 字符，另加路径/notifyTag/goal），且 archive 写失败 / 非本机 hub 会退回全文注入。

---

## 1. 判据：什么叫「索引 + 懒加载为主」

1. 默认注入的正文只包含：**索引**（文件路径 / 标识符 / 工具名 / 行数或大小）+ **一个下一步**（先读哪个文件、调哪个工具）；
2. 完整内容留在磁盘或按需工具面（`read`/`tool_search`/`web_fetch`/`auto_timer list` 等），**不随首条消息或每轮预注入**；
3. 全文只在两种情况下出现：**用户/agent 显式要求**，或**索引不可用时的兜底**（并且兜底要有审计，不能静默变成常态）；
4. 指针本身有字符预算，不把使用说明抄进每条指针。

## 2. 现状盘点（逐项判级）

| 项 | 位置（file:line） | 注入形态 | 是否索引+懒加载 | 数字/证据 |
|---|---|---|---|---|
| handoff kickoff（默认 pointer） | `pi-agent-handoff/src/config.ts:54`（默认值）；`pi-agent-handoff/src/brief.ts:54-68`（`pointerBody`/`buildPointerKickoff`）；`pi-agent-handoff/src/provider.ts:351-365`（`pointerUsable` 判定） | 新会话首条 `injectUserMessage`：路径 + 约 10 行说明 + `POINTER_HINT`；完整 brief 落盘 `saveBrief` | ✅ 正向；⚠️ 指针过长（avg 876 B）、有全文兜底 | 159 条 dispatch 中 63 条 pointer：kickoff 平均 **876.3 B**（min 736 / max 1038），brief 平均 **6574.3 B**，平均占比 **14.95%**（min 7.2% / max 29.7%）；最近 4 条：8799→875（9.9%）、10277→896（8.7%）、8293→1015（12.2%）、12887→933（7.2%） |
| handoff 全文兜底 | `pi-agent-handoff/src/brief.ts:77-87`；`pi-agent-handoff/src/provider.ts:351` | archive 写失败或 hub 非本机时 `mode:"full"` 把 brief 原文当 kickoff | ⚠️ 兜底合理但缺显式审计/开关；非本机 hub 场景不可避免（路径跨机无效） | `kickoffFor` 第 83 行要求 `mode==="pointer" && briefFile`；否则 `buildKickoff` 全文 |
| boot brief pointers | `pi-auto/src/policy/boot-brief.ts:78-95`（`assembleBootBrief` 只输出 `--- path（前 N 行）--- 先读 path 前 N 行`）；`pi-auto/src/units/boot/index.ts:91-97,173-179` | 开机首条消息：指针行不内联正文 | ✅ 指针正向 | `BOOT_POINTER_DEFAULT_LINES=20`、`BOOT_POINTER_MAX_LINES=200`（`boot-brief.ts:17,19`）；审计记 `pointers` 路径列表 |
| auto_bg 完成/超时/丢失唤醒 | `pi-auto-bg/src/index.ts:168,205,230`（各读 `slice(-800)` 日志尾）→ 拼进 wake 文本 `:189,213,238`；懒加载出口 `action:"tail"` 在 `:331-342`（`slice(-4000)` 在 `:335`） | wake user message 内联最多 800 字符日志尾 | ❌ 违反索引+懒加载：唤醒只该给 `job.log` 路径 + rc；尾部按需 `auto_bg tail` | 3 处 `slice(-800)`；`auto_bg` 工具自身是 deferred 但 wake 全文是常驻注入 |
| boot brief INBOX 正文 | `pi-auto/src/policy/boot-brief.ts:85`；`pi-auto/src/units/boot/index.ts:148-156` | 把 `.pi/boot/INBOX.md` **全文**拼进首条消息 | ❌ 违反索引+懒加载原则（无字节上限） | 只有 24h 年龄闸（`BOOT_INBOX_STALE_MS=24h`，`boot/index.ts:42`），没有大小闸；大 INBOX 会整份进上下文 |
| taskboard 工具 schema | `pi-taskboard/extensions/pi-taskboard.ts:46-52`（`exposure:"deferred"`）、`:391-397`（`session_start` 只激活 `tool_search`） | 仅注册索引；命中 `tool_search` 后才展开 schema | ✅ 正面样本 | 常驻 description 418 / 参数串 1913 不计入常驻（deferred），但 session_start 无开关激活 `tool_search` |
| reload_runtime | `pi-reload-queue/extensions/pi-reload-queue.ts:144-148` | `exposure:"deferred"`，描述 243，参数 6 | ✅ 正面样本 | 只有被 tool_search 命中才加载 |
| 工具 promptGuidelines | 见 A 报告 §2：`pi-agent-handoff/.../tools.ts:42`、`pi-peer-agent/.../pi-peer-agent.ts:162`、`web-search/src/index.ts:78`、`pi-auto/.../switch.ts:77` 等 | 把完整操作流程写进每次系统提示 | ❌ 违规（全文预注入，应改成「一行索引 + 技能/README 指针」） | 9 个常驻工具共 7011 字符；guidelines 3496 字符；handoff 单工具 2410（见 A 报告） |
| auto 运行时消息 | `pi-auto/src/policy/loop.ts:12-17`（101 字符）、`pi-auto/src/policy/handoff-policy.ts:62-80`、`pi-auto/src/policy/reminder.ts:131` 等；预算门 `pi-auto/test/inject-budget.test.mjs:20-52` | 每条消息只有「标签+事实+一个下一步」，≤80~220 字符；常驻规矩归 AGENTS.md/技能 | ✅ 正向样本 | `inject-budget` 已锁 idle≤80、nudge≤95、handoff≤160、loop≤110 等；动态大字段不入固定预算 |
| handoff brief 归档 | `pi-agent-handoff/src/brief.ts:109-133`（内容寻址 `sha256` 前 12 位 + sessionId 前 8 位） | 正文落盘 `<state>/agent-handoff/briefs/<sha12>-<sid8>.md`，指针引用路径 | ✅ 索引+懒加载核心实现 | 最近 4 次 briefBytes 8.3–12.9 KiB 全在盘上，指针 0.9–1.0 KiB |
| mailbox / peer notice | `pi-mailbox/index.ts:159-160`；`pi-peer-agent/src/peer-notice.mjs:252-260` | mailbox 全文投递（显式消息）；peer notice 只有加入时间+pid | mailbox 属于显式消息不算违规；peer notice ✅ 极简 | peer notice 无 brief/正文，仅事实行 |
| write-guard / project-rules 文案 | `pi-file-write-guard/extensions/write-guard.ts:130-134,363-374`；`pi-project-rules/src/gate.mjs:241-351` | 反应式提示（1 行 warn 或 block 理由） | ✅ 反应式、短文本 | 不是预注入/不是全文手册 |

## 3. 指针化实测收益（handoff 审计日志，可复算）

命令与快照（2026-12-19 15:40 CST，`~/.pi/agent/state/agent-handoff/audit.log*`）：

```bash
python3 - <<'PY'
import glob,json,os
rows=[]
for fn in glob.glob(os.path.expanduser('~/.pi/agent/state/agent-handoff/audit.log*')):
  for line in open(fn,errors='ignore'):
    try:d=json.loads(line)
    except:continue
    if d.get('event')=='dispatch': rows.append(d)
ptr=[d for d in rows if d.get('kickoffMode')=='pointer']
kb=[d['kickoffBytes'] for d in ptr if d.get('kickoffBytes')]
bb=[d['briefBytes'] for d in ptr if d.get('briefBytes')]
print('dispatch', len(rows), 'pointer', len(ptr))
print('kickoff avg/min/max', round(sum(kb)/len(kb),1), min(kb), max(kb))
print('brief avg', round(sum(bb)/len(bb),1))
print('ratio avg/min/max', round(sum(k/v for k,v in zip(kb,bb))/len(kb),4), round(min(k/v for k,v in zip(kb,bb)),4), round(max(k/v for k,v in zip(kb,bb)),4))
PY
```

- 结果：**dispatch 159 条，pointer 63 条**；pointer 的 kickoff 平均 **876.3 B** / min 736 / max 1038；brief 平均 **6574.3 B**；占比平均 **14.95%**（min 7.2% / max 29.7%）。
- 解读：指针化把首条消息从平均 6.6 KB 降到 0.88 KB（**约 −87%**），brief 全文仍在磁盘可按需读取；这是「索引+懒加载」的有效实证。
- 残留：指针自身 876 B 仍包含固定说明（`pointerBody` 第 54-63 行 + `POINTER_HINT` 第 44-45 行）；复核实测含典型路径的整段指针正文+尾巴 = **302 字符 / 694 B**（带 size 313/711；去路径后 222/614），另加 notifyTag 与 goal 标题。按预算可压到 ≤400 B（只留路径 + 一句「先读该文件，再规划」+ 跨会话等待件一句事实），不影响懒加载语义。

## 4. 缺口与整改路线（按优先级）

### P0：把「全文预注入操作手册」改成索引

- 对象：A 报告中的 `session_handoff`（1576 字符 guidelines）、`spawn_peer_session`（744）、web-search（519 + 三 snippet）、auto 三工具（614 guidelines 重复）。
- 目标形态：工具 `description` 只写「一句话能力 + 参数」；`promptSnippet` ≤60–100 字符；`promptGuidelines` ≤1 条 ≤120 字符且只放**索引指针**（如「先看技能 `agent-handoff` / README；交接触发条件见 AGENTS.md」）；详细说明继续留在技能/README（已有）——即把常驻全文变成「技能索引 + 懒加载读取」。
- 验收：A 报告 §4 的预算门；阴控：恢复旧 guidelines 必红。

### P1：boot INBOX 改为索引/上限

- 位置：`pi-auto/src/policy/boot-brief.ts:83-86`、`pi-auto/src/units/boot/index.ts:148-156`。
- 最小方案二选一：
  1. **字节上限**：`BOOT_INBOX_MAX_BYTES`（如 4096）——超限只投「INBOX 已归档：<path>（N 字节）；先读该文件」指针（认领 rename 后路径为 `consumedPath`，仍可懒加载读取）；或
  2. **始终索引**：INBOX 认领 rename 后只注入归档路径 + 首行标题，全文靠 `read` 懒加载。
- 验收：单测覆盖「短 INBOX 全文 / 长 INBOX 只给指针」两态；审计 `boot-brief` 记 `inboxBytes` 与 `inboxMode:"inline"|"pointer"`。

### P1：handoff 指针瘦身 + 全文兜底显式化

- 位置：`pi-agent-handoff/src/brief.ts:36-68`、`pi-agent-handoff/src/provider.ts:351-365`。
- 动作：`pointerBody` + `POINTER_HINT` 固定文案预算 ≤400 字符（现在是 ~876 B 总量，含 goal 动态位）；把 `full` 兜底发生率写进审计（已有 `kickoffMode`）并在 README 标注「仅 archive 失败/跨机 hub」；`PI_AGENT_HANDOFF_KICKOFF_MODE` 之外不再默认 full。
- 验收：`test/kickoff-pointer.test.mjs:135` 已有 `kickoffBytes*2 < briefBytes`，可加严为 `kickoffBytes ≤ 500` 固定部分（不含 goal）的预算门。

### P1：auto_bg 唤醒改索引（800 字符日志尾外泄）

- 位置：`pi-auto-bg/src/index.ts:168,205,230`（`slice(-800)`）与 `:189,213,238`（拼进 wake 文本）。
- 动作：唤醒正文只保留 `job.log` 路径 + rc + 一句下一步（≤120 字符）；日志尾让 agent 需要时调 `auto_bg({action:"tail", id})`（已有，`:331-342` 读 4000 字符）。
- 验收：`inject-budget` 增加 bg wake 文案预算；阴控：恢复 `slice(-800)` 必红。

### P1：handoff 负向干扰实证接入（来自 `.pi/plans/handoff-interference-20261219/REPORT.md`）

用户 2026-12-19 经 mailbox 投递 y700-elden 交接链（`a8ef49df→4894d923→ab40b0b4`）的六条负向干扰，和本轮主题直接同源，纳入整改清单（原报告路径保留，不复制全文）：

| 编号 | 干扰现象 | 原报告锚点 | 最小侵入整改建议 |
|---|---|---|---|
| N1 | 人工门对话被交接打断：旧会话刚请用户物理恢复，19 秒后自动换会话，用户答复落到新会话 | 旧/新会话 jsonl 时间线（原报告 §1、N1）；触发链 `pi-auto/src/policy/handoff-policy.ts:9-24` + `pi-auto/src/units/session/settle.ts:156-202` + `pi-agent-handoff/extensions/parts/events.ts:35` / `commands.ts:162` | handoff 自动交接前检查「本 run 末条 assistant 是否在等用户/物理动作」；kickoff 显式标注「上一会话在等 X 的回复」；`human` 结构化落 brief |
| N2 | 过期 next marker 被重复注入且与 brief/taskboard 自相矛盾（K0/K1 已完成仍报 dangling） | `brief-compose.ts:93,116,138`；`state/auto/next/bfe91ed6.json` | 同链/早于上次 handoff 的 next marker 不注入为待办；marker 正文只出现一次；handoff dispatch 成功后清理/标记已消费 |
| N3 | acceptance 假阴性：正文已有「验收（本批）」仍追加「未显式给出 acceptance」 | `brief-compose.ts:128-129`；`provider.ts:242` | `closingSection` 识别正文验收小节，或文案改为「未通过 acceptance 参数给出（正文若已写可忽略）」 |
| N4 | 手写 brief 路径 `human` 字段丢失、不进 closing/审计，但指针文案仍要求读「卡人的项」 | `provider.ts:242`；`brief-compose.ts:99-101`；`brief.ts:62` | `human` 并入 closing section（生成「## 卡人的项」）+ 审计记 `humanProvided`；手写 brief 缺该节时文案降级 |
| N5 | 脏工作区跨批次重复噪声；brief 膨胀 8,821→13,332 B (+51%)，自动尾部逐字重复 | `brief-compose.ts:83-87,131-138` | 只列相对上次交接的增量或标「历史遗留」，截断给「另有 N 项」；brief >8 KiB 返回 WARN 建议改「报告文件 + 指针」 |
| N6 | pointer 文案「先规划…规划完、动手前读一遍」自相矛盾 | `brief.ts:60-62` | 改为「先读该文件，再按自己判断规划」；「卡人的项」措辞覆盖手写 brief |

> 编号说明：N1–N6 沿用 `.pi/plans/handoff-interference-20261219/REPORT.md` 的 TL;DR 编号；该报告 §2 小节另有侧重命名，以 TL;DR 为准。

### P2：补齐「索引面」小口子

- `pi-taskboard/extensions/pi-taskboard.ts:391-397` 与 `pi-reload-queue/extensions/pi-reload-queue.ts:251`：`session_start` 都无条件激活 `tool_search`（仅索引工具）；建议统一 `PI_AUTO_ACTIVATE_TOOL_SEARCH=off` 开关，默认保持索引激活（不是全文）。
- `pi-auto` boot brief 的 `pointers` 已只发路径+行数，保留 `BOOT_POINTER_MAX_LINES=200` 上限；可加审计 `pointersBytes` 方便监测。
- 通知类（auto 运行时消息）继续守 `inject-budget.test.mjs`；建议把 **handler 文案消费者**（mailbox/peer notice/guard）也纳入同一字符预算表，防止以后加长。

## 5. 可机检门禁候选（给后续批次）

1. **常驻提示预算门**（P0）：扫描 `registerTool` 的 `description/promptSnippet/promptGuidelines`，按包/全局设上限（见 A 报告 §4）。当前值作为基线，先棘轮冻结再逐项收紧（与仓内 `proj-audit --check` 棘轮同思路）。
2. **索引优先门**（P1）：对 `kickoffMode` 默认值断言 = `pointer`（已存在配置常量，可静态 grep + 单测）；对 `exposure` 标记：非 deferred 工具的 schema 参数描述字符串总和不得超过 N（如 ≤1500），deferred 工具豁免。
3. **全文兜底审计门**（P1）：`kickoffFor` 返回 `mode:"full"` 时必须有 `reason` 且测试覆盖「archive 失败退回 full」与「本机 hub 用 pointer」；`boot-brief` 必测长 INBOX 走指针。
4. **阴性控制**：临时注入旧 `session_handoff` guidelines（1576 字符）⇒ 预算门必红；注入空 guideline ⇒ 必红（不是 SKIP/PASS）；把 taskboard 从 `deferred` 改成常驻全 schema ⇒ 索引面门必红。

## 6. 优先级汇总

| 判级 | 项 | 现状 | 目标 | 验收 |
|---|---|---|---|---|
| P0 | 工具常驻操作手册 → 索引 | 7011 字符，handoff 占 2410 | ≤2500 字符（handoff ≤600） | 预算门 + 旧文案阴性控制必红 |
| P1 | boot INBOX 全文内联 | 无字节上限 | 上限/始终指针 | 长短 INBOX 两态单测 |
| P1 | handoff 指针固定说明 | kickoff 均 876 B（固定文案 ≈305 字符 / 703 B） | 固定部分 ≤400 字符；full 兜底显式 | 预算门 + kickoff 单测 |
| P1 | auto_bg 唤醒内联 800 字符日志尾 | `pi-auto-bg/src/index.ts:168,205,230` | 只给日志路径 + rc；尾部按需 `auto_bg tail` | inject-budget 新条目 + 阴控恢复 slice(-800) 必红 |
| P1 | handoff 负向干扰 N1–N4 | `.pi/plans/handoff-interference-20261219/REPORT.md` | 人工门抑制 / next marker 同链消解 / acceptance 识别 / human 并入 | 原报告每项 file:line 与复算命令 |
| P2 | taskboard/reload-queue 激活开关 | 两处无条件 `setActiveTools` | 统一 `PI_AUTO_ACTIVATE_TOOL_SEARCH=off` | 用例锁定默认索引激活 |
