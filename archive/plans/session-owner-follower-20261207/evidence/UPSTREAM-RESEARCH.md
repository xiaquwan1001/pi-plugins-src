# EVIDENCE —— 上游（earendil-works/pi）关于「同一会话多进程 / 只读 attach」的现状

调查日：**2026-12-07**（当日 main = `c429592e`，最新 release v1.8.0）。方法（可重跑）：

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
3. **结构证据：`session_before_open` 这类「打开前」钩子并不便宜**（与 #8300 的诉求 ② 直接相关）：
   `packages/coding-agent/src/main.ts:751` 就 `await createSessionManager(...)`（打开/迁移/追加都在这一步），
   而扩展路径要到 `:796` 的 `resolveCliPaths(parsed.extensions)` 才开始解析，runner 更晚。
   也就是说**启动路径上扩展还不存在**；要做这个钩子得重排启动顺序（先解析扩展路径 → 造最小 runner → 开会话 → 换正式 runner），
   这大概率就是上游一直没做的原因。相对的，**core 级 lease 反而更容易**（在 `createSessionManager` 里检查一个
   `<session>.lock/owner.json`，不依赖扩展 runner，几十行）。
4. **最现实的三个形状（按落地成本排序，不是按我们的需要）**：
   - **i. 复活 #12266 的 stale-leaf 修复**（`shinjiyu` 的分支：append 前重读、只跟文件 tip、不加锁、不改默认行为）——
     这是**唯一已经有实现 + 提报方 A/B 复核**的东西，且符合上游「容忍而不是阻塞」的取向。
     代价：它只让「空闲实例晚写」不再制造空支，**并发写仍会交错**（提案者自己写明），所以对我们「一个写者」的目标只是减害。
   - **ii. core 级 lease**（#8177）：不依赖扩展 runner（见上一条结构证据），几十行；但会改变「两个 pane 都能开会话」的
     现有用户习惯，需要 stale-owner 恢复与 `--fork` 语义，接受概率中等。
   - **iii. 可取消的「打开前」扩展事件**（#8300 诉求 ②）：语义最干净，但要重排启动顺序（见上），成本和评审难度最高。
5. **我们自己的 C lane 相应改口径**：从「实现只读 attach」降级为
   「**先做 i 的复现数据 + 评审意见**（我们本仓的 E1/E2 + 48/3198 并发指纹正好是它缺的现场证据）；
   ii 只有在 i 被拒时再提」。attach/只读跟随留作 hub 侧（B lane）自给能力，不指望上游。
6. **投递路径**：新贡献者开新 issue 会被 bot 自动关（CONTRIBUTING），所以要么在 #8300/#12266 线程里以复现报告追加，
   要么先有合并记录再提；不要在没数据的情况下新开设计 issue。

## 7. 已投递（2026-12-07）

| 落点 | 评论 | 内容要点 |
|---|---|---|
| #12266（stale leaf 修复线程） | <https://github.com/earendil-works/pi/issues/12266#issuecomment-7484565510> | 今日 main 仍复现；给出 4 行 `SessionManager` 复现（两个**活**写者交错 = 同父兄弟分支，不止「空闲实例 shutdown 追加」）；48/3198 会话有 10 s 内同父兄弟指纹；指出该修复分支的两个缺口（并发交错仍在 / `_rewriteFile` 截断才是真丢数据，建议 temp+rename）；说明扩展拦不住 hook 之前的追加 |
| #8300（两进程共享会话 · 伞形 issue） | <https://github.com/earendil-works/pi/issues/8300#issuecomment-7484575117> | 两条诉求在 main 仍未实现；**结构证据**：`main.ts:751` 先开会话、`:796` 才解析扩展路径 ⇒ 「打开前可取消事件」要重排启动顺序，core lease 反而更便宜；问了一个决定：lease 该放 `SessionManager` 还是别处 |

两处都按仓库 CONTRIBUTING 的要求标了 **AI-assisted**（该文档明确：可以用 AI，但**必须**清楚标注）。
没有开 PR —— CONTRIBUTING 要求先拿到维护者 `lgtm` 才允许开 PR。

**回检命令**（有新回复就跑一次）：

```bash
gh issue view 12266 --repo earendil-works/pi --json comments --jq '.comments[-1] | [.author.login,.createdAt]'
gh issue view 8300  --repo earendil-works/pi --json comments --jq '.comments[-1] | [.author.login,.createdAt]'
gh issue view 12266 --repo earendil-works/pi --json state,labels --jq '[.state, [.labels[].name]]'
```

判读口径：`state=OPEN` 或出现 `lgtm`/`lgtmi` 才算被接单；被重开但没回话 = 排队中，**不要**再追comment。
