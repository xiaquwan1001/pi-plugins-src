# 消息来源标签（notify tag）：`【pi:<source>[:<kind>]】`

## 目标（用户口径）

> 插件的通知消息自带简单前缀，用于机械区分：① 用户消息；② 不同 agent / 不同工具发来的内容。

判据：任取一条消息文本，**看开头**就能判定来源；用户自己敲的话不带标签。

## 设计（冻结的语法）

```
【pi:<source>】<正文>          只有来源
【pi:<source>:<kind>】<正文>   来源 + 事件类别
```

- `source`/`kind` = 小写 ASCII `[a-z0-9][a-z0-9-]*`，冒号分隔，**必须在文本开头**；
  唯一判据是 kit 的 `NOTIFY_TAG_RE`。
- `kind:"in"` 是约定：**带标签但内容是人的话**（微信等通道转进来的用户输入）。
- 生产者标签优先：投递层只给**没有标签**的文本加，不套娃（`tagMessage` 幂等）。
- 为什么写文本而不是 `pi.sendMessage` custom message：唤醒类消息必须走 user message（要起一轮、
  要进上下文），跨进程通道（mailbox / 微信 / hub）只搬字符串。

## 生产者与 kind

| 生产方 | 标签 | 触点 |
|---|---|---|
| pi-auto | `【pi:auto:idle】` `nudge` `resume` `handoff` `handoff-escalate` `handoff-unavailable` `timer` `bg-done` `bg-timeout` `bg-lost` `nightly` `boot` | 12 条唤醒文案 |
| pi-mailbox | `【pi:mailbox】`（未带标签的件） | `drainInbox()` 投递 |
| pi-agent-handoff | `【pi:handoff:kickoff】` | 新会话首条 kickoff |
| pi-wechat-gateway | `【pi:wechat:in】` / `【pi:wechat:in-stale】` | `formatInbound()` |
| pi-plugin-kit | `【pi:batch】` | `mergeBatch()` 合并抬头 |

## 验收

`bash .pi/plans/notify-tag-20261210/gate.sh`（A 静态 + S 五个包测试 + 四个包 tsc），
`--selftest` 证明判据遇坏必红（kit 正则改坏 / pi-auto 文案去标签 / mailbox 不打标签）。
