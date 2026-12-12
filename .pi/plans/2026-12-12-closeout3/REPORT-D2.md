# REPORT — lane D2（pi-auto docs + agent-handoff SKILL）

批次：2026-12-12-closeout3。范围：**只改三个文档**，未动源码、未 commit。
依据：`PLAN.md` lane D2 + `../2026-12-12-closeout2/GATE-V2-GAPS.md` §3.2（C4）、§3.5（B3）、§3.6（A4）。

改动文件（3）：

- `pi-auto/docs/schedules.md`
- `pi-auto/docs/error-nudge-scope.md`
- `pi-agent-handoff/skills/agent-handoff/SKILL.md`

---

## C4 — `schedules.md`：`~/.pi/agent/bin/mailbox-send` → `mailbox-send` + 前置声明

真值来源：`pi-mailbox/package.json:63-65`（`"bin": { "mailbox-send": "./bin/mailbox-send" }`）、
`pi-mailbox/README.md:167-170`（「## 安装」段，`pi install npm:pi-mailbox`）、`test -e ~/.pi/agent/bin/mailbox-send` 在本机是软链。
结论：`mailbox-send` 是**包的 bin**，不存在「发布形态里的固定 `bin/` 路径」；三处 systemd 调用改为 PATH 查找。

### C4-a 新增「前置」段（`schedules.md:6-16`，插在第 4 行之后）

原文（`schedules.md:1-6`，前置段不存在，直接进「一条命令」）：

```
pi-auto 1.0 不做进程托管：…用 **systemd user timer + `mailbox-send`**（`pi-mailbox` 自带 CLI），不需要写代码。

## 一条命令（临时/一次性）
```

新文（新增段，中间插 `## 前置`）：

```
## 前置（这两条不成立，单元会「准时触发但静默不投递」）

1. **装了提供 `mailbox-send` 的包**：`pi install npm:pi-mailbox`（或 `npm i -g pi-mailbox`）。
2. **`mailbox-send` 在 unit 自己的 PATH 里**：`command -v mailbox-send` 有输出，且那个目录出现在
   `systemctl --user show-environment | grep '^PATH='` 里。systemd --user 的 PATH 常常不含
   `~/.npm-global/bin`、`~/.local/bin` 这类用户级 npm 全局目录；不在就
   `systemctl --user set-environment PATH=…`，或把下面三处 `mailbox-send` 换成
   `command -v mailbox-send` 打出的绝对路径。

所以本文一律写 `mailbox-send`（PATH 查找），**不写某个固定的 `bin/` 路径** —— 那种路径在这台机器上可能是
手工软链，换一台机器就不存在了。
```

### C4-b 三处路径（原 `:11` / `:16` / `:33` → 现 `:23` / `:28` / `:45`）

| # | 原文 | 新文 |
|---|---|---|
| 1 | `  ~/.pi/agent/bin/mailbox-send -C ~/myproj "到点了：继续推进手头这单"` | `  mailbox-send -C ~/myproj "到点了：继续推进手头这单"` |
| 2 | `  ~/.pi/agent/bin/mailbox-send -C ~/myproj "晨间任务：按 AGENTS.md 继续推进；收工 auto_switch off"` | `  mailbox-send -C ~/myproj "晨间任务：按 AGENTS.md 继续推进；收工 auto_switch off"` |
| 3 | `ExecStart=%h/.pi/agent/bin/mailbox-send -C %h/myproj "…"` | `ExecStart=mailbox-send -C %h/myproj "…"` |

（1/2 是 `systemd-run` 的命令位置参数，3 是固定 unit 的 `ExecStart`——失败形态都是**单元静默不投递**。）

### C4-c 「失败看哪里」（`schedules.md:64-66`，`## 排障` 首条，新增）

原文（`## 排障` 直接以「投不进去」开头）：

```
- **投不进去**：`mailbox-send --list` 看有没有在线会话（presence 心跳 90s 过期）；
```

新文（在其前插入一条）：

```
- **单元跑了但一句都没投进去（静默失败）**：先看 journal —— `journalctl --user -u pi-auto-morning.service`
  （`systemd-run` 起的一次性单元看 `journalctl --user -u pi-auto-once`）。`203/EXEC` 或
  `No such file or directory` 就是 `mailbox-send` 不在该 unit 的 PATH 里，回到开头「前置」第 2 条。
```

未动的（别的条目，不在 D2 范围）：`:3` B7「pi-auto 1.0」、`:55`→现 `:69` B6 `PI_MAILBOX_DIR` 改根。

---

## B3 — `error-nudge-scope.md`：`nudgeAttempts` 是内存态，不是「同文件两个字段」

真值来源（先读代码再改）：

- `pi-auto/src/kit/state.ts:16-40`：`AutoState` 字段表只有 `idleNudges` / `idleDate` / `idleDueAt`（`:38-40`），**没有** `nudgeAttempts`；落点 `src/kit/paths.ts:52` = `<agentDir>/state/auto/session-<pid>.json`。
- `pi-auto/src/units/session/runtime.ts:70`（`nudgeAttempts: number` 是 `SessionRuntime` 字段）、`:216`（构造时 `nudgeAttempts: 0`）、`:219-221` 同一对象上只有 `nudgeTimer` 等句柄。
- `pi-auto/src/units/session/settle.ts:165`、`:240`：只做 `rt.nudgeAttempts = 0`（清零），从不写盘。
- `pi-auto/src/units/session/idle.ts:96,221-227`：预算只在内存里 `++`。

⇒ 每次进程启动（或被 `/reload` 换掉扩展实例）都归 0，不跨 `reload`/`resume` 存活。

### B3-a 表格该行（原 `:26`）

原文：

```
| 状态 | `session-<pid>.json` | 同文件两个字段 | **共享一份写方 = 不拆的理由** |
```

新文：

```
| 状态 | `idleNudges` / `idleDate` 落盘 `<agentDir>/state/auto/session-<pid>.json` | `nudgeAttempts` **只在进程内存**（`SessionRuntime`），`reload`/重启归 0，不落盘 | 不同 —— 不拆的理由不是「同一份状态」 |
```

同一条 1 行的更正还把 C5 的一半顺带落了（「`session-<pid>.json`」给了 `<agentDir>/state/auto/` 锚）。

### B3-b 补注（`:28-33`，紧跟表格）

```
> **注（按代码更正，2026-12-12）**：`session-<pid>.json` 的字段表里**没有** `nudgeAttempts`
> （`src/kit/state.ts:38` 只有 `idleNudges`；`nudgeAttempts` 在 `src/units/session/runtime.ts:70,216`，
> `settle.ts:165,240` 只做清零）。所以下文「`off` 清场是一次原子动作」这个论据**只对 `idleNudges` 成立**：
> 错误轻推的预算本来就是「这个进程活着的这段时间里推了几次」，跨 `reload` 不存活，也就没有「清场」问题。
> 真要给错误轻推加持久预算，才是「双写 or 跨文件清场」第一次真正成立的时候。
```

### B3-c 连带一句（同一论据的紧邻句，原 `:28-29`）

原文：

```
真实的依赖不是「代码混在一个包」，而是**同一份会话状态文件、同一个 `pi.sendUserMessage` 出口、
同一次 `agent_settled` 分发**。物理拆包会：
```

新文：

```
真实的依赖不是「代码混在一个包」，而是**同一个 `pi.sendUserMessage` 出口、同一次 `agent_settled` 分发、
同一个 waker**（状态各管各的，见上表）。物理拆包会：
```

理由：「同一份会话状态文件」与 B3 是同一个事实错误；留着会与更正的表格自相矛盾。下文「如果拆」的
「要么双写 / 要么各写一份」是**假设句**，与本注一致，未改。

未动的（不在 D2 范围）：`:10-11` B2（`PI_ERROR_NUDGE` 与 `auto_switch` 的关系）、`:61` C5 剩余一处。

---

## A4 — `SKILL.md:42-44`：`grow_loop` → 现有工具，保住「换会话后旧 timer 全死」

真值来源：

- 全仓 `grep -rl grow_loop`（排除 `archive/`、`.pi/plans/`）：只命中 `pi-agent-handoff/skills/agent-handoff/SKILL.md` 与 `pi-mailbox/README.md:177`——两处都是化石，**没有任何包注册该工具**。
- 现役工具名：`pi-auto/src/units/timer/index.ts:228`（`name: "auto_timer"`，`after` + `note`）、`pi-auto/src/units/bg/index.ts:299`（`name: "auto_bg"`）、`pi-auto/src/units/session/switch.ts:60`（`auto_switch`）、`pi-agent-handoff/extensions/pi-agent-handoff.ts:172`（`name: "session_handoff"`）。
- 「旧 timer 全死」的机制：`pi-auto/src/units/timer/index.ts:205,210-212` 计时器按 `sessionId` 读（`readTimersFor(selfScope().sessionId)`），交棒换会话 ⇒ sessionId 变 ⇒ 新会话一条都看不到；`pi-auto/README.md:96` 的对照表也是「`reload`/`resume`（sessionId 没变）继承，换会话不继承」。

原文（`SKILL.md:42-44`）：

```
The replacement session gets one kickoff message that ends with a reminder: schedule your own
continuation (e.g. `grow_loop`) if more autonomous rounds are needed — the previous session's timers
died with it. Do not write to the old session again.
```

新文（现 `:42-47`）：

```
The replacement session gets one kickoff message that ends with a reminder: schedule your own
continuation if more autonomous rounds are needed — the previous session's timers died with it (timers
are bound to the `sessionId` that created them, so a new session inherits none of them). Pick the
channel that matches the wait: `auto_timer({after:"25m", note:"…"})` from `pi-auto` for "come back in
25 minutes", `auto_bg({command:"…"})` when you are waiting for a command to finish, and this package's
own `session_handoff` again when the new context fills up. Do not write to the old session again.
```

保住的部分：「the previous session's timers died with it」原句保留，并补了机制（sessionId 绑定）；
「Do not write to the old session again」保留。替换的部分：不存在的 `grow_loop` → `auto_timer` / `auto_bg` / `session_handoff`。

---

## 验收读数（改前 / 改后一致）

| 项 | 改前 | 改后 |
|---|---|---|
| `bash .pi/plans/2026-12-12-npm-selfdesc/gate.sh pi-auto pi-agent-handoff` | PASS=2 FAIL=0 SKIP=0 | PASS=2 FAIL=0 SKIP=0（A/B/C/D 全 PASS） |
| `cd pi-auto && npm test` | tests 148 / pass 148 / fail 0 | tests 148 / pass 148 / fail 0 |
| `cd pi-agent-handoff && npm test` | tests 123 / pass 117 / fail 0 / skip 6 | tests 123 / pass 117 / fail 0 / skip 6 |
| `grep -rn "\.pi/agent/bin/mailbox-send" pi-auto --include=*.md` | 3 命中 | 0 命中 |
| `grep -rn grow_loop pi-agent-handoff pi-auto/docs` | 1 命中 | 0 命中 |
| `git diff --cached --name-only` | — | 空（未 commit、未 stage） |

## 盲区 / 未做

1. **PATH 前提的措辞是「需要人核一次」，不是机检**：`ExecStart=mailbox-send` 依赖 unit 的 PATH；本机没有
   systemd user 单元可跑，未实测「`pi install npm:pi-mailbox` 之后 `mailbox-send` 是否自动进 PATH」。
   文档给的是两条自查命令（`command -v` + `systemctl --user show-environment`），没有断言它一定在。
2. **`pi-mailbox/README.md:177` 的 `grow_loop` 化石未动**（不在 D2 的三个文件里；属 C6/A4 邻域，
   留给后续 lane）。
3. 本 lane 未改 `schedules.md` 的 B6（`PI_MAILBOX_DIR` 改根）、B7（「pi-auto 1.0」）与
   `error-nudge-scope.md` 的 B2（`PI_ERROR_NUDGE` 默认 `auto` 仍由 `auto_switch` 决定）。
