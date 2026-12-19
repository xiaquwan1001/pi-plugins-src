# pi-agent-handoff 负向干扰实证报告（y700-elden Denial PR 交接链，2026-12-19）

> 来源：`/home/xuqianhui/y700-elden` 会话链 `a8ef49df → 4894d923 → ab40b0b4`（插件版本 `pi-agent-handoff 0.13.12`，CHANGELOG 顶部）。
> 性质：按用户要求收集「这次交接插件的负向干扰」，只读取证 + 建议；未改插件产品代码。
> 归因边界：部分触发源是 `pi-auto` 的交接线提醒/next marker（不是 handoff 插件本体），文中逐条标注；凡是 handoff 插件生成/投递的内容都给出 `file:line` 与实测时间。

## 0. TL;DR（本轮实证 6 条）

1. **交接打断人工门对话**：旧会话 05:57:46 刚请用户「长按电源 10 秒物理恢复」，同一秒 pi-auto 到线提醒触发；05:58:05 brief 落盘并换会话；05:59:40 用户回复「我刚刚重启到bl」落到**新会话**——用户答的是旧会话的问题，新会话只能从 brief 倒推上下文。
2. **过期 next marker 被自动注入且与 brief 自相矛盾**：`state/auto/next/bfe91ed6.json`（04:55Z 创建，内容 K0/K1）被连续两份 brief 自动附上「next marker 仍挂着…（watcher 可能再开一个会话）」；但 05:58 的 brief 正文已写 K0/K1 完成（25 commits、产物已出）。同一段里 taskboard 快照又写 `total=1 done=1 ready=0`。
3. **acceptance 假阴性**：手写 brief 正文已有「验收（本批）：…」，插件仍追加「- 未显式给出 acceptance（新会话不得在无验收判据下宣布完成…）」，因为 `closingSection()` 只看 `input.acceptance` 参数、不识别正文验收段（`src/brief-compose.ts:128-129`）。
4. **`human` 字段在手写 brief 路径丢失**：`session_handoff({brief, goal})` 传入/埋在手写 brief 里的卡人项，插件不会生成结构化「卡人的项」段（`closingSection` 只接 `acceptance`，见 `src/provider.ts:242` / `src/brief-compose.ts:99-101`），也不进审计行；但 kickoff 指针文案仍要求「文件里『卡人的项』不要重试」（`src/brief.ts:62`）——这份 brief 里根本没有该小节。
5. **brief 连续膨胀 + 自动尾部重复噪声**：05:25 brief `736bb01d…` 8,821 B → 05:58 brief `f2af660c…` 13,332 B（+51%）；自动尾部把「完整 next marker 正文 + 同样 7 项脏工作区清单」又抄一遍（连续两份 brief 的尾部逐字相同），且脏文件是跨批次历史遗留（本轮未产生），新会话无法区分责任。
6. **pointer 模式的"先规划再读"自相矛盾**（轻微）：`src/brief.ts:60-61` 写「先按你自己的判断规划…规划完、动手前读一遍该文件——它是唯一的交接记录」。唯一记录没读之前无法做有意义的规划；实际执行时被读文件动作绕过。

## 1. 时间线（可复算证据）

```bash
# 两次交接审计行
python3 - <<'PY'
import json
for l in open('/home/xuqianhui/.pi/agent/state/agent-handoff/audit.log'):
    r=json.loads(l)
    if r.get('ts','').startswith('2026-12-19T05:25') or r.get('ts','').startswith('2026-12-19T05:58'):
        print(r)
PY
```

| 时刻 (UTC) | 事件 | 证据 |
|---|---|---|
| 04:55:30 | 旧 next marker 落盘（session `a8ef49df`，cwd y700-elden） | `/home/xuqianhui/.pi/agent/state/auto/next/bfe91ed6.json` |
| 05:25:50 | handoff #1 dispatch（`a8ef49df`→`4894d923`），brief 8,821 B | `audit.log`；brief `736bb01d9c03-a8ef49df.md` |
| 05:57:46 | 旧会话 assistant 发出「长按电源 10 秒强制关机…物理恢复」；**同一秒** pi:auto 交接线提醒（42.1% ≥ 35%）到达 | 旧会话 jsonl `…05-25-20-093Z_4894d923…jsonl` |
| 05:58:05 / 05:58:36 | `session_handoff({brief, goal})` 落盘（13,332 B）并 dispatch 到新会话 `ab40b0b4`，kickoff 933 B pointer | `audit.log`；brief `f2af660c59cd-4894d923.md` |
| 05:59:40 | 用户回复「我刚刚重启到bl」出现在**新会话** | 新会话 jsonl `…05-58-05-892Z_ab40b0b4…jsonl` 第 4 条 |

用户目标问题在旧会话、用户答复在新会话：交接切断了「等人工动作」这一刻的对话连续性。

## 2. 逐项负向干扰（按影响排序）

### N1 人工门/对话中断（交接触发点与 handoff 插件交互）

- 现象：旧会话在 05:57:46 停在「请用户物理恢复设备」；19 秒后交接发生（新会话第一句是 kickoff），用户 05:59:40 的答复落到新会话。
- 影响：新会话不知道用户刚答复了旧问题，又从 `scripts/device-ctl who` 重新探测设备；用户需要重复「我重启了」。后续为定位设备状态多花了数轮工具调用。
- 归因：到线提醒由 `pi-auto`（35% 阈值）发出；`pi-agent-handoff` 负责换会话。可改进面：handoff 侧在「本 run 最后一条 assistant 消息是向用户提问/等物理动作」时不做自动交接（或至少在 kickoff 里显式标注「上一会话正在等用户对 X 的回复」）；`short` 方案：把 `human` 作为结构化字段强制/自动附到 brief（见 N4）。
- 证据：旧会话 jsonl 05:57:46 assistant 文本；新会话 jsonl 05:58:06 kickoff、05:59:40 user「我刚刚重启到bl」。

### N2 过期 next marker：自动注入、重复正文、与 brief/taskboard 自相矛盾

- 现象：连续两份 brief 尾部都出现完全相同的：
  - `- pi-auto next marker：按 reports/denial-pr-prep-20261219.md 开始 K0（…）+ K1（…） | todo: …`
  - `- next marker 仍挂着：按 reports/denial-pr-prep-20261219.md 开始 K0…K1（watcher 可能再开一个会话；确认它不是重复接手）`
- 但 `f2af660c…` brief 正文 §1/§6 已写 K0/K1 完成（25 commits @ `232ef1ad5`、Step2 离线产物、PR 草稿/receipt 已出）；`taskboard brief` 行又是 `total=1 done=1 ready=0`。
- 影响：新会话必须花注意力裁决「K0/K1 是不是已经做了？」以及「会不会被 watcher 再开一个重复会话」；这也是交接报告被质疑「不足」的一部分来源（过期指令和已完成状态混在同一份文件）。
- 代码锚点：`src/brief-compose.ts:93`（`unclosedItems` 只要 `tb.nextMarker?.next` 就报 dangling）、`:116`（把 marker 的 next+todo 全文塞进任务板快照）、`:138`（未收尾项再次全文重复 + watcher 警告）。
- 建议（plugin 侧或 pi-auto 侧任一即可）：
  1. `closingSection` 对 next marker 做「同链消解」：若 `nextMarker.at` 早于本链上一次 handoff 时间或 `nextMarker.sessionId` 在本链（parentSession 链）上，则不注入为待办，最多注一句「历史 marker（已过期，需核实）」；
  2. 不要注入 marker 的 `todo` 全文两次——任务板快照一处足够，未收尾项只留标题/id/sha 指针；
  3. `pi-auto` 在 handoff dispatch 成功后清/标记该 cwd 的 next marker 为已消费。

### N3 acceptance 假阴性（`closingSection` 不识别手写 brief 的验收段）

- 现象：`f2af660c…` brief 第 95 行（正文末）已有「验收（本批）：设备恢复后完成 Step2 起机取证（或明确记录新内核挂死根因与修复后再试）；不误写 boot_b 回滚；PR 未投递前不要 push/外发；所有新读数写回…」；自动尾部仍是：
  `- 未显式给出 acceptance（新会话不得在无验收判据下宣布完成；或在 taskboard 用 --acceptance 补齐）`。
- 代码锚点：`src/brief-compose.ts:128-129` 只判 `if (!acc)`，`acc` 来自 `input.acceptance`（`provider.ts:242`），与 brief 正文无关。
- 影响：新会话看到「缺验收」的红字，同时又看到正文验收；要么误信红字重造验收，要么忽略整段自动尾部（后者会把 N2 的噪声也一起忽略）。
- 建议：正文里匹配验收小节/关键词（如 `验收`、`acceptance`、`必须` 不可靠，建议明确 `## 验收` 或 `验收（` 前缀）时视为已给；或至少把文案改成「未通过 acceptance 参数给出（正文若已写可忽略）」。
- 同时：`human` 参数在 `written` brief 路径根本没有拼进 `closingSection`（`provider.ts:242` 只传 `input.acceptance`）——如果调用方传了 `human` 但用 `brief`，信息会丢；`audit-log` 行也没有 `human` 字段可追溯。

### N4 脏工作区跨批次噪声（自动采集无「本会话增量」口径）

- 现象：两份 brief 尾部列出的 7 项完全相同（`M INDEX.md`、`M reports/README.md`、`M versions/out-artifacts.tsv`、4 个未跟踪 `reports/*.md` + `dedup-denial-osk.json`），其中多项在 05:25 交接前就已存在。
- 代码锚点：`src/brief-compose.ts:83-87`（`unclosedItems`）、`:131-135`（`closingSection`）都是直接贴 `git status --short` 前 10 行。
- 影响：每轮交接把历史脏树当「本轮未收尾」重复报警；新会话真要判断「谁改的、要不要提交」只能翻前序会话。且列表截断到 10 行，超出会静默丢（这里是 7 项刚好全列）。
- 建议：与上一份 brief（或 handoff 时刻的基线）对比只列新增/变化的文件；至少标注「继承自上次交接，未在本批改动」。

### N5 brief 体量/重复与 pointer 设计意图相悖

- 现象：`736bb01d…` 8,821 B → `f2af660c…` 13,332 B（`stat -c%s`）；其中 §1–§6 大段与磁盘报告 `reports/denial-k1-port-20261219.md` §6 重复；尾部又加 ~1.5 KB 自动段。kickoff 虽是 933 B 指针（`audit.log.kickoffBytes=933`，正面），但新会话第一步仍要读 13.3 KB 交接记录（≈3–4k tokens）。
- 影响：pointer 模式的「让新会话先规划、不被 wall of text 牵着走」被 brief 本身抵消；同时过期/矛盾信息（N2/N3）藏在长文里更容易被当权威。
- 建议：`session_handoff` 在 `briefBytes > 某阈值（如 8 KiB）` 时返回轻量 WARN 提示改成「报告文件 + 指针」或自动截断重复的 report 段落；`unclosedItems` 列表建议上限调小并给计数。

### N6 pointer kickoff 的时序措辞矛盾（轻微）

- 文案：`src/brief.ts:60-61`「先按你自己的判断规划…再决定做哪一条；规划完、动手前读一遍该文件——它是唯一的交接记录」。
- 实际：规划需要先读唯一记录；新会话第一动作必然是读文件，然后才可能规划。建议改成「先读该文件，再按自己的判断规划」。
- 另：`src/brief.ts:62`「文件里『卡人的项』不要重试」默认指向 `renewBrief` 生成的 `## 卡人的项（不要再试，等用户）` 小节（`src/brief-compose.ts:176`），手写 brief 路径没有该小节（见 N3 末）。

## 3. 不算 handoff 插件责任、但同链放大的因素（供 plugin 侧参照）

- pi-auto 交接线在 42.1% ≥ 35% 触发（旧会话 jsonl 05:57:46 的 `【pi:auto:handoff】交接线` 行）——阈值偏低 + 在「等用户物理操作」期间不抑制，是 N1 的直接触发源。
- `agent-handoff` 工具提示词 1719 字符常驻系统提示（已在 `…/intrusion-audit-20261219/evidence/intrusion-audit.md` P0 记录），与本报告 N5 属同一「注入面/体量」主题。

## 4. 复算命令清单

```bash
stat -c '%s %n' /home/xuqianhui/.pi/agent/state/agent-handoff/briefs/736bb01d9c03-a8ef49df.md \
  /home/xuqianhui/.pi/agent/state/agent-handoff/briefs/f2af660c59cd-4894d923.md
cat /home/xuqianhui/.pi/agent/state/auto/next/bfe91ed6.json
tail -25 /home/xuqianhui/.pi/agent/state/agent-handoff/briefs/f2af660c59cd-4894d923.md
grep -n '未显式给出 acceptance\|nextMarker\|next marker' ~/pi-plugins/pi-agent-handoff/src/brief-compose.ts
sed -n '230,246p' ~/pi-plugins/pi-agent-handoff/src/provider.ts   # withClosing 只传 acceptance，无 human
sed -n '54,64p' ~/pi-plugins/pi-agent-handoff/src/brief.ts
# 时间线
grep -n '交接线\|物理恢复' /home/xuqianhui/y700-elden/.pi/sessions/2026-12-19T05-25-20-093Z_4894d923-5e38-4e05-962f-85d4af3f7c05.jsonl | tail -5
```

## 5. 建议修复优先级（plugin 侧）

| 优先级 | 项 | 落点 |
|---|---|---|
| P1 | 手写 brief 路径：`human` 自动并入 closing section（有则生成「## 卡人的项」）+ 审计记录 `humanProvided` | `provider.ts:242`、`brief-compose.ts:99`、`audit-log.ts` |
| P1 | acceptance 识别正文（或区分「参数未给」vs「正文已写」），消灭 N3 假阴性 | `brief-compose.ts:98-129`、`provider.ts:242` |
| P1 | 过期 next marker：同链/早于上次 handoff 的不注入为待办；同一 marker 正文只出现一次；与 taskboard 快照矛盾时以 taskboard 实时状态为准 | `brief-compose.ts:91-138` |
| P2 | 脏工作区仅列相对上次交接的增量（或在文案标「历史遗留」）；截断处给「另有 N 项」 | `brief-compose.ts:83-87,131-137` |
| P2 | brief 体量提示（>8 KiB WARN + 建议「报告文件 + 指针」），避免 pointer 被大 brief 抵消 | `provider.ts:238-243` 或 `brief.ts` |
| P3 | pointer 文案顺序改「先读该文件，再规划」；「卡人的项」措辞覆盖手写 brief | `brief.ts:60-62` |

---
*报告文件位置：`/home/xuqianhui/pi-plugins/.pi/plans/handoff-interference-20261219/REPORT.md`*
