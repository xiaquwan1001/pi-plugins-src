# 五路子代理调研汇总（2026-12-18）与修正后的落地方案

原始报告：本目录 `REPORT.md`；子代理原文：
`~/.pi/agent/sessions/--home-xuqianhui-pi-plugins--/subagent-artifacts/outputs/064a4c2e-f022-4842-8ae0-5c779b51b72a/task-{1..5}.md`

## 0. 对 REPORT 的两处事实修正

1. **write-guard 拦截成本**：被 block 的工具调用返回 isError 工具结果，模型在**同一轮内**继续重试 ⇒ 成本是「1 个多余模型步 + 1 次工具调用」，不是一整轮用户往返。
2. **write-guard 护栏范围**：插件只拦 `sed/perl -i`、`dd of=`、`truncate`、`tee`、输出重定向覆盖既有文件；`rm -rf`、系统目录、`cp/mv`、任意程序写**本来就不覆盖**。REPORT 的「只保留 rm/dd/系统目录」不可实现；`dd_of` 还需先修 `detectBashMutation` 里 sed 优先于 dd 的优先级漏洞。
3. taskboard 的 3,626 字符/条注入全部是 pump 派给 **worker 会话**的 brief；主会话侧 taskboard **没有任何 hook/预注入**。且全量 jsonl 中 `taskboard` 工具调用 **0 次**（CLI 走 `taskboard` / `/board`，真实使用 2,797 次估计）。

## 1. taskboard（5,807 字符 schema）

- 构成：description 686 + action 23 字面量 908 + 51 个可选参数 3,995。
- **宿主支持延迟暴露**：`registerTool({ exposure: "deferred"|"codemode", namespace, defaultActive })`（pi ≥0.99；现 peerDependency ≥1.8.0 已覆盖）；内建 `tool_search` 能搜索并激活 deferred 工具（只认 `codemode|deferred`）。`tool_search` 本身 `defaultActive:false`，本机靠 pi-subagents `rare-tools.ts:189-204` 自动激活。
- 推荐：**B2** `exposure:"deferred"`（或 `codemode`）+ `namespace`（一行约 120–180 字符，替代 5,807 字符）；**A-lite** 视口吻可选压 description；**C-1** `src/pump.mjs:216-235` kickoff 改 1 行指针指向已落盘 `briefs/<task>-a<attempt>.md`（3,626→约 200 字符，零信息损失）。
- 注意：`taskboard` 工具在 subagent 里本就不注册；CLI/bin/`/board` 零改动；description 文案要改「工具 taskboard」措辞避免模型试错。
- 测试：现有无 schema 断言；新增 `test/extension.test.mjs`（断言 exposure/namespace）；C-1 同步 `test/reuse.test.mjs:69-70`。

## 2. pi-peer-agent

- 唯一注入：`peer-notice.mjs:247-263` `sendMessage(customType:"pi-peer-agent:peer")`，由 `spawn-api.mjs:444` 写点名件 + `session_start` 5s 观察器轮询；开关 `PI_SESSION_SPAWN_PEER_NOTICE`（`peer-notice.mjs:71-74`）默认开，同时守写侧/读侧。
- `/peers` 命令不存在；查询面复用 `state.mjs` 的 `listLivePresence/peerSessionPresence/peersInCwd`（纯文件、跨进程），或现有 `pi-peer-agent --list`、`/mailbox`。
- 推荐：`peerNoticeEnabled` 改**默认关闭、显式 on 才开**（观察器也不装，无残件）；新增 `/peers` 命令做状态查询；`spawn_peer_session` 不 deferred（会让模型失去「跨仓别用 subagent」guidance），仅压描述。
- 同步：`test/peer-notice.test.mjs` 8 例需显式 `=on` 或改默认关断言；`/peers` 需加 `registration.tsv` + `docs/ownership.md`；README/CHANGELOG/version/`registry.tsv` 用例数。

## 3. pi-reload-queue

- `exposure:"deferred"` 是宿主正式 API（1.8.0/1.10.0 都有）；但 `tool_search` 需处于 active——不能假设 pi-subagents 总在（无它/`--no-extensions` 时会彻底不可发现）⇒ 需在 `session_start` 兜底激活 `tool_search`（照抄 `rare-tools.ts:196-204`）。
- 陈旧 idle 文案 4 处：`extensions/pi-reload-queue.ts:141-143,148-150,161-164`；README `:17-23,99-109`；测试 `test/pi-reload-queue.test.mjs:184-195` 有 4 条**正向断言**（改文案必改测试），应改为 `doesNotMatch(/idle|5 分钟后轻推/)` 回归断言。
- 推荐：`exposure:"deferred"` + 兜底激活 tool_search + 删陈旧 idle 文案（676→约 200 字符）；同步注册断言 `test:91-100`、README/CHANGELOG/`registry.tsv:70`（用例数）。
- 备选 A：仅压描述（不隐藏）；备选 C：只留 slash command（模型不可调用，不推荐）。

## 4. pi-auto

**账本 11 天实查（不是 30 天）结论：不能按 7d 条数直接裁，kickoff/boot 机制/handoff provider/lease 都有生产职责。**

| 子系统 | 真实触发 | 推荐 |
|---|---|---|
| boot 开机简报 | 130 次/7d，均 10,418 字符（最大 28KB） | **机制保留**（`PI_HUB_BOOT=1`+`startup` 闸、rename 认领、空件保活 hub 10min reap），**正文改短**：`boot-brief.ts:76-90` 只发指针路径 + INBOX 原文（<1KB）；同步 `test/boot-brief.test.mjs` 4 处 + `inject-budget.test.mjs` |
| 交接线提醒 | 37 次/7d（全为 manual，是 manual 设计语义） | 改默认 `off`（`handoff-policy.ts:21-24`）；`manual`/`auto` 保留 opt-in。不影响 `session_handoff`/kickoff/provider 注册；会失去 `auto` 模式唯一触发点 |
| 错误轻推 | nudge 489/7d，gateway 93.7%，默认无限重试 | gateway 才推 + 默认 max=1（`settle.ts:247-258`、`idle.ts:30,76-81`）；`PI_AUTO_NUDGE_MAX` 可调回；会失去整池故障时无限重推 |
| wait-discipline | **0 次（唯一真死代码）** | 删除 `wait-discipline.ts` + hook + env 文档；`test/wait-discipline.test.mjs` 保留/迁移 `:117-142` 两例 |
| idle | 6.0.0 刚废弃；合同导出/C23 快照仍引用 | 保留 deprecated 到下一 major（不删全代码，只清陈旧文案） |
| lease 心跳 | 无审计但 hub `IDLE_MS=600s` 下 `auto_bg/auto_timer` 长等待件需要它 | **保留** |
| boot-done 微信播报 | 14 次/11d、13 marker、6 项目 | **保留** |
| nightly 提醒 | 3 次/11d | 保留（或可选默认 off） |
| 工具 schema 瘦身 | auto_switch 1,056 / auto_bg 949 / auto_timer 887 字符 | 可压到约 1,200 字符；保住 N6 断言（enum `on/off/status`、prompt 面必须出现 `session_handoff`、不得出现 `action:"handoff"`） |

## 5. pi-file-write-guard

- 只有 4 个 code（`not_read/modified_since_read/truncated_write/bash_mutation`）；`sed_inplace/redirect/...` 是 `bash_mutation` 下 7 个 kind，**无独立开关**。全机无任何配置文件，1,389 次 block 全来自默认 block。
- 现有 `warn` 只 `ui.notify` 给用户，**模型看不到**（`tool_call` 只能返回 block/reason）；要让警告模型可见必须走 `tool_result` 追加 content（注意 `isError` 提前 return 与 `structuredContent` 回传）。
- `detectBashMutation` 只返回第一个命中且 sed 优先于 dd（`dd of=/dev/sdb; sed -i x f` 会漏检 dd）；tee/truncate 不吃临时区豁免。
- 推荐 **档位 B（折中）**：
  1. `codes.bashKinds` 按 kind 配档：`dd_of`/`truncate`/`truncated_write`/`not_read`/`modified_since_read` 保持 block；`sed_inplace/perl_inplace/redirect/append_redirect/tee` 改「**首次阻断、之后模型可见警告**」（`previous>=1`）。
  2. 修 `detectBashMutation` 返回全部命中/按危险度排序；给 tee 文件参数套 `isExemptTarget`。
  3. `tool_call` 登记 pending 提示 → `tool_result`（isError 判断之前）追加 1–2 行 `[write-guard warn: <code>] ...`，保留 details/structuredContent；`rebuild()` 清 attempts。
  4. `plugin-review.mjs` 新增 `[write-guard warn:` 计数桶（否则降级后不可观测）。
- 收益：消掉约 73% 的 block（1,020/1,389），保留不可逆护栏（truncated_write 虽 0 命中、dd_of）。
- 必同步：测试 88 例中 ~10 例默认 block 断言 + config/bashgate/bashface 测试；两个 README（顺带修 `PI_WRITE_GUARD_BASH` 生效时机文档错误、补「不拦 rm/cp/mv/任意程序写」Limits）；CHANGELOG/version/`package.json:5`/catalog.json；`registry.tsv:56`；registration/ownership 行号。

## 6. pi-subagents 通知（非本地包）

- 大头 `subagent-notify` 共 807 条/8d（均 3,138 字符；completion 658/failed 135）；`incremental-child` 198；`supervisor_request` 94；`wait` 33；`control_notice` 26。
- **配置面无法关闭成功通知**：只能 `~/.pi/agent/extensions/subagent/config.json` 设 `control.notifyOn:[] / notifyChannels:[]`（仅 ~26 条）；`completionBatch` 只合并条目不减少；`quiet:true` 仅定时任务且只取消唤醒、消息仍注入。
- 最小不改上游方案：本地扩展 `pi.on("context")` 把这几类 custom message 截成首行+receipt/输出路径（保留消息本体，避免 `subagent-completion-unanswered` 二次注入；不改 session jsonl，不影响 `/subagent-cost`）；**无法阻止成功通知仍触发一次父 turn**。
- 要真「成功静默/仅失败唤醒」只能改上游 `notify.ts:663-698/953-1008` 与 `subagent-executor.ts:6698-6722`（安装目录会被 `pi update --extensions` reset --hard 覆盖 ⇒ 走上游 PR 或 fork 钉 ref）。
- 另一零代码路径：给子代理调用加 `output` + `outputMode:"file-only"`（通知降到指针；注意并发路径冲突）。

## 7. 建议执行顺序

1. **无争议先做**：pi-auto（boot 正文指针化、handoff 默认 off、nudge 收敛 gateway 首次、删 wait-discipline、schema 压缩）；peer join 默认关 + `/peers`；reload deferred + 清 stale idle 文案；taskboard `deferred`+namespace + pump brief 指针；subagents `control.notifyOn:[]` 配置 + 本地 context 截断扩展（可选）。
2. **需一次确认的取舍**：
   - write-guard 档位 B（保留首次阻断 + 模型可见警告）是否接受；
   - pi-subagents 是否只做本地 context 截断（不解决唤醒），还是向上游提 PR；
   - handoff 默认改 `off` 会失去 `PI_AUTO_HANDOFF=auto` 自动交接触发（属显式 opt-in，需用户确认不需要）。
