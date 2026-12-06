# PLAN: pi-session-lock 瘦身 + follow/fork 独立成包 + 孤儿锁

## 0. 现查事实（2026-12-06 03:2x）

- `~/.pi/agent/session-locks/` 24 个锁目录：13 个 owner 已死（旧 bootId/pid 消失）从未回收；
  另有 pi-hub 的 `idleYield` 锁占着 11 小时没写过的历史会话（pid 1705080，acquiredAt 03:16，session mtime 11h 前）。
- hub `src/pi-session.mjs`：`start()` / `rekey()` 在 attach 时 `#claimLock()`，只在 `agent_settled` / shutdown 释放
  ⇒ attach 后不跑回合就永久占锁（孤儿死锁的实际来源）。
- pi 切换会话时 `session_shutdown` 会先发；漏发/异常时旧锁无回收路径（core 只认单 dir `release`）。

## 1. 交付

### A. pi-session-lock 0.7.0（只留锁）
- core.mjs：`CLAIMED` 集合（per module instance）、`releaseClaimed({keep})`、`pruneLocks()`/`maybePruneLocks()`、
  owner.sessionFile 存绝对路径；新增导出只是加字段，`CORE_API_VERSION` 仍 = 1。
- extension：session_start 先 `maybePruneLocks()` + `releaseClaimed({keep:当前})`；shutdown `releaseClaimed()`；
  新增 `/session-lock-gc`。
- 删除 follow.mjs / 跟随浮层 / fork 实现 → 依赖新包。

### B. 新包 pi-session-follow 0.1.0（只读跟随，可复用）
- lib/read.js：readSessionDelta / activeBranch / transcriptLines / collapseToolRuns
- lib/mailbox.js：mailboxRoot / readPresence / sendToMailbox
- lib/overlay.js：createFollowOverlay（通用文本浮层，ownerProvider/submit 参数化）
- lib/target.js：resolveFollowTarget（SessionManager.listAll 延迟 import）
- extensions/follow.js：`/follow` 独立命令；core re-export；bin/pi-session-follow

### C. 新包 pi-session-fork 0.1.0（fork + 重放，可复用）
- lib/fork.js：forkSessionWithReplay(ctx, {leafId, carry, contentFor})
- extensions/fork.js：`/fork-session`；lock 用它的 helper 注册 `/session-lock-fork`

### D. pi-sub-view 1.1.0
- lib/follow.js 改为从 `pi-session-follow` import readSessionDelta/activeBranch，删掉复制实现；
  package.json 加 dependency + 本地 node_modules 软链。

### E. pi-hub（本地，锁消费者）
- `start()` get_state 之后、`rekey()` 之后释放启动窗口锁；写命令仍 `#ensureLock`。
- 需 `systemctl --user restart pi-hub` 才生效（不在本批做，留人工）。

## 2. 验收
- `node test/core.test.mjs` 加：releaseClaimed/pruneLocks/相对 sessionFile。
- `pi-session-follow: npm test`；`pi-session-fork: npm test`。
- `pi-session-lock: npm test`（真起 pi，8 项）。
- `pi-sub-view: npm run gate && npm test`。
- 实机：`pi -p` 加载不再报找不到包；`/session-lock` `/follow` 存在。

## 3. 落地记录（2026-12-06 03:4x）

- A/B/C/D 全部完成；锁扩展 1053→852 行（follow 浮层/解析/fork 移出）。
- 验收：lock 全量 e2e（CORE/PASEO/YIELD/TAKEOVER/ASK/FORK/TWO-PROCESS）OK；
  follow 13+1 项、fork 5 项、sub-view gate 0 FAIL / 44 单测。
- 实机：`pi -e` 分别加载 lock/follow/fork 扩展 0 error；`pi-plugins doctor` 正常；docs-health 0 FAIL。
- 孤儿锁：`pruneLocks` 首跑把本机旧 boot 的 13 个死锁清掉（现在 12 个全是活 owner）。
- E（pi-hub）：本会话改过 `src/pi-session.mjs`（start/rekey 后释放启动窗口锁），
  但并发的 hub 会话把它并进 `4b51bba` 后以「与 test/lock-per-turn.mjs 断言冲突」为由
  在 `84fd858` 撤回，登记为 `.pi/plans/REMAINING-2026-12-06.md` E9（需同批改测试与 state 口径）。
  ⇒ hub 侧「空闲 attach 占锁」仍未落地；本批不重复改那个仓。
