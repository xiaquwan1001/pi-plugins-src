# REPORT — 自研插件审计 第 7 轮 + 整改发布（2026-12-09）

依据：`PLAN.md`（wave A 4 条只读 lane + L0 裁定 + wave B 6 条 worker lane）。用户授权范围：bump / 发 npm /
commit / 双推送 / 公开快照，无需逐条确认。

## 0. 一页数字

| 项 | 读数 | 命令 |
|---|---|---|
| 审计回执 | A1 P1×1/P2×4/P3×9 · A2 P1×1/P2×11/P3×10 · A3 P1×2/P2×4/P3×4 · A4 P1×4/P2×8/P3×4（共 **64 条**） | `lanes/A{1,2,3,4}/FINDINGS.md` |
| 采纳 / 明确不做 | **50 / 6**（不做的 6 条与理由见 PLAN「L0 裁定」1–6） | `PLAN.md` |
| 本批门 | **pass=85 fail=0 skip=0**（修前 55 FAIL = 判据有判别力） | `bash .pi/plans/plugin-audit-round7-20261209/gate.sh --lane all` |
| 契约门 | **27/0**（C20–C24 + 新增 C25 版本四方 / C26 CI matrix↔workspaces） | `node pi-mailbox/bin/contract-check.mjs` |
| 第 6 轮门 | 48/0 skip=13（含「入口 <380 行」；收口时发现 handoff 入口涨到 398 行，已抽 `src/confirm.ts` 回 379） | `.pi/plans/plugin-audit-20261208/gate.sh --lane all --fast` |
| monorepo 门 | 26/0 skip=5（`INSTALLED` 改从 `registry.tsv` 现读：6 → **9** 条直装面） | `.pi/plans/monorepo-20261206/gate.sh --fast` |
| 发布面门（新） | offline 16/0 · `--tests` 12/0 · `--verify-snapshot` 12 包一致 | `scripts/check-release-face.sh --offline|--tests|--verify-snapshot` |
| 包测试 | auto **105** · handoff **90** · mailbox **66**（原 62 + 1 永久 SKIP 已消）· si 43 · reload 18 · undo 14 · context **15** · web-search **49** · mcp **19** · kit 23 · write-guard 72 · wechat 86+1 | 逐包 `node --test` / `npm test -w` |
| typecheck / 生成物 / docs | tsc rc=0 · `build.py --check` 无漂移 · docs-health 0 FAIL | — |
| 改动面 | 105 文件 **+3662 / −462**（含 `.pi/plans` 计划目录） | `git diff --stat 933c757..HEAD` |

## 1. 修掉的 P1（5 条）

| 来源 | 问题 | 落点 |
|---|---|---|
| A1-F1 | boot 24h 年龄闸在拼简报**之前** return ⇒ 陈旧 INBOX 把 `pointers`（工作面入口）一起吞掉，实测 `injected: 0` | `units/boot/index.ts`：归档后继续 `assembleBootBrief`，audit 标 `inbox:"stale-archived"` |
| A2-F1 | reload-queue 的「派发失败 notify」接不住异步失败（宿主 `sendUserMessage` 返回 `void`）——本包要消灭的就是「静默丢 intent」 | 删假承诺，改 `appendAudit({kind:"dispatch-failed"})` |
| A3-P1-1 | 交棒确认 50h 内 0 条落盘（16 派发 / 0 `done` / 0 `unconfirmed`）：轮询式 `watchHandoff` 看不到「旧进程已死」 | 协议 `state/agent-handoff/last-handoff.json{fromPid,fromSessionId,cwd,at}`：handoff 写侧派发即写，新会话读到记 `swapped`；pi-auto 读到别人的记录记 `renew-handoff-done` |
| A3-P1-2 | 后台命令被杀在写 rc 之前 ⇒ 索引永挂 running，`bg-lost` 50h 从未发出 | `pruneDeadBgJobs` 删条目即 `bg-lost` + wake；死 pid 的 `bg/<pid>.json` 先 prune（`bg-index-pruned`） |
| A4-F1 | `pi-undo-stack` npm 停在 0.1.3，README 描述的是 0.1.4 行为（首条消息交给宿主 `resetLeaf`） | 首发 **0.1.4**（补 tag） |

## 2. 其余落地（按主题）

- **pi-auto 排程死角**：`pendingTimer` 句柄 + `pendingSeq` 代际号（旧兜底不再清掉后来的 pending）；
  `PI_AUTO_SETTLE_FALLBACK_MS`（30 s）兜底重排；`handoff-dispatch-failed` / `renew-handoff-unconfirmed` 两支都退回 `armIdle`；
  重试耗尽 armIdle 前查 `keepAlive`（`idle-skip`）；`idle-cleared` 观测；死 pid 的 `timers/<pid>.json.bad` 回收（`timers-bad-pruned`）；
  坏件告警同进程只记一次；`once`/`DEFAULT_LOG_MAX_BYTES` 改从 kit 取（单点化）。
- **mailbox**：落选件 `attachments` 并入 merged（不再静默丢）、`orderOf` 改数值（`2.json` 不再胜 `10.json`）、空死目录 5 min GC、
  永久 SKIP 用例改 fixture 对拍。
- **契约门 / 发布面门**：C25（registry `npm:` 段 ↔ package.json，认「本地 X 未发布」形态）、C26（CI matrix ↔ workspaces 双向差集）、
  新 `scripts/check-release-face.sh`（legacy 软链 / systemd 单元 / 版本四方 / README 用例数 / 快照 verify，三态 + 无网 SKIP）。
- **CI**：contract job 增加 `check-release-face.sh --offline` 与 `plugin-audit-round7-20261209/gate.sh --lane all --fast`
  （此前只有 7/45 条判据进 CI）；archive 门的 `A:pi-auto 无 renameSync 副本` 假红删除。
- **context-meter**：`report()/verdict()` 接受 `thresholds`，`PI_CONTEXT_METER_THRESHOLDS` 现在真的贯通（此前只有底栏）。
- **reload-queue**：删 `as never` 与「宿主没导出 Keybinding」的错误前提；复用 kit 的 `agentDir()`/`rotateLog()`（新增依赖）。
- **web-search**：CLI `key`/`default` 校验 provider（未知 ⇒ 退出码 2、不写坏默认值）、`zone` 子命令、`setEnvValue` 原子写、
  尊重 `PI_CODING_AGENT_DIR`、`web_providers` 非法 action 报错、单次搜索 120 s 总预算、spawn ENOENT 不再报成网络故障、
  删死变量与 `pi-ai` peer、`engines` 对齐、tarball 带 CHANGELOG。
- **mcp-stdio-server**：实现 `notifications/cancelled`（在途 `AbortController`），`web-search` 侧透传 `signal`；补分帧/输入流报错用例。
- **wechat**：启动阶段 poll 失败按 1s/2s/4s 退避 + `poll-retry` 审计 + `heartbeat.pollFailStreak`（成功归零，不骗绿 `heartbeatFresh`）。
- **handoff / si**：三条派发路径各一条 `dispatch` 审计（`via: tool|command|auto`）；peer 下限 `>=1.8.0`；
  si README 标注 `escapeMode` 为冻结面遗留（等 `CORE_API_VERSION 4` 与 hub 同步删）。

## 3. 明确不做（6 条，理由在 PLAN）

`mergeBatch` 同引用双计（两调用方不可能触发）· kit 代码本轮冻结（避免 5 个精确 pin 二次对齐）· `escapeMode` 不删（hub 硬校验 3）·
aborted 后不续推（人按 Esc 就该停）· `pi-reload-queue` 仍不发 npm · pi-hub 侧会话 churn 不属本仓。

## 4. 发布与推送

| 动作 | 读数 |
|---|---|
| 提交 | `af32344` 代码+测试+门（82 文件）· `014ba72` 版本/CHANGELOG/lock/registry/生成物 · `7b396db` registry 记 undo 0.1.4 已发布 |
| npm | `mcp-stdio-server@0.2.0` → `pi-undo-stack@0.1.4`（首发）→ `pi-auto-unattended@2.1.1` / `pi-mailbox@0.7.2` / `pi-agent-handoff@0.4.2` / `pi-context-readout@0.1.5` / `pi-web-search-local@0.3.3` / `pi-wechat-gateway@0.6.2`（`npm view` 全部可见） |
| tag | 上述 8 个 `<pkg>@<ver>`（补上了 undo / mcp 此前缺的 tag），已推 origin + ustc |
| 双推送 | `933c757..014ba72`（github / ustc 同步） |
| 公开快照 | `export-public-snapshot.sh` ⇒ 3.3 MB / 259 文件 / 扫描 0 命中；`pi-plugins-src` `6b53555 → b6ac6f7`；raw 侧 `--verify-snapshot` 12 包版本一致（首次抓取有 CDN 旧值，重跑即正） |
| 干净装 | `/tmp/pi-install-check7` 装 8 个包 ⇒ `pi-plugin-kit@0.2.0` 与 `mcp-stdio-server@0.2.0` **各只有一份（deduped）**；`kit.mergeBatch/once` 是 function；`mcp-stdio-server` 导出含 `serveStdio` 且含 `notifications/cancelled` |

## 5. 残留（如实登记）

1. `pi-reload-queue` 0.1.1 仍未发 npm（registry 显式写「未发布」）；它现在依赖 `pi-plugin-kit@0.2.0`，真发布时先 kit。
2. `pi-plugin-kit` 只改了 README/CHANGELOG（`Unreleased`），**未发版** ⇒ npm 上的 README 仍是旧文案（导出清单缺 `mergeBatch`），下次 kit 发版自然带上。
3. `escapeMode` 仍是 `./core` 冻结面里的死导出（决策 3）。
4. `mergeBatch` 同引用双计未修（A1-F12）。
5. 被 abort 打断的 web_search 尝试仍记 `HTTP 0 (network…)`（SIGTERM 的 curl 是 status 0，只有 spawn 失败标 −1）。
6. archive 门剩 1 条 pi-undo 红，经查仍是判据假红（不属本批工单，记下一轮）。
7. `A:w1` 有若干 `hasgrep` 判据可被注释文字满足（真判据在新增用例里）；w1 已在 LANE.md 登记，待下一轮收窄成代码行匹配。
8. A3-P3-1 之外的空目录清理口径、A3-P3-2 的 hub 会话 churn 观测、A3-P3-3 `pi-auto.service` 历史 Failed 痕迹清理，均未做。

## 6. Lane 记录

`lanes/w1..w6/LANE.md` + `lanes/A1..A4/FINDINGS.md`。阴性控制：每条 lane 均做「改坏 ⇒ 对应判据/用例红 ⇒ 还原 ⇒ 绿」，
w2 另做 C25/C26 改坏复红、w5 做 5 条（非法 action / 200 ms 预算 / 无 curl / cancelled / zone+agentDir）。

## 7. 事故与 CI 诊断（2026-12-09 追加）

### 7.1 pi 会话被残留定时器带崩（用户现场，1 次）

- 现场：`pi exiting due to uncaughtException: This extension ctx is stale after session replacement or reload`，
  栈顶 `pi-auto/src/units/session/settle.ts` 的 `Timeout` 回调 → `get cwd`。宿主把「会话已换/扩展已 reload 之后
  仍访问旧 ctx」当**致命错误**（`ExtensionRunner.assertActive`）。
- 根因：会话级定时器（pending 兜底 / 换手轮询 / settle 兜底）捕获了 `ctx`，且 `session_shutdown` 只撤了 idle 与 nudge；
  `newSession`/`/reload` 之后残留的那一 tick 读 `ctx.cwd` 直接抛。
- 修复（pi-auto **2.1.3**）：① `session_shutdown` 撤**全部**会话级句柄（idle/nudge/pending/watch/settle，句柄存进 runtime）；
  ② 所有定时器回调过 `guard()`——异常只落一条 `stale-ctx-skip` 审计；③ `touch()` 读 `ctx.cwd/sessionId` 失败时回落状态文件里的值。
  用例 +3（`guard` 吞错、轮询不跨会话、**stale ctx 端到端**：夹具 `staleCtx`+`makeStale()` 让 ctx 变毒，
  摘掉 `guard` 必红、还原 108/108）。

### 7.2 GitHub CI 红（3 类，均已修）

| 症状 | 根因 | 修法 |
|---|---|---|
| `A:w6 release-face 门能跑` pass=0 fail=15 | registry 第 3 列是**本机**物理路径 `~/pi-plugins/<pkg>`，CI 的 `$HOME` 下不存在；legacy 软链/systemd 单元在 CI 也必然不存在 | 物理路径回落到仓库内同名目录；无 `~/.pi/agent/settings.json` 时 legacy/systemd 诚实 SKIP（12 pass / 4 skip） |
| `A:w6 generation 无漂移` + `docs-health 0 FAIL` | README 的接线段是**现读本机 settings.json** 生成的（换机器必"漂移"）；CI 没有 `docs-health` 二进制 | `build.py --check` 读不到 settings.json 时 SKIP(77)；gate 接受诚实 SKIP |
| `pi-auto test` 偶发一红（`phase` 从 `handoff` 变 `idle-wait`） | 换手轮询是 `kit.every()`（只 unref 不会停），`session_shutdown` 后残留一 tick 会写进**下一个**会话（测试里是下一用例的 agentDir） | 句柄存 `rt.watchTimer` + 代际守卫 + shutdown 撤（2.1.3） |
| `monorepo 门 D:clean`：`M package-lock.json` | CI 的 npm 与本地版本不同，`npm install` 会重写 lock 元数据 ⇒ 装一次就把工作树弄脏 | CI 两个 `npm install` 加 `--no-package-lock` |

CI 读数：最后 3 次 push（`3f87319` / `6a64011` / `48b9216`）**全部 success**（1m17s–1m18s，13 个 job）。

### 7.3 追加发布

`pi-auto-unattended@2.1.3`（2.1.1/2.1.2 的问题合并到这一版；2.1.2 未发布）+ tag 已推 origin/ustc；
公开快照 `b6ac6f7 → 1f64248 → 4d517c9`（含修复与用例）。本批门在追加修复后：85→**84 pass / 1 fail → 修后 85/0**
（最后一次全量 `--lane all` 与 `check-release-face.sh --tests` 均 0 fail）。
