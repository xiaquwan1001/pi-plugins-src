# REPORT — pi-auto `auto_bg` 超时保底（2026-12-09）

需求（用户口径）：后台命令的等待要加超时保底，让 agent 脚本写错、命令永不返回时不会永远阻塞。

## 0. 数字

| 项 | 读数 | 命令 |
|---|---|---|
| 用例 | **108 → 111**（3 条新用例，全绿） | `npm test -w pi-auto` |
| 发版 | `pi-auto-unattended@2.2.0`（`npm view pi-auto-unattended version` = 2.2.0） | `release.sh --publish pi-auto` |
| tag / 推送 | `pi-auto-unattended@2.2.0`，origin + ustc | `git push … --tags` |
| 契约 / 发布面门 | contract 27/0 · release-face `--tests` 12/0（auto 记 用例 111）· 快照 verify 13/0 | 见上批 REPORT |
| CI | 私有仓 success | `gh run list --repo xiaquwan1001/pi-plugins` |

## 1. 改了什么

- `BgJob` 增 `timeoutMs` / `deadlineAt`；`store.ts` 增 `DEFAULT_BG_TIMEOUT_MS`（6 h）、`bgTimeoutMs(env)`
  （空/非法/≤0 回落默认 —— 保底不能被关掉）、`bgDeadlineAt(job)`（旧条目按 `startedAt + 默认` 补算）。
- 轮询路径：活进程到点仍未落 rc ⇒ `SIGTERM` 进程组（宽限 10 s 仍在则 `SIGKILL`，计时器 `unref`、回调不碰 `ctx`）
  → 按「超时结单」唤醒（命令 / 超时分钟 / 日志尾）→ 审计 `bg-timeout` → 条目即时移除；补刀另落 `bg-timeout-kill`。
- 工具面：`auto_bg({action:"run", timeout:"12h"})`；`list`/`tail` 读数带「超时线 HH:MMZ，剩 N 分钟」；
  起命令回执与 `promptGuidelines` 写明保底口径；README 能力表与 env 表同步。
- 顺序口径：先判 rc（正常结束优先）→ 再判活（死 pid 走既有 `bg-lost`）→ 最后才判超时（不把「已死」误报成「超时」）。

## 2. 判据自证

| 判据 | 阴性控制 | 正样本 |
|---|---|---|
| 到点必杀必叫醒 | 把 `if (Date.now() < deadline)` 改成 `if (true)` ⇒ 两条新用例都红（实测 fail=2） | `timeout:"300ms"` + `sleep 30` ⇒ 唤醒含「后台命令超时」、审计 `bg-timeout`、索引清空、pid 不再活 |
| 未到线不误杀 | 同上变异不会让这条变红（它是「不该发生」的断言） | `timeoutMs=1h` 的活任务跑 200 ms ⇒ `wakes.length === 0`、条目仍在 |
| 旧条目补算 | 删掉 `bgDeadlineAt` 的缺字段回退 ⇒ 第三条用例的 `bgDeadlineAt(legacy) < now` 断言红 | 无 `deadlineAt` + 两天前 `startedAt` ⇒ 过线结单 |
| env 口径 | 把 `raw > 0` 改成 `raw >= 0` ⇒ `"0"` 那条断言红 | `""`/`"0"`/`"-5"`/`"abc"` → 6 h；`"7200000"` → 2 h |

## 3. 未做 / 边界

- `description` 已在 **2.2.1** 补上保底口径（纯文案，行为仍在 2.2.0）：`npm view pi-auto-unattended version` = 2.2.1，
  tag `pi-auto-unattended@2.2.1` 已推 origin + ustc。
- 宽限后 `SIGKILL` 是 best-effort：进程若已 `setsid` 逃出进程组，只能靠 pid 判活兜底（记 `bg-timeout-kill` 说明发过补刀）。
- 保底是「不无限等」的下限，不替代命令自带 `timeout -k`（硬规则 14）：`promptGuidelines` 仍要求命令自己带。
