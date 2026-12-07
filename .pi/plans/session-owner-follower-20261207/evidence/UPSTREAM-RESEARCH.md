# EVIDENCE —— 上游（earendil-works/pi）关于「同一会话多进程 / 只读 attach」的现状

调查日：**2026-12-07**。方法（可重跑）：

```bash
gh search issues --repo earendil-works/pi "session lock" --limit 8 --json number,title,state,isPullRequest,updatedAt
gh issue view <n> --repo earendil-works/pi --json comments --jq '.comments[] | [.author.login,.authorAssociation,.createdAt]'
gh api 'repos/earendil-works/pi/commits?path=packages/coding-agent/src/core/session-manager.ts&per_page=6'
gh api repos/earendil-works/pi/contents/packages/coding-agent/src/core/session-manager.ts --jq .content | base64 -d | grep -c _ingestNewPersistedEntries
```

## 直接相关的三条 issue（全部已关，全部无维护者回复）

| # | 标题 | 状态 | 参与情况 | 说了什么 |
|---|---|---|---|---|
| **8300** | Pi allows two processes to share one session file (no in-use detection), causing divergent branches and cross-window delivery | CLOSED 2026-08-18（bot 自动关，`no-action`） | bot + 1 个外部用户（`Ribelio`） | 2026-10-06 仍复现（1.0.3/Linux）；他**扩展侧 flock 只挡住会话写入，挡不住 hook 之前的 `model_change`/`thinking_level_change`**；明确给出两条能收口的路：① core 里对会话文件的 lock/lease，在任何写入前拒绝活持有者；② **一个在 pi 打开/修改会话文件之前触发的、可取消的扩展事件（带 resolved path）** |
| **8177** | Discuss exclusive cross-process writers for resumed JSONL sessions | CLOSED 2026-08-15（bot 自动关） | 只有 bot | 提了三种方向：第二个写者**明确失败 / 只读打开 / 可恢复的 lease**；强调「先决定并发写者到底支不支持」 |
| **12266** | Session: an idle second Pi instance appends with a stale leaf, forking the session tree | CLOSED 2026-11-17 | bot + 2 个外部用户 | 一份可复现的 stale-leaf 提案：append 前重读文件，`leafId === previousTip` 才跟到新 tip（`branch()`/`resetLeaf()` 不动），**不加锁**；reporter 复核通过（分支点 1 → 0）。**未合并**：main 到 2026-11-30 的 `session-manager.ts` 提交里没有 `_ingestNewPersistedEntries`，1.8.0 与本地 11-27 副本也都没有。提案者自己写明「并发交互仍不受支持，两边消息仍会交错在同一条支上」 |

相关但不解题：**#7699** `Add SessionManager.reload()`（CLOSED 2026-08-06，未落地——1.8.0 dist 里没有 `SessionManager.reload()`）、
**#11859** 外部终端监管原语、**#10534** pi-durable 的 typed "ownership lost" 错误（都 CLOSED）。

## 判读

1. **上游知道这件事，但没有接受任何设计**：三个线程零 maintainer 回复；两个是「新贡献者 → bot 自动关」策略关的；
   #12266 是被提报方关闭，修复分支留在个人仓。⇒ 现在发一个新的大设计（`--attach` 只读模式）**没有先例可依**。
2. **已合并的行为里唯一明确的是「不加锁」**：`session-manager` 里没有任何 `flock/lockfile/O_EXCL`（gate F1 机检），
   且 `_rewriteFile` 仍是 `openSync(...,"w")`（F1b）。`--tools read,…` 只读的是**工具**，不是会话。
3. **最可能被接受的形状是 #8300 里被点名的那两个窄口子**，不是完整 attach：
   - **a. 可取消的「打开前」扩展事件**（`session_before_open` / `before_session_load`，带 resolved path）——
     它正好补上「扩展拦不住 hook 之前写入」这个已被外人独立测到的缺口；改动面小、不引入锁、不改变默认行为。
   - **b. core 级 lease**（#8177 的「可恢复 lease」）—— 语义更重，需要与 fork/compaction/崩溃恢复对齐，接受概率更低。
4. **我们自己的 C lane 相应改口径**：从「实现只读 attach」改成
   「**a 的补丁草案 + 本仓实测数据**（E1/E2 + 48/3194 并发指纹）」；attach 模式留作 hub 侧（B lane）已能自给的能力。
5. **投递路径**：新贡献者开新 issue 会被 bot 自动关（CONTRIBUTING），所以要么在该 issue 线程里以复现报告追加，
   要么先有合并记录再提；不要在没数据的情况下新开设计 issue。
