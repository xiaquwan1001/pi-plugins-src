# LANE B —— pi-hub 侧「attach 模式」（一个写者 + 手机只读跟随）

> 派单方：pi-plugins 会话（pid 1580073，cwd `~/pi-plugins`）
> 目标仓：`~/pi-hub-suite/pi-hub`（**独立 git 仓**，与 `~/pi-plugins` 不互改）
> 前置：A lane 已落地（`pi-session-integrity` 0.5.0，本机已生效），主人指针协议见下。
> **状态（2026-12-07 晚，收单验收后回填）**：impl + attach + 真机 verify 全部 PASS（`gate --lane all` FAILS=0）；
> 剩余三项已回派给 hub 侧（P1-1 零消息会话的 attach 缺口 / Q1–Q2 判据改口径 / 只提交本 lane 的文件）。

## 背景（一句话）

现在 hub 每个会话都起一个 `pi --mode rpc --session <file>`（`src/pi-session.mjs`），
桌面 pi 同时开着同一份会话时就是**两个 writer**：pi 不做任何会话文件锁，两边各按自己加载时的
leaf 追加 ⇒ 文件长出两条支，最后落盘的一支成为可见主线（实测见
`~/pi-plugins/.pi/plans/session-owner-follower-20261207/evidence/RESULTS.md`）。
hub 原来靠 `session-locks/` 那套锁拦，但 `pi-session-lock` 已退役，桌面 pi 不写那个命名空间
（`pi-hub doctor` 现在打印 `session lock: fallback`），⇒ **手机方向没有互斥**。

## 已有的协议（A lane，别改）

```
<agentDir>/session-integrity/owners/<sha256(realpath(session))[:32]>.owner.json
{
  "v":1, "token":"…", "pid":2173109, "startTime":"5495845",
  "sessionFile":"/abs/path.jsonl", "cwd":"/abs", "mode":"owner",
  "claimedAt":"…", "updatedAt":"…"
}
```
- 判定「活主人」：`pid` 在 `/proc` 里 + `/proc/<pid>/stat` 的 starttime 与 `startTime` 一致 + `updatedAt` 在 **45 s** 内
  （主人每 15 s 刷一次；shutdown 主动删指针）。
- `agentDir` 默认 `$PI_CODING_AGENT_DIR` 或 `~/.pi/agent`（hub 现有 `AGENT_DIR` 常量即是它）。
- 读它不用装任何包；也可以直接调 CLI（**只读、不写会话**）：
  ```bash
  ~/pi-plugins/pi-session-integrity/bin/pi-session-integrity.mjs owner <session-file> --json
  # exit 0 = 有活主人；3 = 指针在但已死（可接管）；0 且 owner=null = 无主
  ```
  JSON：`{sessionFile, owner:{pid,alive,cwd,updatedAt}|null, stalePointer, writers:[{pid,mode,cwd}], followers:[{pid,cwd}]}`

另外：本插件也会给**同一会话的 follower** 记一笔 claim（`mode:"follower"`），所以手机端做跟随者时
可以顺手写一笔（可选，不是必须；不写也只会少一行展示）。

## 要做的（按优先级）

1. **attach 判定**：`LiveSession` 起子进程前先读 owner。
   - 有活 owner **且不是本 hub 自己起的子进程** ⇒ 进 attach 模式（见 2），**不要 spawn pi**。
   - 无主 / 指针已死 ⇒ 正常 spawn（子进程会自己抢指针成为 owner），这就是「接管」。
2. **attach 模式**（同一份对外 HTTP/RPC 接口，不新增客户端版本要求）：
   - 读：tail 会话 jsonl 出转录（`src/sessions-index.mjs` 已有解析；按 `(ino,size)` 增量，只吃完整行）。
     `get_state` / `get_messages` 从文件投影；**不要**再起 pi 子进程。
   - 写：把 prompt 用 `mailbox-send --pid <owner.pid> "<text>"`（或 `pi-mailbox/contract` 的 `writeMessage`）
     投给 owner，接口返回 202 + `{mode:"attached", owner:<pid>, forwarded:true}`；
     UI/日志明示「已转给桌面 pid X（本轮插话，不等收尾）」。
   - 明确边界（写进 README/接口注释）：attach 模式**只到完整消息粒度**，没有 token 流；工具调用细节从 jsonl 投影。
   - owner 掉线（指针消失/过期）⇒ 退出 attach，允许下一次写请求走 spawn（或按用户显式选择 fork）。
3. **锁协议收敛**：`src/session-lock.mjs` 的 fallback 继续保留（hub 必须能没装插件也跑），
   但**先查新的 owner 指针**：「有活 owner」就当作 `session_locked`（返回 409 的唯一真源）。
   旧的 `session-locks/` 只剩兼容读（遇到还在跑老版本插件的机器时用）。删除/改写前先跑 doctor 与测试。
4. **验收**（真机可复现）：
   - 桌面 `pi` 打开会话 S 跑一轮 ⇒ owner 指针 pid = 桌面 pi。
   - 手机打开 S：**不要用 `pgrep -fa 'pi --mode rpc.*<S>'`** —— 本机 pi 1.8.0 启动即把 argv 改写成单字 `pi`
     （`/proc/<pid>/cmdline` 只剩 `pi`），这个 pattern 对桌面进程和 hub 子进程**都恒返回 0**（假读数，2026-12-07 实测）。
     改用两路等效读数：`~/.pi/agent/mailbox/presence/<pid>.json` 的 `sessionId`/`sessionFile`/`mode`，
     加 `readlink /proc/<pid>/cwd`；hub 日志应出现 `attach mode … owned by live pi pid <N>`。
   - 手机发一句 ⇒ 桌面 TUI 里以 steer 出现并执行；`stat -c %s S` 的增长**只来自桌面 pid**。
   - 桌面退出 ⇒ 手机再发才允许接管（并明确提示「主线交接」）。
   - `node test/smoke.mjs`、`node test/lock-per-turn.mjs` 全过（受影响的断言同批改）。

## 约束

- 不碰 `~/pi-plugins`（A lane 的包归派单方）；只改 `~/pi-hub-suite/pi-hub`。
- 不自行 `systemctl --user restart pi-hub`（重启是人工步骤，写进 README/CHANGELOG 即可）。
- 零新依赖；Node 内置模块优先（现有代码就是零依赖）。
- 版本按仓里现有口径 bump，CHANGELOG 用中文。

## 回报

做完（或卡住）在 `~/pi-hub-suite/pi-hub/.pi/plans/owner-attach/REPORT.md` 落一份报告，
再 `mailbox-send --pid 1580073 "≤20 行摘要：改了什么/验收数字/未做项"`。
