# pi-plugin-kit

pi 插件共用的叶子工具：`agentDir` / `readJson` / `writeJsonAtomic` / `DEFAULT_LOG_MAX_BYTES` / `rotateLog` /
`procStart` / `pidAlive` / `shellQuote` / `once` / `localDate`，外加批处理纯函数 `mergeBatch` 与消息来源标签
`notifyTag`（定位见下）。

- **零宿主依赖**：不 import `@earendil-works/pi-coding-agent`，standalone bin 里也能用。
- **零状态**：没有模块级缓存/单例；`agentDir()` 每次按 `env` 现算（可传 env，便于测试）。
- **失败不抛**：读/写/轮转/判活失败只返回 `undefined` / `false`。

## 两个非工具函数导出

- `mergeBatch(items, opts)`：同批合并 / 同 `dedupeKey` 只留最新 / 批级投递时机（`deliverAs`）的**唯一**实现，
  纯函数（不改入参、不碰盘、不读 env）；`pi-mailbox` 的 `planDelivery()` 与 `pi-auto` 的 `mergeWakes()`
  都调它（契约门 C24 守这一点）。
- `DEFAULT_LOG_MAX_BYTES`：审计/日志轮转的默认阈值（2 MiB），各消费包的「超过多少就轮转」都指它，
  不要在包里另写一个数。

## 消息来源标签（notify tag）

插件注入的消息（唤醒/提醒/投递/交接 kickoff/通道入站）一律以标签开头，语法**冻结**：

```
【pi:<source>】<正文>          只有来源
【pi:<source>:<kind>】<正文>   来源 + 事件类别
```

- `source` / `kind` 一律小写 ASCII `[a-z0-9][a-z0-9-]*`，冒号分隔、**必须在开头**；`NOTIFY_TAG_RE` 是唯一判据。
- 没有标签 = **用户自己敲的话**；`kind:"in"` 是约定：带标签但内容是人的话（微信等通道转进来的输入）。
- `tagMessage(text, source, kind)` **幂等**：已带合法标签原样返回（生产者标签优先，投递层不套娃）。
- 生产者清单：`auto`（`idle`/`nudge`/`resume`/`handoff`/`handoff-escalate`/`handoff-unavailable`/`timer`/
  `bg-done`/`bg-timeout`/`bg-lost`/`nightly`/`boot`）、`mailbox`、`handoff:kickoff`、`wechat:in`、
  `wechat:in-stale`、`batch`（kit 自己的同批合并抬头）。
- 为什么写在文本里而不是 `pi.sendMessage` 的 custom message：唤醒类消息必须以 user message 投递（要起一轮、
  要进上下文），跨进程通道（mailbox / 微信 / hub）又只搬字符串。

## 判活与轮转的口径（两处容易被误读）

- `pidAlive(pid, start)`：有 `/proc` 时读 `stat` 的 starttime 判活并核对 `start`；**没有 `/proc` 时退回
  `kill(pid, 0)`** —— 活着返回 `true`，但**证明不了 starttime**，所以给了 `start` 也按活处理；
  只有「读不到、且没有 `/proc`」（`ESRCH`）才 `false`。`EACCES` / `EPERM` 同样按活处理：判死的代价是去抢
  活主人、删活会话的等待件，所以只认「真的不在」。
- `rotateLog(file, maxBytes)`：**单代**轮转，超阈值就 rename 成 `<file>.1`（旧的 `.1` 被覆盖）。多进程同写
  同一个文件时，两个进程会互相覆盖对方刚轮转出的 `.1`（同一批证据丢一半）；要保住每一代证据就自己用
  `<file>.<pid>` 变体（见 `pi-mailbox/src/log.mjs`）。

发布口径：只做加法；删/改导出或改语义要 bump major。
