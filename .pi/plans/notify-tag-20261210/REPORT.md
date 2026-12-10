# REPORT — notify tag（2026-12-10）

## 1. 落地读数

| 检查 | 命令 | 读数 |
|---|---|---|
| 门禁 | `bash .pi/plans/notify-tag-20261210/gate.sh` | PASS fail=0（A1/A2 + S1–S5 测试 + 4 个 tsc） |
| 门自检 | 同上 `--selftest` | 3/3 变异必红（kit 正则、pi-auto idle 文案、mailbox 投递面） |
| kit | `npm test` | 26 用例（+3 条标签用例） |
| pi-auto | `npm test` | 99 用例（+1 条「每条唤醒文案带 `【pi:auto:<kind>】`」契约） |
| pi-mailbox | `npm test` | 84 用例 |
| pi-agent-handoff | `npm test` | 114 用例（1 SKIP = 真 hub live 用例） |
| pi-wechat-gateway | `npm test` | 88 用例（1 SKIP） |
| 发布面 | `scripts/check-release-face.sh --tests` | pass=12 fail=0（registry 用例数已同步） |
| 入口体检 | `bin/pi-plugins doctor` / `check` | 整体正常 / 无漂移 |
| 文档 | `~/.pi/agent/bin/docs-health --brief` | 0 FAIL / 0 WARN / 0 NOTE（184 文档 / 16 项目） |

## 2. 改了哪些口径（值得记住的）

- **一个标签、一个来源**：投递层（mailbox）只在「生产者没打标签」时补自己的标签 ⇒ 不出现
  `【pi:mailbox】 【pi:auto:timer】…` 套娃；生产者是谁就写谁。
- **`kind:"in"` 是人的话**：微信入站不是「插件在说话」，所以用 `in` 区分「经通道进来的人输入」
  与「插件自己产生的提醒」。原生 Tab 里敲的话仍然没有标签。
- **合并抬头归 kit**：`【pi:batch】` —— 合并由 `mergeBatch()` 做（pi-mailbox 与 pi-auto 共用），
  不该冒用 `pi-auto` 的名字。
- **`sha12` 口径**：mailbox 的 `delivered.log.sha12` 算的是**真正投出去的文本**（含标签）；
  `dropped.log` 的仍算邮件原文（去重键也按原文）。
- 版本：kit 0.3.0 / pi-auto 3.1.0 / pi-mailbox 0.9.0 / pi-agent-handoff 0.9.0 /
  pi-wechat-gateway 0.8.0（均本地未发布；四个消费包已把 kit 依赖 pin 到 0.3.0）。

## 3. 还没覆盖的面（外部仓，登记备用）

- **pi-hub**（`~/pi-hub-suite`）：hub 侧 `/v1/sessions/:id/prompt` 与 boot 投递都是**人/API 的输入**，
  不是插件通知，本轮不加标签；若将来 hub 自己产生提醒（如「会话被迁走」），按同一语法加
  `【pi:hub:<kind>】`。
- **pi-subagents**（上游 `~/work/pi-subagents-7db673d4`）：子代理结果以 tool result 回到上下文，
  不是注入的 user message，不适用本标签。
