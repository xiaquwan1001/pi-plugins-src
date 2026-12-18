# pi-grow-loop issue #1 第二轮回复 — 本地详细论证

- Issue: https://github.com/llblab/pi-grow-loop/issues/1
- 待回复: 2026-12-12T06:13:58Z `llblab` 评论（id 7646122533）
- 我方上一轮: 2026-12-12T04:27:13Z（见 `REPORT.md`）
- 本轮动作: 1 条 `gh issue comment` → https://github.com/llblab/pi-grow-loop/issues/1#issuecomment-7646343547
  （正文 341 词，`wc -w /tmp/growloop-reply2.md`，落在 `--body-file`，未内联）

## 对方问了什么

1. `pi-auto-unattended` 是不是我们说的那个实现（他从 `pi-plugins-src` 仓库里看到的）。
2. 想比较两边做法（他侧新版本 = pi-actors 3.0.0 的 `actors_notify` + Skills 语义词汇，
   pi-grow-loop 退成无运行时依赖的 Skill 集合）。
3. 无需专门准备 sanitized traces，但欢迎；issue 保持开放做架构讨论。

## 本轮用到的可核事实

| 事实 | 出处（已读） |
|---|---|
| `pi-loop-core` 0.5.0 仍在 npm，deprecated 文案 = `retired 2026-12-05: replaced by pi-auto-unattended (npm i pi-auto-unattended) -- auto_switch / auto_timer / auto_bg; no turn cap` | `npm view pi-loop-core deprecated version description` |
| `pi-auto-unattended` 3.3.0：只驱动它所在的会话，不做 loop/不拉起会话/无守护进程/无 tmux/不绕信箱；wake = `pi.sendUserMessage` | `pi-auto/package.json`、`pi-auto/README.md` 开头 |
| 等待件是**带 id 的落盘对象**：`auto_timer`（id/due/origin，`session` 默认换会话即休眠，`shared` 显式跨会话）、`auto_bg`（pid、rc 落盘、out.log 尾、超时保底 SIGTERM→SIGKILL） | `pi-auto/README.md` 能力表 |
| 取消按 id；`off` = 收工（撤本会话待响件+扣下未投递唤醒，进程/索引/out.log 不动）；`off` 带 `next` 才留接手意图 | 同上 |
| `/reload`、`/new` 之后 `rearmAfterStart` 重排（`reload_runtime` 是 terminate，不会再有 settle） | `pi-auto/README.md`「`/reload`、`/new` 之后自动重排」 |
| 开机简报「宁可少发，不可重发」：先 `rename` 认领（同步 CAS，多实例只有一个赢家） | `pi-auto/README.md`「开机简报」 |
| 我方失败类：静默停摆（marker-only，未武装任何东西）＋一次 abort 丢掉整轮 | `REPORT.md` 引用链（`topics-boot-agents.md:97`、`pi-auto/CHANGELOG.md:12`） |
| pi-actors 3.0.0 的 self-prompt 契约：`actors_notify` 取 literal prompt，标为 agent-originated context；`followUp` 接受后等完全 settle + 3000–3600000 ms 无干扰空闲，`steer` 走下一个活跃回合边界且不唤醒空闲会话；每会话**一个内存槽**，后来的有效请求替换它；观察到输入/abort/scope 丢失/关闭/重载即丢弃；receipt `accepted` 只证明槽被设置 | `https://raw.githubusercontent.com/llblab/pi-actors/v3.0.0/docs/template-recipes.md` §Native self-prompt |
| pi-actors 定位：`Recipe --spawn--> Run`，`Run = Recipe + Trace + Control`；完成在边界批量交付，不靠紧轮询 | `pi-actors/v3.0.0/README.md` |

## 对比结论（发出去的那几条，也是本地完整论证）

1. **不同轴，不冲突**：pi-actors 是执行侧（把工作变成有 id 的 Run：Trace、artifacts、Control、
   边界交付）；我们这层决定**这个会话还要不要继续**（开关、idle 轻推、上下文到线提醒、收工/
   交接）。Run 结束对我们是「一条外部唤醒」，宁可绑它也不要自己再排一个 timer。
2. **notify 是对话形状的一次性自提示，不是等待对象**：内存单槽、可被后来的请求替换、abort/
   reload 即丢、`accepted` 不证明送达。适合「过一会儿提醒自己」，不适合「我必须知道那件事到底
   结束了没有」。
3. **我们的等待件必须是落盘对象 + 终态证据**：timer 有 id/due/origin，后台命令有 pid、盘上的 rc、
   stdout 尾、超时保底（SIGTERM 进程组）。理由是失败类本身：静默停摆时我们手上一个对象都没有；
   一次 abort 丢整轮时「槽已设置」救不了。所以要求 —— 有 owner、有终态产物、跨 `/new` `/reload`
   重启后还能被重读（`rearmAfterStart`）、按 id 取消。
4. **投递策略方向相反，且是刻意的**：notify 静默被替换（后来者胜）；我们「宁可少发，不可重发」
   （rename 同步 CAS，多实例只有一个赢家）。无人值守场景下静默替换 = 唯一的叫醒被吃掉，
   所以我们宁可漏一次并留可人工找回的原件。
5. **两边在「可撤回」上独立收敛到同一结论**：回合结束时可以撤掉已武装的唤醒。他侧 1.0.0 删掉
   内建调度器 + 3.0.0 的 discard 规则，与我们 host switch 在 settle 里按 id 撤销是同一个判据。
   这条值得在 issue 里点明——它不是谁抄谁，是同一失败类的两种收敛。
6. **`actors_notify` 的 `steer` 不唤醒空闲会话** 这条与我们的边界一致：无人值守的叫醒必须能唤醒
   空闲会话（`auto_switch on` 时 idle 即叫醒），steer 只是活跃回合里的插话，不能当替代品。

## 本地留档（不发给对方）

- 「不要在 Skills 包里加第二个调度器」我们同意；但结论是**调度器归 host/会话层**，执行层只提供
  完成事件。若将来他的 Run 完成事件做成可订阅的稳定通道，我们的 `bg` 单元可以直接吃，而不必
  维护轮询（这是我们唯一愿意改的地方，现在不动）。
- 我们不会为 pending/cancel API 提 PR：等待件在我们的包里已经带 id，缺的是跨实现的统一形状，
  而且他明确说这块想和执行方一起探。

## Body as posted

已按 `/tmp/growloop-reply2.md` 发出；约束同 `REPORT.md`：只一次写动作（comment），不关 issue、不加 label、
不 @、不改原 issue、不泄漏本机路径/用户名/内部专名/设备序列号，正文里的数字全部可指回上表。
