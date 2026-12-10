# CHANGELOG

## 0.3.0 — 2026-12-10

**消息来源标签（notify tag）：`【pi:<source>】` / `【pi:<source>:<kind>】`**

插件注入的消息（唤醒/提醒/投递/交接 kickoff/通道入站）一律以该标签开头，用来**机械区分**
「用户自己敲的话」（无标签）与「哪个插件、因哪件事注入的话」。语法与判据在 `pi-plugin-kit`
（`notifyTag` / `parseNotifyTag` / `tagMessage` / `NOTIFY_TAG_RE`）；`kind:"in"` 是约定：
带标签但内容是人的话（微信等通道转进来的用户输入）。

- 新增 `notifyTag(source, kind?)` / `parseNotifyTag(text)` / `tagMessage(text, source, kind?)` / `NOTIFY_TAG_RE`
  （3 条用例：参数非法必抛、只有开头标签算数、`tagMessage` 幂等不套娃）。
- `mergeBatch()` 的合并抬头从 `【pi-auto 汇总 N 条】` 改成 `【pi:batch】同一批到达（共 N 条…）`：
  合并是 kit 层的事，不该冒用某个插件的名字（pi-mailbox 也在用这条抬头）。

## 0.2.1 — 2026-12-09

- **文档修正，无代码变化**（2026-12-09 审计 A2-F4/F16）：README 写实 `pidAlive` 的无 `/proc` 口径 —— 退回
  `kill(pid, 0)`：活着 `true`；证明不了 starttime 时按活处理；只有读不到又没有 `/proc` 才 `false`
  （删掉「无 `/proc` 的平台恒 `false`」的旧说法，与 `index.mjs` 的失败口径一致）。导出清单补
  `mergeBatch`（同批合并 / 同 key 去重 / 批级时机的唯一实现）与 `DEFAULT_LOG_MAX_BYTES`（2 MiB 阈值单源）；
  `rotateLog` 标注**单代 `.1`**、多进程同写会互相覆盖，要保住每一代证据用 `<file>.<pid>` 变体（见 pi-mailbox）。
- **发布面（无代码变化）**：`homepage` / `bugs` 改指公开源码快照 `xiaquwan1001/pi-plugins-src`；`description` 补批合并（`mergeBatch`）与原子写。上面那条 README 修正随本版**第一次**出现在 npm 页面（0.2.0 的 tarball README 还是旧文案）。
- 消费方 pin：`pi-agent-handoff` / `pi-auto-unattended` / `pi-file-write-guard` / `pi-mailbox` / `pi-reload-queue` / `pi-session-integrity` / `pi-web-search-local` / `pi-wechat-gateway` 同批抬到 `0.2.1`。

## 0.2.0 — 2026-12-09

- **新增 `mergeBatch(items, opts)`：同批合并 / 同 key 去重 / 批级投递时机（S1 单点化）**。此前这套规则在
  `pi-mailbox/src/delivery.ts:planDelivery()` 与 `pi-auto/src/kit/wake.ts:mergeWakes()` 各写一份，已经漂移过
  （信箱按文件名做同刻序，wake 按入队序）。现在是纯函数（不改入参、不碰盘、不读 env、零宿主 import）：
  同来源（默认 `from === "pi-auto"`，可用 `isSource` 覆盖）才参与合并与去重；同 `dedupeKey` 只留最新
  （先比 `ts`，相等/解析不出时比 `orderOf` —— 信箱传文件名、wake 传下标）；批里任一条 `followUp` ⇒ 整批
  `followUp`；不足两条不包装（`merged: null`，原样单发）。落选者以 `dedupe:<key>` 进 `dropped`（与信箱
  `logs/dropped.log` 的口径一字不差）。语义以两个消费方的现状为准，**不新增能力**。
  用例 12 → 23（`test/merge-batch.test.mjs`：空批 / 无 key / 同 key 同刻 / followUp 混批 / 非来源原样 /
  字面快照 / wake 口径 / 200 批固定种子随机语料的性质对拍 / 纯函数性）。阴性控制：去掉 `followUp` 传播
  ⇒ 快照与随机语料两条红；把 `ts` 同刻的回落从 `orderOf` 删掉 ⇒ 同 key 同刻用例红。
- **原子写的 tmp 名带 pid（`<file>.<pid>.tmp`）**：固定 `<file>.tmp` 时两个进程写同一个目标会互相踩
  （一个进程 rename 走另一个进程刚写了一半的文件），失败清理也可能删掉别人正在写的中期件。现在各写各的
  名字、各清各的。用例 10 → 11（别人的 tmp 不被改名也不被清理）。
- **`pidAlive` 的失败口径写实**：`EACCES`/`EPERM`（进程在，只是本 uid 读不到它的 `/proc` 项）判**活**——
  此前读不到即判死，调用方会因此去抢活主人 / 删活会话的等待件；没有 `/proc` 的平台退回 `kill(pid, 0)`
  探测（`ESRCH` 才算死，`starttime` 证明不了时按活处理）。`/proc/<pid>/stat` 解析抽成 `startTimeOfStat`，
  `procStart` 行为不变。
- 初始包：`agentDir` / `readJson` / `writeJsonAtomic` / `rotateLog` / `procStart` / `pidAlive` / `shellQuote` /
  `once` / `localDate`（零宿主依赖、零状态、失败不抛），自带 `node --test` 用例。
- 消费方：`pi-auto` / `pi-agent-handoff` / `pi-file-write-guard` / `pi-session-integrity`（各包
  `dependencies` 精确 pin `0.1.0`）。**发布顺序：先发本包、再发消费包**；本包只做加法，删改导出要走 major。

### 后续可做

- 原子写还没完全收口：`pi-auto/src/units/bg/store.ts`、`pi-auto/src/units/timer/store.ts`、
  `pi-session-integrity/src/paths.mjs` 仍各自 tmp+rename，应改调 `writeJsonAtomic`（本批不扩范围）。
  registry 的断言已相应收窄：只有 `/proc` stat 解析是「只在本包」并由 gate 机检。
