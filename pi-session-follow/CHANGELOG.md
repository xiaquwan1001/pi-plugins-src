# Changelog

## Unreleased

- **fork + 重放从 `pi-session-lock` 迁入（审计 §2.5）**：新增 `fork.js`（`forkSessionWithReplay`，行为与
  `pi-session-lock/lib/fork.mjs` 一字未改）与导出 `pi-session-follow/fork`；单测 `test/fork.test.mjs` 一并
  迁过来（`npm test` 现在跑 follow + fork + overlay 三份）。本包从「只读跟随」变成「冲突时怎么继续」的
  完整实现（follow + fork），`pi-session-lock` 只做派发。
- **README 口径（审计 §2.5 / §3.6）**：开头改成「follow + fork 都在这」，补 `pi-session-follow/fork`
  的库接口；`bin/pi-session-follow` 明确声明前置：**`PATH` 里必须有 `pi`**（它 `exec pi --no-session "/follow …"`），
  没装就 `pi: command not found`，也可直接 `pi --no-session` 手敲 `/follow`。

- **信箱实现复用（审计 §2.2）**：`lib/mailbox.js` 不再自带信箱根解析与写盘，改为从 `pi-mailbox/contract`
  import 后 re-export（`mailboxRoot` / `readPresence`），投递走 `writeMessage()`（tmp+rename+fsync 目录）；
  导出名不变（`findPresenceBySession` / `sendToMailbox` / `PRESENCE_STALE_MS` 仍在本文件，语义没动）。
  新增依赖 `pi-mailbox: ^0.6.1`。
- **包元数据（审计 §2.8）**：`repository` 改 `https://github.com/xiaquwan1001/pi-plugins` + `directory: "pi-session-follow"`，
  `homepage`/`bugs` 同步到 monorepo。

## 0.1.2 — 2026-12-06

- **跟随大会话不再整块吃内存**：增量读改成 64 KiB 分块（`CHUNK_BYTES`），compaction 原地重写 200 MB 会话时
  不再一次申请 200 MB；跨块/跨轮的半行与多字节字符用 `StringDecoder` 拼回，仍只消费完整行。
- **entries 有界、分支仍能回溯**：常驻只留末 2000 条（`maxEntries` 可覆盖），另存 id→parentId 索引跨轮沿用；
  `activeBranch` 用占位条目补回被裁祖先，链仍能回到根（渲染时忽略占位）。此前窗口只限渲染，内存随会话
  线性增长。
- **识别等大/变大的原地重写**：除了原有的 `(ino, size 变小)` 判据，再比首 4 KiB 的 sha256 指纹，变了就
  `reset` 重扫（纯追加不误判，小文件变长也不会被误当重写）。同尺寸重写此前会被当成「没有新内容」。
- 新增 4 条回归（分块上限、半行跨块、等大重写 reset、末 2000 条链完整），各带阴性对照；只读不变量、
  fail-open 方向与导出面未变。

## 0.1.1 — 2026-12-06

- 修：只读跟随浮层按 Esc / Ctrl+C / 输入 `/quit` 退出时 `done is not defined` 崩溃——工厂签名补回 pi 的
  第 4 个参数 `done`（拆包时漏接），并让 `done()` 只调用一次。回归测试覆盖三种退出方式。

- 测试脚本接受 overlay 用例的 77（缺 pi-tui 时诚实 SKIP），CI 裸机不再因此假红。
- 新增 `.github/workflows/ci.yml`（`npm test`）。

## 0.1.0 — 2026-12-06

从 `pi-session-lock` 0.6.x 拆出「只读跟随」能力（行为不变，包边界变了）：

- `lib/read.js`：`readSessionDelta` / `activeBranch` / `transcriptLines` / `collapseToolRuns`
  （原 `pi-session-lock/follow.mjs`）。
- `lib/mailbox.js`：`mailboxRoot` / `readPresence` / `findPresenceBySession` / `sendToMailbox`。
- `lib/overlay.js`：`createFollowOverlay({ tuiKit, sessionFile, ownerProvider, onSubmit, ... })`
  （原 `extensions/session-lock.ts` 内嵌的浮层；tui 组件改为注入，便于单测）。
- `extensions/follow.js`：独立 `/follow` 命令；`bin/pi-session-follow`。
- `pi-session-lock` 的 `/session-lock-follow` 改为组合本包（命令名保留）。
