# w4 — P1-7 丢主瞬间不谎报 follower

改：`pi-session-integrity/src/guard.mjs`、`test/guard.test.mjs`、`CHANGELOG.md`（未碰 core.mjs / CORE_API_VERSION / owner.mjs / claim.mjs / 命令面）。

- `inTurn`：`agent_start` 置 true；`agent_settled`、`session_shutdown`（含 `session_start` 重置）清 false，与 `writingAsFollower` 同生命周期。本包未监听 `agent_end`，故无第三条。
- `claimNow`：`refreshOwner` 返 null 时 `amOwner=false`，若 `inTurn` 则 `writingAsFollower=true`（丢主但仍在写）；`mode = amOwner || writingAsFollower || inTurn ? "session" : "follower"`。
- `state()` 增出 `inTurn`；命令面/导出名不变。CHANGELOG `## Unreleased` 记一条（38 → 40）。

用例（`test/guard.test.mjs`，假宿主 + 真 core + 临时 `PI_CODING_AGENT_DIR`，不起 pi）：
- A：`session_start`+`agent_start` 后把磁盘 owner 换成「活 pid（ppid）+ 10 min 前心跳」（断言 `pidAlive=true`、`ownerAlive=false`）⇒ `scan()` 一拍后 `readClaim().mode==="session"`。
- B（阴性方向）：只 `session_start`（空闲）后同样丢主 ⇒ `mode==="follower"`。

阴性控制（均已还原）：
1. 只把 `|| inTurn` 从 `mode` 条件去掉 ⇒ **A 仍绿**：`refreshOwner` 失败分支已先置 `writingAsFollower=true`，两处互为冗余（计划要求的条件形式仍按原文落地，属 defense-in-depth）。
2. 同时去掉 `if (inTurn) writingAsFollower = true` 与 `|| inTurn` ⇒ A 变红（`follower !== session`），B 仍绿 ⇒ 用例非空转。

门：`npm test -w pi-session-integrity` 40 pass / 0 fail；`gate.sh --lane w4` pass=4 fail=0 skip=0。
