# REPORT — 插件配合审计 P2/P3 收口批（2026-12-09）

依据：`../plugin-cooperation-audit-20261209/REPORT.md` §2（P2×31）、§3（P3×11）、§5 条目 7–9。
方式：L0 先写 PLAN + 可执行 gate（当前代码实测 11 条 FAIL = 判据有判别力），wave 1 派 3 个 worker lane 并行，
wave 2 派 1 个 worker（契约门/文档，依赖 wave 1 落地），L0 收口并修两处跨批回归。
**未 bump 版本、未发 npm、未 `git commit`**（人工门）。

## 0. 数字

| 项 | 读数 | 命令 |
|---|---|---|
| 本批门 | **pass=37 fail=0 skip=0** | `bash .pi/plans/plugin-cooperation-p2-20261209/gate.sh --lane all` |
| 契约门 | **25/0**（修前 20；新增 C20–C24） | `node pi-mailbox/bin/contract-check.mjs` |
| 第 6 轮审计门 | **48/0 skip=13** | `.pi/plans/plugin-audit-20261208/gate.sh --lane all --fast` |
| monorepo 收敛门 | **25/0 skip=6** | `MONOREPO_ALLOW_DIRTY=1 .pi/plans/monorepo-20261206/gate.sh --fast` |
| typecheck | rc=0 | `npx tsc -p tsconfig.json --noEmit` |
| 生成物 | 无漂移 | `python3 build.py --check` |
| docs-health | 0 FAIL / 0 WARN / 0 NOTE | `~/.pi/agent/bin/docs-health --brief` |
| 包测试 | auto **93** · kit **23** · mailbox **63**(62+1 既有 skip) · handoff **81** · si **43** · reload **18** · undo 14 · context 13 · write-guard 72 | 逐包 `npm test -w` |
| 改动面 | 39 tracked + 7 untracked（含 4 份 lane notes），**+1165 / −266** | `git diff --stat` / `git status` |

## 1. 落地的条目

### w1 pi-auto（P2 静默停住 / 无观测通道）
| 条目 | 落点 | 判据 |
|---|---|---|
| `pendingHandoff` 悬挂兜底 | `settle.ts`：`PI_AUTO_HANDOFF_PENDING_MS`（默认 60 000）超时 ⇒ `handoff-pending-lost` + 清 pending + `keepAlive` 仍真则 `touch(idle-wait)`+`armIdle` | gate `A:w1 pending 超时后重新武装`；新用例 + keepAlive=false 阴性 |
| `watchHandoff` 句柄与路径 | 裸 `setInterval` → `kit/schedule.every()/cancel()`；审计路径 `path.join(agentDir(),"state","agent-handoff","audit.log")` | gate `A:w1` 两条（无 `setInterval` / 无硬编码 HOME） |
| timers 坏件 | `timer/store.ts`：坏 JSON 挪成 `<pid>.json.bad` + 审计 `timers-corrupt`（不再静默 `[]`） | 新用例（阴性：回静默 ⇒ 红） |
| boot INBOX 年龄闸 | `BOOT_INBOX_STALE_MS=24h`，超龄归档 + `skip("inbox-stale")` | 新用例 G5/G5b（1h 新件不误跳） |
| boot inject 回滚 | 生产 `inject` 是 waker 入队、拿不到投递结果 ⇒ **删掉不可达回滚块**并留注释（认领件留 `boot-consumed/` 可找回） | G4 改为「认领不回滚」 |
| reminder 注册表 | 删 `reminders`/`evaluateReminders`/`ReminderDriver`/`Reminder`，保留 `evaluateNight`/`evaluateHandoff` | gate `A:w1 reminder 注册表已删`；README 同步 |
| P3 两条 | `bootConsumedRoot` slug 加 8 位 sha256；`dropWaiting` 只撤 `cwd === 传入值` | 新用例 slug 不撞 / TUI 计时器不被连带撤 |

### w2 pi-plugin-kit × pi-mailbox
- **S1 批合并单点化**：`kit.mergeBatch(items, opts)` 纯函数（同源合并 + `dedupeKey` 只留最新 + 任一条 followUp ⇒ 整批 followUp），
  `pi-mailbox/src/delivery.ts` 与 `pi-auto/src/kit/wake.ts` 同调。等价性有一次性差分对拍：旧/新 `planDelivery` 5000 批 ×2 env、
  旧/新 `mergeWakes` 5000 批全部 `deepEqual`；另有 11 条 kit 用例（含 200 批固定种子随机语料）。
- **P2-1 presence 口径**：`contract.md` 把 `busy`/`boot` 改「可选（写方总是写）」+ 点明 `PRESENCE_REQUIRED = pid/cwd/heartbeatAt`。
- `.delivering` 超期放回写 `logs/requeued.log`（file/claimedPid/ageMs），阈值不变 ⇒ 放回可观测。
- `pi-mailbox/README` 把 pi-auto 兼容读侧标 legacy-only（**不删代码**，1.x 会话仍可能共存）。

### w3 handoff × session-integrity × reload-queue
- `inChildProcess` 补齐 6 个 env（`PI_SUBAGENT_PARENT_SESSION`/`PI_ASYNC_NATIVE_RUNNER`）⇒ **行为修正**：subagents async runner 里
  不再注册 `session_handoff`/`/handoff-new`。gate 用文本对拍守住两边名单一致。
- brief 长度校验抽 `assertBriefLength()`，tool 与 `/handoff-new` 命令通道共用；命令通道超短 ⇒ notify + 审计 `brief-too-short`。
- `/session-integrity-fork` 的 `waitForIdle()` 加有界 race（默认 90 s，`PI_SESSION_INTEGRITY_WAIT_MS`），超时 notify + 放弃让位。
- reload-queue `session_start` 丢弃 pending 时 notify + 审计 `pending-dropped`（不再静默）。

### w4 契约门 / 导出面 / 文档
- `pi-auto/src/contract.ts`：13 条 `export *` → 12 条显式名单（48 名 = 测试用 47 ∪ `autoRoot`）；**删掉 65 个导出名**（逐条列在 `lanes/w4/LANE.md`）。
- 契约门 **C20–C24**：presence 必填集 doc ⊇ code / `core.mjs` 导出快照（新增 `bin/core-exports.snapshot.txt`，`--update-snapshot` 为唯一写入口）/
  MCP 错误码表与 pi-mcp 同名同值 / `AutoState` 18 字段快照 / 批合并只有 `kit.mergeBatch` 一份实现。四条都做了「改坏必红」阴性控制。
- `pi-mailbox/package.json` 补 `dependencies["pi-plugin-kit"]="0.1.0"`（此前发布版会 `ERR_MODULE_NOT_FOUND`）；
  `audit-log.ts` reason 清单补 `brief-too-short`；`registry.tsv` 六包用例数 + mailbox legacy 说明；`python3 build.py` 重建 README/sessions。

## 2. L0 收口时发现并修掉的两处跨批回归

1. **`A:handoff 入口变薄` 重新变红**（w3 加校验后 369 → 384 行）：把 `assertBriefLength` 搬进 `pi-agent-handoff/src/brief.ts`
   （与 `MAX_BRIEF_BYTES` 同一口径文件）⇒ 入口 **372 行**，`npx tsc` rc=0、handoff 81/81。
2. **monorepo 门的 `A:blob:pi-mailbox`**：`package.json` 新增依赖属发布面改动 ⇒ 按门要求更新
   `.pi/plans/monorepo-20261206/pkgjson-expected/pi-mailbox.json` 并在其 README 变更记录写理由（键序与工作树逐字一致才过）。
3. `pi-auto/CHANGELOG` 补 w2 的 `mergeWakes` 单点化记录（w2 报告点名漏记）。

## 3. 残留（如实登记）

1. **`escapeMode()` / `PI_SESSION_INTEGRITY_ESCAPE` 仍在冻结导出面**：删除需 `CORE_API_VERSION 3→4`，本批不做。
2. **`contract.ts` 收窄是对外发布面的破坏性变化**（删 65 名）：仓内与 `~/pi-hub-suite` 均无旧 import（已 grep），
   但 npm 上旧消费方若 import 会断 ⇒ 发布时必须当作 minor/major 说明；本批未 bump（人工门）。
3. **`pi-plugin-kit` 的 `mergeBatch` 是 0.1.0 之下的新增导出**：pi-auto/pi-mailbox 都 pin `0.1.0` ⇒ 发布顺序必须 **先 kit**。
4. `timers/<pid>.json.bad` 不参与 `pruneDeadTimerFiles`（有意的可查痕迹，会长期留档）。
5. `pi-reload-queue` 审计路径就地解析 agent 目录（本包无 kit 依赖；改依赖属发布面改动，记待下一批）。
6. `inChildProcess` 仍是两份实现（一份在 kit，一份在 handoff）：本批只做**并集 + gate 文本对拍**，搬家会碰 kit 归属，留待下批。
7. 未修：`mailbox` 兼容读侧代码（约 150 行 + 15 条测试）只标 legacy，未删；`pi-undo` 的 `kind` 单变体保持（注释已说明）。
8. 审计 §3 里「只读探测用版本号区分不可判定」「`SettleOutcome` 无外部消费者」两条属设计判断，本批未动。
9. 未提交：`git add/commit`、版本 bump、npm 发布留在人工门。

## 4. Lane 记录

`lanes/w1..w4/LANE.md`（改了什么 / 门读数 / 阴性控制 / 被删导出名 / 残留）。
每 lane 都做了「改坏 ⇒ 红 ⇒ 还原 ⇒ 绿」的阴性控制，共 20 组（w1 9 / w2 3 / w3 4 / w4 4）。

## 5. 发布与推送（2026-12-09，用户授权后执行）

| 动作 | 读数 / 命令 |
|---|---|
| 提交 | `d8144d7` 代码+文档（48 文件 / +1778 −223）· `379810a` 版本文件 · `fdcb7f5` docs · `fad7b72` pi-auto 2.1.0 · `a004e35` 归档 4 个历史计划 |
| tag | `pi-plugin-kit@0.2.0`、`pi-auto-unattended@2.1.0`、`pi-agent-handoff@0.4.0`、`pi-mailbox@0.7.1`、`pi-session-integrity@0.5.1`（已推 origin + ustc） |
| 双推送 | `git-dual-push` ⇒ github `aa51bd4..fad7b72`、ustc `3b28571..fad7b72`；tags 同步 |
| npm 发布 | kit 0.2.0 → 其余 4 个；`npm view` 复核全部可见（kit 轮询 8 次≈2.5 min 才更新，属 CDN 延迟） |
| 公开快照 | `scripts/export-public-snapshot.sh` ⇒ **3.2 MB / 256 文件、扫描 0 命中**；`pi-plugins-src` HEAD `8d5d9ae → d1c052d`（`raw.githubusercontent.com` README http=200、manifest 内 kit 已是 0.2.0） |
| 干净装验证 | `/tmp/pi-install-check` 装 4 个包：mailbox/auto 解析到 **kit 0.2.0 且 `mergeBatch` 是 function**；handoff/si 仍拿 0.1.0（只用旧叶子函数） |

**版本口径**：pi-auto 由 2.0.0 → **2.1.0**（2.0.0 已于 12-08 发布，本批含 contract 收窄，按「行为变化」抬 minor）；
kit 0.1.0 → 0.2.0（新增 `mergeBatch`）；handoff 0.3.0 → 0.4.0（inChildProcess 行为修正）；mailbox 0.7.0 → 0.7.1；
si 0.5.0 → 0.5.1。`pi-reload-queue` 仍未发 npm（registry 记「未发布」），本批只有内部改动。

**新增残留**：kit 0.2.0 与 handoff/si/write-guard/wechat 的 `0.1.0` 精确 pin 会在同一 install 里并存两份
（纯函数、无状态 ⇒ 功能正确，装出来 `npm ls` 可见 dedupe）；下批统一对齐时再抬这些包的 patch。

## 6. 后续批次：四个 kit 消费包对齐 0.2.0（同日，用户授权「继续到做完」）

上一条残留（kit 两份并存）已收口：`pi-agent-handoff` / `pi-session-integrity` / `pi-file-write-guard` / `pi-wechat-gateway`
的 `dependencies["pi-plugin-kit"]` 0.1.0 → 0.2.0，各自抬 patch 并发布。

| 项 | 读数 |
|---|---|
| 发布 | `pi-agent-handoff@0.4.1` · `pi-session-integrity@0.5.2` · `pi-file-write-guard@0.3.5` · `pi-wechat-gateway@0.6.1`（`npm view` 全部可见） |
| 提交 / tag | `d054c66` docs + `b13785e` 版本文件；4 个 tag 已推 origin + ustc（`d735e5b..b13785e`） |
| 公开快照 | `pi-plugins-src` `d1c052d → 6b53555`（3.2 MB / 256 文件、扫描 0 命中） |
| 干净装复验 | `/tmp/pi-install-check2` 装 5 个包 ⇒ `npm ls pi-plugin-kit` **只有 0.2.0 一份（4 个 deduped）**，残留消除 |
| 门 | monorepo 25/0/6 · 第 6 轮门 48/0/13 · 生成物无漂移；包测试 handoff 81 / si 43 / write-guard 72 / wechat 84(+1 skip) |
| 附带 | `pi-file-write-guard` 的 `Unreleased` 段（12-07 审计整改内容）随 0.3.5 一并发布（该段已完成并有测试，此前只是没抬版本） |

**仍不发布**：`pi-reload-queue`（registry 明确「未发布 npm」，本批只有内部改动）；`write-guard`/`wechat` 的其余可见变化无。
