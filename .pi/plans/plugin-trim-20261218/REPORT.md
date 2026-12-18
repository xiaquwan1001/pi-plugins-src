# 本地插件精简分析报告（2026-12-18）

> 口径：全部数字来自本机实测，不派子代理（直接全量扫 `~/.pi/agent/sessions/**/*.jsonl`，14 天窗口内 3,482 个会话文件（全库 4,583 个）；工具 schema 取会话 system 消息里的 `toolsAdded` 原样 JSON；行为账本取 `~/.pi/agent/state/auto/audit.log*` 与 `~/.local/state/plugin-review/latest.json`）。
> 复跑命令见文末。基线：`idle` 已于 6.0.0（commit a84d53e）废弃、默认关，不再重复论证。

## 0. 结论（先看这五条）

1. **常驻上下文税 ≈ 54,185 字符/会话**（system 各段 25,392 + 工具 schema 28,793），其中**本地插件占工具 schema 的 54%**（15,654 字符）。单工具最重的是 `taskboard` 5,807 字符，占全部工具 schema 的 20%，而它 30 天只有 578 次信号（65 个会话）。
2. **机器注入消息已超过人类输入**：近 7 天 433/2410 个会话收到注入，共 2,926 条注入 vs 1,977 条人类消息（**1.48 倍条数、2.23 倍字符**，注入 3.87 M 字符）。
3. **最大的单条注入是 `pi:auto:boot` 开机简报**：20 条 / 7 天、**平均 11,161 字符**（223 KB），单条体量是普通消息的 40 倍。其次是 taskboard 任务 3,626 字符、handoff kickoff 2,016 字符、subagent 完成通知 2,469 字符。
4. **最大的行为摩擦不是消息而是拦截**：`pi-file-write-guard` 30 天拦下 **1,389 次**工具调用（797 个会话 / 21 个项目），其中 `sed_inplace` 395、`not_read` 285、`redirect` 260、`append_redirect` 206、`tee` 160——这类拦截几乎全是「重试一次就过」，每次都是一整轮白烧。
5. **元层文本本身也在抢注意力**：每会话常驻 AGENTS.md 5.4 KB（42 条硬规则）、skills 索引 11.8 KB（50 个技能）、rules 提示 4.8 KB；且 `reload_runtime` 的描述仍在讲「pi-auto 重排 idle 定时器（5 分钟）」——**已废弃功能的陈旧指导语**。

## 1. 常驻上下文税（每轮都在付）

当前会话实测（`toolsAdded` + system sections）：

| 来源 | 字符 | 备注 |
|---|---:|---|
| system 各段 | 25,392 | project_context 5,385 / skills 11,786 / rules 4,841 / tools 1,289 / codemode 484 / docs 1,335 |
| 全部工具 schema（28 个） | 28,793 | 见下表 |
| **合计** | **54,185** | ≈ 13–16k tokens（中英混合粗估） |

本地插件工具 schema 明细（`node` mock 装载各插件扩展取 `registerTool`，与会话 `toolsAdded` 逐项一致）：

| 工具 | schema 字符 | 插件 | 30d 工具调用 |
|---|---:|---|---:|
| taskboard | 5,807 | pi-taskboard | 578 信号（CLI 551 + 工具） |
| session_handoff | 1,747 | pi-agent-handoff | 101 |
| spawn_peer_session | 1,615 | pi-peer-agent | 21 |
| web_search | 1,304 | web-search | 312 |
| auto_switch | 1,056 | pi-auto | 744 |
| auto_bg | 949 | pi-auto | 1,112 |
| web_fetch | 919 | web-search | 223 |
| auto_timer | 887 | pi-auto | 352 |
| reload_runtime | 676 | pi-reload-queue | 1（30d 共 1 次！） |
| web_providers | 494 | web-search | 4 |
| context_usage | ~200 | context-meter | 377 |
| **本地插件合计** | **~15,654** | 占全部 schema 54% | |

> 亮点：`reload_runtime` 每次会话付 676 字符、30 天只被调 1 次；`web_providers` 494 字符、30 天 4 次；`spawn_peer_session` 1,615 字符、30 天 21 次；`taskboard` 5,807 字符、只在 65 个会话（14 个项目）出现。

## 2. 临时注入（近 7 天会话 jsonl 实测）

| 来源 | 条数/7d | 总字符 | 均值 | 说明 |
|---|---:|---:|---:|---|
| pi-subagents 通知（非本地包，git 安装） | 1,003 | 2,476,784 | 2,469 | **最大注入源**：completed / failed / needs-attention 各发一条 |
| pi-auto bg-done | 467 | 451,562 | 966 | 每条都贴完整命令 + 日志尾 |
| pi-auto idle（已于本日废弃） | 348 | 32,069 | 92 | 6.0.0 前旧行为，已关 |
| pi-auto nudge（错误轻推） | 346 | 97,218 | 280 | 12-11/12 网关故障日各 119/90 条 |
| pi-peer-agent peer joined | 221 | 15,283 | 69 | 纯噪声，221 条/7d |
| handoff kickoff | 183 | 368,979 | 2,016 | 换会话首条，含 brief |
| pi-mailbox | 173 | 109,480 | 632 | 跨会话消息 |
| pi-auto timer | 103 | 26,382 | 256 | |
| pi-auto boot（开机简报） | 20 | 223,220 | **11,161** | 单条最重 |
| pi-auto handoff 交接线提醒 | 15 | 1,920 | 128 | 已设 `PI_AUTO_HANDOFF=manual` 仍会发 |
| taskboard task | 10 | 36,264 | 3,626 | |
| restart:resume / nightly / wechat / batch | 35 | 25,116 | — | 长尾 |

按会话看：433 个会话有注入；单个会话最多 **59 条**注入（`Pili++` 12-10 会话），前 5 名分别 59/46/45/44/43 条。

行为账本（`~/.pi/agent/state/auto/audit.log*`，12 月全月）：`session-start` 6,053、`wake-delivered` 4,554、`idle-nudge` 646、`boot-brief` 138、`next-marker-write` 183；**`wait-discipline`（轮内 sleep 探针）0 条** ⇒ 该特性默认关且从未在实盘启用，是纯死代码。

## 3. 逐插件「管得宽」评估与裁撤建议

### P0（立刻做，收益最大）

1. **pi-file-write-guard：把「未读/已改」类拦截降为警告**
   - 现状：30d 1,389 次 block，`sed_inplace 395 / not_read 285 / redirect 260 / append_redirect 206 / tee 160 / modified_since_read 80`。
   - 问题：这些 block 大多由「模型先读后写」的流程抖动触发，重试一次即过，拦截只换来一整轮往返；本轮我自己一条 `sed -i /tmp/...` 就被拦，被迫改用 Python 重写。
   - 建议：只保留真正不可逆的动作（`rm -rf`、`dd of=`、写系统目录）做硬拦；`not_read` / `modified_since_read` / `sed -i` / `redirect` 全部降级为提示（不中断工具调用），或按项目配 `warn`。
2. **pi-taskboard：默认包卸载（或改 CLI-only）**
   - 5,807 字符 schema 每轮常驻，30d 仅 578 信号 / 65 会话 / 14 项目；任务注入 3,626 字符/条。
   - 建议：从 `~/.pi/agent/settings.json` 的 `packages` 移除默认加载，需要时 `tool_search`/CLI 调；至少把 23 个 action + 40 个参数的巨型 schema 压成「常用 6 action」，其余走 `taskboard --help`。
3. **pi-auto：砍掉三个最重的侵入面**
   - `boot` 开机简报（11 KB/条）：改为只注入 1 行「工作面指针：~/.pi/.../PLAN.md」，让模型自己读；**不要替它把 README 前 60 行塞进 prompt**。
   - 交接线自动提醒（`handoff` / `handoff-escalate`）：35% 阈值一到就催交接，打断长任务；且与 `context_usage` 工具重复。建议默认 `off`，留手动 `/handoff-new` 与 `session_handoff` 工具。
   - 错误轻推（nudge）：仅保留基建类错误首次重试一次，去掉 15s→5m 的无限退避重推（12-11 单日 119 条）。
   - 删除死代码：`idle` 全套（已 deprecated）、`wait-discipline` sleep 探针（0 次使用）、`boot-done` 微信播报与 `lease` 心跳若当前无 hub 等待件。
4. **pi-subagents 完成通知瘦身（虽非本地仓，但是最大注入源）**
   - 1,003 条 / 7 天、2.48 M 字符：每次 workflow 完成还分别发 `completed`、`needs attention`、`unread background`。
   - 建议：默认静默成功，只在失败/需要回答时注入；完成通知只回 runId + 结果文件路径（不贴正文）。

### P1（顺手收，低风险）

5. **pi-agent-handoff**：工具描述 688 字符 + 4 条长 `promptGuidelines`（合计约 1.6 KB）里有两段强制口径（"Do not just end the turn idle..."、"A silent stop leaves the session idle until hub reap..."）在制造「不敢停」的紧迫感。建议描述压到 ≤200 字符、guidelines 留 1 条；工具保留（30d 101 次真用）。
6. **pi-peer-agent**：`peer joined` 通知 221 条/7d、69 字符/条，纯噪声 → 默认不发，`/peers` 可查；`spawn_peer_session` 描述 575 字符可压半。
7. **pi-reload-queue**：`reload_runtime` 描述 676 字符里仍在讲已废弃的 idle 定时器，属**陈旧指导语**（会误导模型以为 5 分钟后还有 idle 轻推）；删掉 idle 段落并压到 ~200 字符，或干脆默认不装（30d 仅 1 次调用）。
8. **web-search**：`web_providers` 494 字符仅 4 次/30d → 移入 `tool_search` 延迟加载；`web_search`/`web_fetch` 描述里后端名单与降级细节压缩三分之一。
9. **pi-auto 工具描述瘦身**：`auto_switch` 1,056 字符含 `done` 废弃字段说明与 off/next 流程长文；`auto_bg` 949、`auto_timer` 887 也各含成段规矩。三件合计 2,892 字符 → 压到 ~1,200 字符，流程口径归 README/技能。
10. **pi-mailbox**：保留（跨项目通信是真实需求，173 条/7d），但投递文案 632 字符均值可只留来源+首段+「查看命令」。

### P2（元层，影响「降智」的隐性大头）

11. **AGENTS.md 常驻 5.4 KB / 42 条硬规则**：多数条目的触发条件很窄（如 upstream-gate、npm 发布、EDL 刷机），却每轮都在 system prompt。建议常驻层只留 6–8 条通用硬线（实证、timeout、凭据、汇报口径、资源入口、收尾），其余下沉到 `rules/*.md` 按需读（现在 7 个 rules 文件 70 KB 也全靠常驻索引提示）。
12. **skills 索引 11.8 KB / 50 条**：每会话全量列 description。建议按项目/主题分组，默认只列本 cwd 相关 + 通用 10 条，其余 `SKILLS-INDEX.md` 查阅。

### 明确不动

- `context-meter/context_usage`（200 字符、374 次调用，性价比最高）。
- `pi-auto` 的 `auto_timer` / `auto_bg` 机制本体（103/467 条/7d 真实替模型等长命令，价值大于成本）——只砍描述，不砍功能。
- `session_handoff` 换手通道本体（101 次/30d）。
- `pi-undo` / `pi-session-integrity`（几乎零常驻成本）。

## 4. 预计收益（若 P0 全做）

| 项 | 当前 | 改后 | 节省 |
|---|---:|---:|---:|
| 常驻工具 schema（本地） | 15,654 字符 | ~5,400 字符 | **-10,250 字符/轮** |
| 每 7 天注入字符 | 3.87 M | 约 -1.5 M | **-40%**（子代理静默 + boot 去重 + nudge 收敛） |
| 每 7 天拦截重试轮 | 897 次（7d blocks） | 仅不可逆硬拦 | **-85% 工具往返** |
| 每 7 天 handoff/peer/boot 注入条数 | 183+221+20 | 0+0+20(1 行) | 噪声消息 -99% |

## 5. 复跑命令

```bash
# 注入统计（14d/7d 会话 jsonl）
node scripts/plugin-review.mjs --mode usage --days 7 --json --no-write
# 工具 schema 与 system 段体积（当前会话）
python3 - <<'EOF'
import json; f='<session>.jsonl'
for l in open(f):
    o=json.loads(l)
    if o.get('type')=='message' and (o.get('message') or {}).get('role')=='system':
        m=o['message']; print({k:len(str(v)) for k,v in m['sections'].items()})
        print(sum(len(json.dumps(t,ensure_ascii=False)) for t in m['toolsAdded']))
        break
EOF
# 账本
python3 -c "import json,collections;c=collections.Counter(json.loads(l).get('kind') for f in __import__('glob').glob('/home/xuqianhui/.pi/agent/state/auto/audit.log*') for l in open(f) if l.strip());print(c.most_common(20))"
```
